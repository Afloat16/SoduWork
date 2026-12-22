'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { identity, backendAvailable } = require('./helpers/platform-session-fixture.cjs');
const local = require('../main/personal-connectors/index.cjs');
const runtime = require('../main/runner-runtime');
const grants = require('../main/pi-session/plugin-grant');
const files = require('../../skills/mcp-tools/scripts/lease-file.cjs');
const connectors = require('../main/conversation-connectors.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-personal-'));
  const app = { getPath: () => root };
  const state = { current: identity(), available: true };
  const safeStorage = { isEncryptionAvailable: () => state.available,
    encryptString: s => Buffer.from(s).map(b => b ^ 187), decryptString: b => b.map(x => x ^ 187).toString() };
  const settings = { app, safeStorage, identityOf: async () => state.current, ipcMain: { handle() {} } };
  const start = () => local.install(settings);
  const service = start();
  const dbFile = path.join(root, 'records.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO items VALUES (41, 'pending')");
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const server = { id: 'local-1', name: 'Records', type: 'stdio', templateKey: 'connector-sqlite',
    approved: true, enabled: true, approvedTarget: 'connector-sqlite', tags: ['订单'],
    env: { SQLITE_PATH: dbFile, ALLOW_WRITES: 'true', DATA_WRITE_SCOPE: 'items' } };
  const manage = (action, args) => service.manage(state.current, action, args);
  return { ...settings, server, db, root, state, start, manage, service };
}

if (process.env.SODUWORK_TEST_PYTHON) {
  const spec = runtime.connectorRuntime;
  runtime.connectorRuntime = app => ({ ...spec(app), bin: process.env.SODUWORK_TEST_PYTHON });
}
const needsRunner = { skip: !backendAvailable() };

test('desktop account vault survives restart, masks credentials and isolates changes', needsRunner, async t => {
  const f = fixture(t);
  const server = { id: 'http-1', name: 'Inbox', type: 'http', enabled: true, approved: true,
    approvedTarget: 'https://fixture.invalid/mcp', url: 'https://fixture.invalid/mcp',
    headers: { Authorization: 'Bearer private-fixture' } };
  const first = await f.manage('save', { server });
  const [row] = first.personal;
  assert.equal(row.storage, 'local');
  assert.equal(row.headers.Authorization, '••••');
  const folder = path.join(f.root, 'platform-connections', 'personal');
  const [file] = fs.readdirSync(folder);
  const encoded = fs.readFileSync(path.join(folder, file), 'utf8');
  assert.doesNotMatch(encoded, /Inbox|fixture|Bearer|Authorization/);
  assert.deepEqual(await f.start().manage(identity('renewed'), 'list'), first);
  f.state.available = false;
  await assert.rejects(f.manage('list'), /存储/);
  f.state.available = true;
  f.state.current = identity('two');
  assert.deepEqual((await f.manage('list')).personal, []);
  await assert.rejects(f.service.manage(identity(), 'list'), /切换/);
  f.state.current = identity();
  const target = 'https://other.invalid/mcp';
  await assert.rejects(f.manage('save', { server: { ...row, url: target, approvedTarget: target }, original: row }));
  await f.manage('tags', { id: row.id, tags: ['测试'], originalTags: [] });
  await assert.rejects(f.manage('save', { server: row, original: row }), /刷新/);
  await f.manage('name', { id: row.id, name: 'Drafts', originalName: row.name });
  await f.manage('delete', { id: row.id });
  assert.deepEqual((await f.manage('list')).personal, []);
  const vault = path.join(folder, file);
  const packet = JSON.parse(fs.readFileSync(vault));
  packet.data = 'AAAA' + packet.data.slice(4);
  fs.writeFileSync(vault, JSON.stringify(packet));
  await assert.rejects(f.manage('list'), /存储/);
});

test('a real Runner reads SQLite through the turn lease and durably fences a confirmed write', needsRunner, async t => {
  const f = fixture(t);
  const { server } = f;
  const probe = await f.manage('probe', { server });
  assert.equal(probe.verificationScope, 'file');
  await f.manage('save', { server });
  const [row] = local.localRows(identity());
  assert.equal(row.writeTool, 'database_change');
  assert.ok(!JSON.stringify(row).includes(f.root));
  const requests = [], approvals = [];
  const resolve = connectors.resolver({ app: f.app, identity: identity(), identityOf: f.identityOf,
    allowed: true, ref: 'private', sessionId: () => 'local-chat', platformList: async () => ({ ok: true, items: [] }),
    fetchPolicy: async () => ({ ok: true, skills: [{ name: 'mcp-tools' }], enabled: ['mcp-tools'] }),
    fetchImpl: async (url, opts) => {
      requests.push([new URL(url).pathname, opts.method, !!opts.body]);
      assert.equal(opts.method, 'GET');
      return Response.json({ company: [], personal: [], conversationReads: 1 });
    },
    interact: async question => {
      if (question.kind === 'select') return { action: 'select', key: '0' };
      approvals.push(question);
      return { action: 'approve' };
    } });
  async function turn(text, submissionId) {
    const a = await resolve({ text, submissionId });
    t.after(a.cleanup);
    assert.deepEqual(a.servers, [server.name], a.guide.slice(0, 180));
    assert.ok(!a.guide.includes(f.root + '/records.sqlite'));
    const handle = JSON.parse(a.guide.match(/--config (".*?") list/)[1]);
    const lease = files.load(handle).servers[grants.SERVER_NAME];
    return async (tool, input = {}) => {
      const body = { jsonrpc: '2.0', id: 7, method: 'tools/call',
        params: { name: tool ? 'plugin_mcp_call' : 'plugin_mcp_list',
          arguments: { server: server.name, tool, arguments: input } } };
      const response = await fetch(lease.url, { method: 'POST', headers: lease.headers, body: JSON.stringify(body) });
      return (await response.json()).result;
    };
  }
  const read = await turn('查询 #订单 的 SQLite 数据库 items 表前十条记录', 'first');
  const list = await read();
  assert.equal(list.isError, false);
  assert.doesNotMatch(list.content[0].text, /database_change/);
  const update = { operation: 'update', table: 'items', values: { title: 'done' }, where: { id: 41 } };
  assert.equal((await read('database_change', update)).isError, true);
  const found = await read('read_rows', { table: 'items', limit: 1 });
  assert.equal(found.isError, false, found.content[0].text);
  const change = await turn('将第一条记录的 title 修改为 done', 'second');
  assert.equal((await change('database_change', { ...update, where: { id: 1 } })).isError, true);
  assert.equal(approvals.length, 0);
  const done = await change('database_change', update);
  assert.equal(done.isError, false, done.content[0].text);
  assert.equal(approvals.length, 1);
  assert.equal(f.db.prepare('SELECT title FROM items WHERE id=41').get().title, 'done');
  assert.equal((await change('database_change', update)).isError, true);
  const [fresh] = local.localRows(identity());
  const choice = { kind: 'personal', mode: 'confirm', server: fresh.name, id: fresh.id, revision: fresh.readRevision,
    provider: 'sqlite', writeTool: 'database_change' };
  const { operationId } = require('../main/conversation/connector-write.cjs');
  const owner = require('../main/platform-connections/runtime.cjs').scope(identity());
  await assert.rejects(f.start().invoke(identity(), choice, { action: 'call', tool: 'database_change', confirmed: true,
    operationId: operationId(owner, identity().clientId, 'second'), arguments: update }));
  await f.manage('selection', { changes: [{ kind: 'personal', id: fresh.id, enabled: false }] });
  await assert.rejects(f.service.invoke(identity(), choice, { action: 'list' }));
  assert.ok(requests.length && requests.every(([url, method, body]) => url === '/api/v1/mcp-servers' && method === 'GET' && !body));
});

test('a delayed personal probe cannot report success after its connection was removed', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  const run = async (_app, { action, spec }) => {
    if (action === 'prepare') return { spec, view: { id: spec.id, canDelete: true }, summary: { readRevision: 'revision' } };
    assert.equal(action, 'probe');
    entered.resolve();
    return result.promise;
  };
  const service = local.install({ ...f, run });
  const manage = (action, input) => service.manage(identity(), action, input);
  await manage('save', { server: f.server });
  const pending = manage('probe', { server: f.server });
  await entered.promise;
  await manage('delete', { id: f.server.id });
  result.resolve({ ok: true });
  await assert.rejects(pending, /刷新/);
  assert.deepEqual((await manage('list')).personal, []);
});

test('masked credentials require the same MySQL target and a single transport', needsRunner, async t => {
  const f = fixture(t);
  const key = 'connector-mysql';
  const server = { id: 'db-1', name: 'Orders', type: 'stdio', templateKey: key, approvedTarget: key,
    approved: true, enabled: true, env: { MYSQL_HOST: 'db.invalid', MYSQL_DATABASE: 'sample',
      MYSQL_USER: 'sample', MYSQL_PASSWORD: 'synthetic-value' } };
  const [row] = (await f.manage('save', { server })).personal;
  assert.equal(row.env.MYSQL_PASSWORD, '••••');
  const updated = { ...row, name: 'Orders 2' };
  await f.manage('preflight', { server: updated });
  await assert.rejects(f.manage('preflight', { server: { ...updated,
    env: { ...row.env, MYSQL_HOST: 'other.invalid' } } }));
  await assert.rejects(f.manage('preflight', { server: { ...updated, apiDefinition: { tools: [] } } }));
  const clock = { id: row.id, name: row.name, type: 'stdio', templateKey: 'mcp-time', approved: true,
    approvedTarget: 'mcp-time', enabled: false };
  await assert.rejects(f.manage('save', { server: clock, original: row }));
  const saved = await f.manage('save', { server: updated, original: row });
  assert.equal(saved.personal[0].name, updated.name);
});

test('only the first instance of each built-in is protected against removal', needsRunner, async t => {
  const f = fixture(t);
  for (const id of ['clock-a', 'clock-b']) {
    await f.manage('save', { server: { id, name: id, type: 'stdio', templateKey: 'mcp-time',
      approvedTarget: 'mcp-time', approved: true, enabled: false } });
  }
  const [primary, extra] = (await f.manage('list')).personal;
  assert.equal(primary.canDelete, false);
  assert.equal(extra.canDelete, true);
  await assert.rejects(f.manage('delete', { id: primary.id }));
  assert.deepEqual((await f.manage('delete', { id: extra.id, original: extra })).personal, [primary]);
});

test('personal HTTP MCP requires user selection and a live non-destructive read declaration', needsRunner, async t => {
  const f = fixture(t);
  const calls = [];
  let readOnlyHint = true;
  const listener = require('node:http').createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!raw) return res.writeHead(204).end();
    const { id, method, params } = JSON.parse(raw);
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    const read = { name: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint } };
    const catalog = [read, { ...read, name: 'other' }, { ...read, name: 'remove',
      annotations: { readOnlyHint: true, destructiveHint: true } }];
    if (method === 'tools/call') calls.push(params.name);
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1' } } : method === 'tools/list' ? { tools: catalog } :
      { content: [{ type: 'text', text: 'found' }] };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const url = 'http://127.0.0.1:' + listener.address().port + '/mcp';
  const server = { id: 'custom', name: 'Search', url, approvedTarget: url, approved: true, type: 'http', enabled: true };
  assert.equal((await f.manage('probe', { server })).requiresReadTools, true);
  await assert.rejects(f.manage('save', { server: { ...server, apiDefinition: { tools: [] } } }));
  server.enabledTools = ['search'];
  assert.equal((await f.manage('probe', { server })).ok, true);
  const [saved] = (await f.manage('save', { server })).personal;
  const choice = { id: server.id, server: server.name, revision: saved.localRevision, mode: 'read' };
  const call = tool => f.service.invoke(identity(), choice, { action: 'call', tool, arguments: {} });
  await call('search');
  await assert.rejects(call('other'));
  await assert.rejects(call('remove'));
  readOnlyHint = false;
  await assert.rejects(call('search'));
  assert.deepEqual(calls, ['search']);
});
