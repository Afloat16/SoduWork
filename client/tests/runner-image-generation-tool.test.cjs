'use strict';
const leaseFiles = require('../../skills/mcp-tools/scripts/lease-file.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, runnerRefForDispatch } = require('../main/agent-runtime/runner-adapter');
const imageModel = require('../main/pi-session/image-model');
const grant = require('../main/agent-runtime/image-generation-grant.cjs');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC', 'base64');
const modelRef = 'local:model-' + 'b'.repeat(32);
const image = { name: 'local:model-' + 'c'.repeat(32), providerId: 'fixture-provider' };
const localChat = { id: modelRef, modelRef, localOnly: true, name: 'fixture-chat', key: 'fixture-key',
  baseUrl: 'http://model.invalid', imageGeneration: image };

function bridgeSpec(note) {
  const line = note.split('\n').find(line => line.startsWith('{"command":"node","args":'));
  return line ? JSON.parse(line) : null;
}

function callBridge(spec, args, input, asJson = false) {
  assert.equal(spec.command, 'node');
  assert.equal(spec.env.SODUWORK_MCP_ARGS_STDIN, '1');
  const child = execFile(process.execPath, args, {
    shell: false, env: { ...process.env, ...spec.env, SODUWORK_MCP_JSON: asJson ? '1' : '0' },
  });
  child.child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  return child;
}

test('ordinary Runner turns can invoke the configured local generator through the packaged MCP bridge', { timeout: 90000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner image $quote ' & tick`-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests = [];
  const prompt = "一艘蓝色船 \"港口\"\n$HOME `literal` 'a&b' C:\\boats";
  const provider = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks)) });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], usage: { total_tokens: 11 } }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  t.mock.method(imageModel, 'resolveLocal', async (selected, chatRef) => {
    assert.deepEqual(selected, image);
    assert.equal(chatRef, modelRef);
    return { name: 'fixture-generator', modelRef: image.name, baseUrl: 'http://127.0.0.1:' + provider.address().port };
  });
  for (const runtimeSpec of catalog.runtimes().filter(runtime => runtime.transport === 'runner')) {
    await t.test(runtimeSpec.id, async () => {
      const cwd = path.join(root, runtimeSpec.id);
      fs.mkdirSync(cwd);
      const app = { getPath: () => root };
      const notes = [], configs = [], results = [];
      const start = requests.length;
      const managed = runtimeSpec.modelMode === 'managed';
      const runnerRuntime = { async rpc(op, payload) {
        if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected(payload.key);
        if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: false, nativeDefaultAvailable: true, models: [] } };
        if (op === 'job.dispatch' || op === 'job.comment') {
          const note = op === 'job.dispatch' ? payload.task.note : payload.promptText;
          notes.push(note);
          const spec = bridgeSpec(note);
          if (spec) {
            configs.push(spec.args[2]);
            if (notes.length === 1) {
              const listArgs = [...spec.args.slice(0, 3), 'list', 'soduwork-images'];
              const list = JSON.parse((await callBridge(spec, listArgs, undefined, true)).stdout).tools;
              assert.deepEqual(list.map(tool => tool.name), ['generate_image']);
              await assert.rejects(callBridge(spec, spec.args, { prompt, providerId: 'other-provider' }));
            } else {
              const call = () => callBridge(spec, spec.args, { prompt }, true);
              const replies = await Promise.all([call(), call()]);
              results.push(...replies.map(reply => JSON.parse(JSON.parse(reply.stdout).content[0].text).file));
            }
          }
          return { ok: true, data: { ok: true, ...(op === 'job.dispatch' ? { ref: runnerRefForDispatch(payload.dispatchId) } : {}) } };
        }
        if (op === 'job.session') return { ok: true, data: { ok: true, status: 'done', round: notes.length,
          items: [{ seq: notes.length, kind: 'say', text: 'Done' }] } };
        if (op === 'job.stop') return { ok: true, data: { ok: true } };
        throw Error('Unexpected Runner RPC ' + op);
      } };
      const adapter = createRunnerRuntimeAdapter({ app, runtimeSpec, runnerRuntime,
        modelConfig: { fetchModel: async () => ({ ok: true, model: localChat }) } });
      const session = await adapter.createSession({ runtimeId: runtimeSpec.id, identity: { clientId: 'fixture' },
        native: { runner: { openOptions: { cwd, ref: 'fixture-' + runtimeSpec.id,
          ...require('./fixture/runner-access.cjs').interactiveGrant(runtimeSpec.id, cwd) } } } });
      try {
        const ask = async text => {
          const result = await session.send({ text }).completion;
          assert.equal(result.ok, true, result.reason);
          for (const config of configs) assert.equal(fs.existsSync(leaseFiles.location(config)), false);
        };
        await ask('What is the time?');
        assert.equal(requests.length, start, 'tool discovery must never bill the provider');
        await ask('生成一张蓝色小船的 PNG 图片。');
        assert.equal(requests.length, start + Number(managed));
        assert.equal(configs.length, managed ? 2 : 0);
        assert.equal(new Set(configs).size, configs.length);
        if (managed) {
          assert.equal(requests.at(-1).url, '/images/generations');
          assert.deepEqual(requests.at(-1).body, { model: 'fixture-generator', prompt, n: 1 });
          assert.equal(results[0], results[1]);
          assert.deepEqual(fs.readFileSync(path.join(cwd, results[0])), png);
          const receipts = session.snapshot().usageReceipts.filter(receipt => receipt.localOnly);
          assert.equal(receipts.length, 1);
          assert.equal(receipts[0].agent, runtimeSpec.id);
          assert.equal(receipts[0].reportable, false);
          assert.equal(receipts[0].usage.total, 11);
        }
      } finally { await session.dispose(); }
    });
  }
});

test('image leases require a writable ordinary turn and the original model binding', () => {
  const state = { model: localChat };
  const next = { options: {} };
  assert.deepEqual(grant.selected(state, {}, next), image);
  for (const options of [{ taskId: 'task' }, { controlled: true }, { internal: true }, { goalMode: true }, { source: 'automation' }]) {
    assert.equal(grant.selected(state, {}, { options }), null);
  }
  assert.equal(grant.selected(state, { taskRef: 'task' }, next), null);
  assert.equal(grant.selected(state, { readOnly: true }, next), null);
  assert.deepEqual(grant.selected({ ...state, accessPolicy: { mode: 'standard' } }, { readOnly: true }, next), image);
  assert.equal(grant.selected({ model: { ...localChat, capabilityProfile: { toolCalling: { state: 'unsupported' } } } }, {}, next), null);
  assert.equal(grant.selected({ ...state, nextAccessPolicy: { mode: 'readonly' } }, {}, next), null);
  assert.equal(grant.selected({ ...state, goalEnabled: true }, {}, next), null);
  assert.equal(grant.sameRoute({ model: { ...localChat, imageGeneration: null } }, {}, next, image), false);
});

function leaseHandle(root) {
  let changed;
  return { sessionId: 'fixture-session', ref: 'fixture', cwd: root, deliveryOwner: 'owner',
    on(fn) { changed = fn; return () => { changed = null; }; }, emit() { changed?.(); } };
}

test('the managed image lease calls the authenticated conversation endpoint and materializes its image', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-image-hub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [], handle = leaseHandle(root);
  const attachment = '/api/v1/attachments/fixture-image?ticket=fixture';
  const hub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    if (req.url === attachment) {
      res.setHeader('Content-Type', 'image/png'); res.end(png);
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, artifact: { kind: 'image', attachmentId: 'fixture-image',
        mimeType: 'image/png', filename: 'boat.png', url: attachment, size: png.length } }));
    }
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const files = [];
  const lease = await grant.acquire({ app: { getPath: () => root }, handle,
    identity: { clientId: 'fixture', session: 'fixture-ticket', hub: 'http://127.0.0.1:' + hub.address().port },
    turnId: 'turn1', selected: { providerId: 'managed', name: 'image-model' }, isCurrent: () => true,
    onFile: file => files.push(file), onLocalUsage: () => assert.fail('Managed usage belongs to Hub') });
  t.after(lease.cleanup);
  const spec = bridgeSpec(lease.guide);
  assert.ok(spec);
  const result = await callBridge(spec, spec.args, { prompt: 'A red boat' });
  assert.equal(JSON.parse(result.stdout).file, 'outputs/boat.png');
  assert.deepEqual(fs.readFileSync(files[0].path), png);
  assert.deepEqual(calls.map(call => call.url), ['/api/v1/conversations/fixture-session/images', attachment]);
  assert.equal(calls[0].auth, 'Device fixture-ticket');
  assert.equal(JSON.parse(calls[0].body).providerId, 'managed');
  assert.match(JSON.parse(calls[0].body).generationId, /^[a-f0-9]{64}$/);
});

test('retiring the active turn, workspace owner or worker account revokes in-flight calls and private config files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-image-revoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const reason of ['turn', 'owner', 'account']) await t.test(reason, async sub => {
    let entered, revoked;
    const admission = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { revoked = resolve; });
    const account = new AbortController();
    sub.mock.method(require('../main/agent-runtime/process-context'), 'current', () => ({ grantLifetime: () => account.signal }));
    sub.mock.method(require('../main/conversation/chat-image-generation.cjs'), 'generate', async ({ signal }) => {
      entered(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      revoked(); signal.throwIfAborted();
    });
    const handle = leaseHandle(root);
    let active = true;
    const lease = await grant.acquire({ app: { getPath: () => root }, handle, identity: {}, turnId: 'turn',
      selected: image, isCurrent: () => active, onFile: () => assert.fail('A revoked turn must not publish a file') });
    sub.after(lease.cleanup);
    const configPath = bridgeSpec(lease.guide).args[2];
    const config = leaseFiles.load(configPath).servers['soduwork-images'];
    if (process.platform !== 'win32') assert.equal(fs.statSync(leaseFiles.location(configPath)).mode & 0o777, 0o600);
    assert.ok(!lease.guide.includes(config.headers.Authorization.slice(7)));
    const call = fetch(config.url, { method: 'POST', headers: config.headers,
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'A boat' } } }) });
    const rejected = assert.rejects(call);
    await admission;
    if (reason === 'account') account.abort();
    else if (reason === 'owner') handle.deliveryOwner = 'new owner';
    else active = false;
    handle.emit();
    await Promise.all([pending, rejected]);
    assert.equal(fs.existsSync(leaseFiles.location(configPath)), false);
    await assert.rejects(fetch(config.url, { method: 'POST', headers: config.headers }));
    if (reason === 'account') {
      await assert.rejects(grant.acquire({ app: { getPath: () => root }, handle, identity: {},
        turnId: 'next', selected: image, isCurrent: () => true }), { name: 'AbortError' });
    }
  });
});

test('an unavailable optional image bridge leaves ordinary text chats usable', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-image-optional-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(require('../main/pi-session/plugin-grant'), '_bridgePath', () => { throw Error('Bridge unavailable'); });
  let note;
  const adapter = createRunnerRuntimeAdapter({ app: { getPath: () => cwd }, runtimeSpec: catalog.runtime('codex-harness'),
    modelConfig: { fetchModel: async () => ({ ok: true, model: localChat }) }, runnerRuntime: { async rpc(op, payload) {
      if (op === 'job.dispatch') { note = payload.task.note; return { ok: true, data: { ref: runnerRefForDispatch(payload.dispatchId) } }; }
      if (op === 'job.session') return { ok: true, data: { ok: true, status: 'done', round: 1, items: [{ seq: 1, kind: 'say', text: 'Hello' }] } };
      if (op === 'job.stop') return { ok: true, data: { ok: true } };
      throw Error('Unexpected Runner RPC ' + op);
    } } });
  const session = await adapter.createSession({ runtimeId: 'codex-harness', identity: { clientId: 'fixture' },
    native: { runner: { openOptions: { cwd, ref: 'optional-image' } } } });
  t.after(() => session.dispose());
  const result = await session.send({ text: 'What is the time?' }).completion;
  assert.equal(result.ok, true, result.reason);
  assert.match(note, /What is the time\?/);
  assert.equal(bridgeSpec(note), null);
});
