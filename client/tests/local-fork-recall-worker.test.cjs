'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createProcessHost } = require('../main/agent-runtime/process-host');
const { createHostAuth } = require('../main/agent-runtime/process-auth');
const access = require('../main/access-control/policy');

test('the Pi worker sends only statements still active after host lookup', { timeout: 90000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-recall-worker-'));
  const cwd = path.join(root, 'workspace');
  await fs.mkdir(cwd);
  const app = { isPackaged: false, getAppPath: () => path.resolve(__dirname, '..'),
    getPath: key => key === 'exe' ? process.execPath : path.join(root, key) };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/v1/ai-proxy/config')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, key: 'fixture-ticket', model: 'worker-fixture' }));
    }
    if (!req.url.endsWith('/chat/completions')) { res.writeHead(404); return res.end(); }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(messages.findLast(message => message.role === 'user'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = { role: 'assistant', content: 'Fixture response.' };
    for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'worker-fixture',
        choices: [{ index: 0, ...choice }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const now = Math.floor(Date.now() / 1000);
  const claims = { typ: 'device', uid: 'test-user', cid: 'test-device', iat: now - 1, exp: now + 3600 };
  const identity = { hub: 'http://127.0.0.1:' + server.address().port, clientId: claims.cid,
    session: Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + '0'.repeat(64) };
  const host = createProcessHost(app, { identityOf: async () => identity,
    authFactory: args => createHostAuth({ ...args, deviceAuth: { ensureSession: async () => identity.session } }) });
  t.after(async () => {
    await host.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  const text = '个人约定：图标授权必须覆盖商用。';
  const checks = [];
  let current = true;
  const opened = await host.call('open', [{ app, identity, cwd, ref: 'recall-test', modelName: 'worker-fixture',
    accessPolicy: access.create('standard', cwd),
    recallPersonal: () => [{ text, active() { checks.push(current); return current; } }],
  }]);
  assert.equal(opened.ok, true, opened.reason);
  await opened.session.send('图标授权', []);
  current = false;
  await opened.session.send('图标授权', []);
  assert.deepEqual(checks, [true, false]);
  assert.equal(requests.length, 2);
  assert.ok(JSON.stringify(requests[0]).includes(text));
  assert.ok(!JSON.stringify(requests[1]).includes(text));
});
