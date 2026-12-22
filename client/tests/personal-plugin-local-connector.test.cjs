'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const grants = require('../main/pi-session/plugin-grant');
const personal = require('../main/personal-plugins');
const local = require('../main/personal-connectors/index.cjs');
const { probe } = require('../main/automation-connector-probe.cjs');
const { identity, backendAvailable } = require('./helpers/platform-session-fixture.cjs');
const { connectionScope } = require('../main/platform-connections/runtime.cjs');

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-plugin-local-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root };
  const id = options.summary?.id || 'local-id', name = options.summary?.name || 'reports';
  const plugin = personal.create(app, { template: 'connector', name: 'Report', version: '1.0.0',
    description: 'Fixture', instructions: 'Read reports.', mcpServers: options.names || [name] }).plugin;
  const hub = { company: [], personal: [], enabledCompany: [], conversationReads: 1 };
  const requests = [], calls = [], keys = [];
  let user = identity();
  const identityOf = async () => user;
  const service = local.install({ app, identityOf, ipcMain: { handle() {} }, oauth: {},
    safeStorage: { isEncryptionAvailable: () => true, encryptString: key => Buffer.from(String(keys.push(key))),
      decryptString: key => keys[Number(key.toString()) - 1] },
    // Exercise the production encrypted directory and loopback bridge without a real account.
    run: options.sqlite ? undefined : async (_app, op) => {
      if (op.action === 'prepare') {
        const summary = { id: op.spec.id, name: op.spec.name, enabled: op.spec.enabled, approved: true,
          readAvailable: true, readRevision: 'a'.repeat(64), writeTool: 'update_record', ...options.summary };
        return { spec: op.spec, view: { ...summary, canDelete: true }, summary };
      }
      assert.equal(op.spec.env.FIXTURE, 'test-value');
      calls.push(op.action);
      return { ok: true, tools: ['read_report'], authenticationTested: true, connectionState: 'verified' };
    },
  });
  const spec = options.sqlite ? { type: 'stdio', templateKey: 'connector-sqlite', approvedTarget: 'connector-sqlite',
    env: { SQLITE_PATH: options.sqlite, ALLOW_WRITES: 'true', DATA_WRITE_SCOPE: 'items' } } : { env: { FIXTURE: 'test-value' } };
  await service.manage(user, 'save', { server: { id, name, enabled: true, approved: true, ...spec } });
  if (options.second) {
    const env = options.sqlite ? { ...spec.env, SQLITE_PATH: options.second } : spec.env;
    await service.manage(user, 'save', { server: {
      id: 'second-id', name: 'accounts', enabled: true, approved: true, ...spec, env,
    } });
  }
  const opts = { app, identityOf, pluginIds: [plugin.pluginId], openingConnection: connectionScope(user), localBindings: new Map(),
    fetchImpl: async (url, init) => {
      requests.push([url, init.method, init.body]);
      return { ok: true, json: async () => hub };
    } };
  return { app, plugin, opts, hub, calls, service, requests, switchTo: value => { user = value; } };
}

async function open(t, f) {
  const { grant } = await grants.resolve(f.opts);
  t.after(() => grant.cleanup());
  const files = grants.leaseFiles(f.app);
  const server = files.load(grant.configFile).servers[grants.SERVER_NAME];
  const send = async (tool = 'read_report', name = 'reports', input = {}, expected) => {
    const response = await fetch(server.url, { method: 'POST', headers: server.headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'plugin_mcp_call', arguments: { server: name, tool, arguments: input },
      } }) });
    const body = await response.text();
    assert.doesNotMatch(body, /test-value|FIXTURE/);
    if (expected) assert.match(body, expected);
    return response.ok;
  };
  return { grant, send, server, file: files.location(grant.configFile) };
}

test('a personal plugin obtains a revocable read lease without uploading the local target', async t => {
  const f = await fixture(t);
  const { grant, send, server, file } = await open(t, f);
  assert.deepEqual(grant.servers, ['reports']);
  assert.equal(grant.redact(server.headers.Authorization), 'Bearer [已隐藏凭据]');
  assert.doesNotMatch(grant.guide + fs.readFileSync(file, 'utf8'), /test-value|FIXTURE/);
  assert.ok(!grant.guide.includes(server.headers.Authorization.slice(7)));
  f.switchTo(identity('renewed'));
  assert.equal(await send(), true);
  assert.equal(await send('update_record'), false);
  assert.equal(await send('read_report', 'other'), false);
  f.switchTo(identity('two'));
  assert.equal(await send(), false);
  assert.deepEqual(f.calls, ['call']);
  assert.deepEqual(f.requests, [['https://fixture.invalid/api/v1/mcp-servers?conversation=true', 'GET', undefined]]);
  grant.cleanup();
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(send());
});

test('a single personal plugin lease isolates reads and rejects writes on two real SQLite databases',
  { skip: !backendAvailable() }, async t => {
    const runtime = require('../main/runner-runtime');
    const original = runtime.connectorRuntime;
    if (process.env.SODUWORK_TEST_PYTHON)
      t.mock.method(runtime, 'connectorRuntime', app => ({ ...original(app), bin: process.env.SODUWORK_TEST_PYTHON }));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-db-'));
    const sqlite = path.join(root, 'test.sqlite'), second = path.join(root, 'second.sqlite');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(sqlite), other = new DatabaseSync(second);
    t.after(() => { db.close(); other.close(); fs.rmSync(root, { recursive: true, force: true }); });
    db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO items VALUES (41, 'fixture-result')");
    other.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO items VALUES (41, 'second-result')");
    const names = ['accounts', 'reports'];
    const f = await fixture(t, { sqlite, second, names });
    const { send, grant, server } = await open(t, f);
    assert.deepEqual(grant.servers, names);
    assert.match(grant.guide, /仅授权读取/);
    assert.ok(!grant.guide.includes(root));
    const response = await fetch(server.url, { method: 'POST', headers: server.headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const { tools } = (await response.json()).result;
    assert.equal(tools.length, 2);
    for (const tool of tools) assert.deepEqual(tool.inputSchema.properties.server.enum, names);
    assert.equal(await send('read_rows', 'reports', { table: 'items', limit: 1 }, /fixture-result/), true);
    assert.equal(await send('read_rows', 'accounts', { table: 'items', limit: 1 }, /second-result/), true);
    assert.equal(await send('read_rows', 'Accounts', { table: 'items', limit: 1 }), false);
    for (const name of names) assert.equal(await send('database_change', name, { operation: 'update', table: 'items',
      values: { title: 'changed' }, where: { id: 41 } }), false);
    assert.equal(db.prepare('SELECT title FROM items WHERE id=41').get().title, 'fixture-result');
    assert.equal(other.prepare('SELECT title FROM items WHERE id=41').get().title, 'second-result');
    await f.service.manage(identity(), 'selection', { changes: [{ kind: 'personal', id: 'second-id', enabled: false }] });
    assert.equal(await send('read_rows', 'reports', { table: 'items', limit: 1 }), false);
    await assert.rejects(grants.resolve(f.opts), /本机连接/);
    assert.deepEqual(f.requests, [['https://fixture.invalid/api/v1/mcp-servers?conversation=true', 'GET', undefined]]);
  });

test('the entire local set must be unambiguous before any automation probe or plugin grant', async t => {
  const names = ['accounts', 'reports'];
  const f = await fixture(t, { names, second: true });
  const inspect = () => probe(identity(), names, { localPlugin: true, fetchImpl: f.opts.fetchImpl });
  f.hub.company.push({ name: 'Reports', id: 'company' });
  assert.deepEqual((await inspect()).map(row => row.state), ['blocked', 'blocked']);
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  assert.deepEqual(f.calls, []);
  f.hub.company = [];
  assert.deepEqual((await inspect()).map(row => [row.name, row.state, row.runOn]), names.map(n => [n, 'ready', 'local']));
  assert.deepEqual(f.calls, ['probe', 'probe']);
  assert.ok(f.requests.every(([,method, body]) => method === 'GET' && !body));
});

test('local plugin checks stop on connector disablement or a changed installed version', async t => {
  const f = await fixture(t);
  const { send } = await open(t, f);
  await f.service.manage(identity(), 'selection', { changes: [{ kind: 'personal', id: 'local-id', enabled: false }] });
  assert.equal(await send(), false);
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  await f.service.manage(identity(), 'selection', { changes: [{ kind: 'personal', id: 'local-id', enabled: true }] });
  const next = await open(t, f);
  personal.create(f.app, { ...f.plugin.localDraft, version: '1.0.1', instructions: 'Changed method' });
  assert.equal(await next.send(), false);
  assert.deepEqual(f.calls, []);
});

test('local plugin preflight uses the same target rules without probing a remote namesake', async t => {
  const f = await fixture(t);
  const check = () => probe(identity(), ['reports'], { fetchImpl: f.opts.fetchImpl, localPlugin: true });
  const [row] = await check();
  assert.equal(row.state, 'ready');
  assert.equal(row.runOn, 'local');
  for (const source of ['company', 'personal']) {
    f.hub[source] = [{ name: 'Reports', id: 'remote-id', enabled: true, approved: true }];
    assert.equal((await check())[0].state, 'blocked');
    await assert.rejects(grants.resolve(f.opts), /本机连接/);
    f.hub[source] = [];
  }
  assert.ok(f.requests.every(([,method, body]) => method === 'GET' && !body));
  assert.deepEqual(f.calls, ['probe']);
});

test('an account switch before resolution cannot fall back to a remote connector', async t => {
  const f = await fixture(t);
  await assert.rejects(grants.resolve({ ...f.opts, openingConnection: '' }), /本机连接/);
  f.switchTo(identity('two'));
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  assert.deepEqual(f.requests, []);
});

for (const first of ['grant', 'probe']) test('a local ' + first + ' cannot silently switch to a remote or replacement target', async t => {
  const f = await fixture(t);
  const inspect = () => probe(identity(), ['reports'], { localPlugin: true,
    fetchImpl: f.opts.fetchImpl, localBindings: f.opts.localBindings });
  if (first === 'grant') (await open(t, f)).grant.cleanup();
  else assert.equal((await inspect())[0].state, 'ready');
  await f.service.manage(identity(), 'delete', { id: 'local-id' });
  f.hub.personal.push({ id: 'remote-id', name: 'reports', approved: true, enabled: true });
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  assert.equal((await inspect())[0].state, 'blocked');
  f.hub.personal = [];
  await f.service.manage(identity(), 'save', { server: { id: 'new-id', name: 'reports', enabled: true, approved: true,
    env: { FIXTURE: 'test-value' } } });
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  assert.deepEqual(f.requests, [['https://fixture.invalid/api/v1/mcp-servers?conversation=true', 'GET', undefined]]);
  f.opts.localBindings = new Map();
  assert.equal(await (await open(t, f)).send(), true);
});

test('a failed or outdated Hub catalog cannot authorize a local binding', async t => {
  const f = await fixture(t);
  const offline = async () => { throw Error('private transport details'); };
  await assert.rejects(grants.resolve({ ...f.opts, fetchImpl: offline }), error => {
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  const [check] = await probe(identity(), ['reports'], { localPlugin: true, fetchImpl: offline });
  assert.equal(check.state, 'waiting');
  delete f.hub.conversationReads;
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  assert.deepEqual(f.calls, []);
});

test('a platform registration must belong to the live proxy before binding and each call', async t => {
  const summary = { id: 'soduwork-feishu-' + 'a'.repeat(20), name: 'feishu' };
  const f = await fixture(t, { summary });
  const platform = require('../main/platform-connections/feishu.cjs');
  await assert.rejects(grants.resolve(f.opts), /飞书/);
  assert.deepEqual(f.requests, []);
  let active = true;
  const check = t.mock.method(platform, 'ownsActiveRegistration', async (_identity, row) => active && row.id === summary.id);
  f.hub.personal.push(summary); // The same pre-migration registration must never receive a new grant.
  const { send } = await open(t, f);
  assert.equal(check.mock.calls[0].arguments[2].verify, true);
  assert.equal(await send('read_report', 'feishu'), true);
  active = false;
  assert.equal(await send('read_report', 'feishu'), false);
  assert.deepEqual(f.calls, ['call']);
  assert.ok(f.requests.every(([, method, body]) => method === 'GET' && !body));
});

for (const summary of [{ approved: false }, { readAvailable: false }, { oauth: { provider: 'gmail' } }]) {
  test('an unpinned plugin cannot borrow an ineligible local connector (' + Object.keys(summary)[0] + ')', async t => {
    const f = await fixture(t, { summary });
    await assert.rejects(grants.resolve(f.opts), /本机连接/);
    assert.deepEqual(f.requests, []);
  });
}

test('mixed targets fail closed and a workflow cannot expand its declared MCP subset', async t => {
  const f = await fixture(t, { names: ['reports', 'another'] });
  await assert.rejects(grants.resolve(f.opts), /本机连接/);
  await assert.rejects(grants.resolve({ ...f.opts, personalMcpServers: ['undeclared'] }), /未声明/);
  assert.deepEqual(f.requests, []);
  f.opts.personalMcpServers = ['reports'];
  const { send } = await open(t, f);
  assert.equal(await send(), true);
  await assert.rejects(grants.resolve({ ...f.opts, pluginIds: [...f.opts.pluginIds, 'remote'] }), /单独/);
  assert.ok(f.requests.every(([,method]) => method === 'GET'));
});
