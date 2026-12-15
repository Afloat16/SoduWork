'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

async function open(t, root, options, wire = {}) {
  const cwd = path.join(root, 'work'), agentDir = path.join(root, 'agent');
  fs.mkdirSync(cwd); fs.mkdirSync(agentDir);
  const received = [], system = [];
  const sdk = await import('@earendil-works/pi-coding-agent');
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const messages = body.messages;
    system.push(messages.filter(row => row.role === 'system' || row.role === 'developer'));
    received.push(messages.filter(row => row.role === 'user').at(-1).content);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const choice = wire.respond?.(body) || { index: 0, delta: { role: 'assistant', content: 'Fixture response.' }, finish_reason: 'stop' };
    res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [choice] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const config = require('../../main/pi-session/model-config');
  const model = { id: 'fixture', label: 'Fixture', contextWindow: 32000, input: ['text'], key: 'fixture', ...wire.model,
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' };
  config.noProxyFor(model.baseUrl);
  const modelsPath = config.writeModels(agentDir, model);
  const prepare = config.prepare, create = sdk.ModelRuntime.create;
  const key = process.env.SODUWORK_PROXY_KEY;
  process.env.SODUWORK_PROXY_KEY = 'fixture';
  config.prepare = async () => ({ ok: true, provider: 'soduwork', agentDir, model });
  sdk.ModelRuntime.create = () => create.call(sdk.ModelRuntime, { modelsPath,
    authPath: path.join(agentDir, 'auth.json'), modelsStorePath: path.join(agentDir, 'models.db') });
  let session;
  t.after(async () => {
    await session?.close();
    config.prepare = prepare; sdk.ModelRuntime.create = create;
    if (key === undefined) delete process.env.SODUWORK_PROXY_KEY; else process.env.SODUWORK_PROXY_KEY = key;
  });
  const opened = await require('../../main/pi-session/session').open({ app: { isPackaged: false, getPath: () => root },
    identity: {}, cwd, ephemeral: true, ...options });
  assert.equal(opened.ok, true, opened.reason);
  session = opened.session;
  return { session, received, system, model };
}

module.exports = { open };
