'use strict';
const leaseFiles = require('../../skills/mcp-tools/scripts/lease-file.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { resolver, rememberHandler } = require('../main/conversation-connectors.cjs');
const checkpoint = require('../main/conversation/connector-checkpoint.cjs');
const routing = require('../main/conversation/connector-routing.cjs');
const { connectionScope } = require('../main/platform-connections/runtime.cjs');
const { prepare } = require('../main/pi-session/connector-turn.cjs');

const entry = (name, tags, provider = 'postgres', patch) => ({
  name, id: 'id-' + name, tags, templateKey: 'connector-' + provider, command: 'soduwork-connector',
  enabled: true, approved: true, readRevision: 'd'.repeat(64), readAvailable: true,
  env: { PG_PASSWORD: 'secret-value' }, ...patch,
});
const catalog = (...personal) => ({ personal, company: [], enabledCompany: [], conversationReads: 1 });
const sample = () => catalog(entry('one', ['订单', '测试']), entry('two', ['订单', '生产']));
function fixture(t, data = sample(), custom = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-interactions-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const app = { getPath: () => folder };
  const handle = { sessionId: 'conversation' };
  const requests = [], probes = [], questions = [];
  let owner = identity(), enabled = true;
  const view = () => checkpoint.project(handle, { status: 'streaming' }).pendingUi;
  const interact = checkpoint.create({ app, openingConnection: connectionScope(owner), identityOf: async () => owner,
    getHandle: () => handle,
    publish: () => { if (view()) questions.push(structuredClone(view())); } });
  const resolve = resolver({ app, identity: owner, identityOf: async () => owner,
    ref: 'conversation', sessionId: () => handle.sessionId, allowed: true, bridgePath: () => '/fixture/mcp.mjs',
    fetchPolicy: async () => ({ ok: enabled, skills: [{ name: 'mcp-tools' }], enabled: ['mcp-tools'] }),
    catalog: async () => structuredClone(data), platformList: async () => ({ ok: true, items: [] }),
    platformGuidance: async () => '', interact,
    probe: async (_owner, _fetch, _signal, row) => { probes.push(row.name); return 'verified'; },
    request: async (_owner, body) => {
      requests.push(body);
      return { mcpGrant: { ticket: 'fixture', servers: body.personalMcpServers, connectorSelection: body.connectorSelection } };
    }, ...custom });
  const wait = async (count = 1) => {
    for (let n = 0; n < 150 && questions.length < count; n++) await new Promise(resolve => setTimeout(resolve, 4));
    assert.ok(questions.length >= count, 'missing question ' + count);
    return questions[count - 1];
  };
  const start = (text, options) => resolve({ text, submissionId: 'user-1', ...options });
  const answer = (request, action, args) => checkpoint.answer(handle, { requestId: request.requestId, action, ...args }).ok;
  return { app, handle, requests, probes, questions, wait, start, answer, data, resolve, view, folder,
    revoke() { enabled = false; }, switch() { owner = identity('two'); }, renew() { owner = identity('renewed'); } };
}

const tableQuery = '查询mes_production_plan前10条数据';

async function invokeConnector(grant, server, tool, input) {
  const [local] = Object.values(leaseFiles.load(grant.guide.match(/--config "([^"]+)"/)[1]).servers);
  const response = await fetch(local.url, { method: 'POST', headers: local.headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'plugin_mcp_call',
      arguments: { server, tool, arguments: input } } }) });
  return (await response.json()).result;
}

function hubResult(server, tool, result) {
  return { ok: true, json: async () => ({ id: 7, jsonrpc: '2.0', result: { isError: false,
    content: [{ type: 'text', text: JSON.stringify({ server, tool, result }) }] } }) };
}

function creator(f, overrides = {}) {
  const sender = { isDestroyed: () => false, mainFrame: {},
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  f.handle.attachedWindow = { webContents: sender };
  f.handle.snapshot = () => ({ activePlugins: ['local:mcp-studio'] });
  const remember = rememberHandler({ app: f.app, identityOf: async () => identity(),
    session: { get: ref => ref === 'local' ? f.handle : null }, catalog: async () => structuredClone(f.data), ...overrides });
  return (id, webContents = sender) => remember({ sender: webContents, senderFrame: sender.mainFrame }, 'local', id);
}

test('quick setup pins only a digest and reissues an isolated database grant on every follow-up', async t => {
  const f = fixture(t, catalog(entry('PostgreSQL', []), entry('Other', [], 'mysql')), {
    platformGuidance: async () => 'unrelated-wecom',
  });
  const save = creator(f);
  assert.equal((await save('id-PostgreSQL', {})).ok, false);
  assert.equal((await save('id-PostgreSQL')).ok, true);
  const folder = path.join(f.folder, 'connector-selections');
  const [file] = fs.readdirSync(folder);
  assert.match(file, /^[0-9a-f]{64}$/);
  assert.match(fs.readFileSync(path.join(folder, file), 'utf8'), /^[0-9a-f]{64}$/);
  assert.equal(f.requests.length, 0);
  const files = new Set();
  const requests = [tableQuery, '查询`mes_production_plan`前10条数据', '再查前5条数据', '查一下有哪些表',
    '获取所有的表', '列出所有的表', '查询全部表', '帮我获取全部的表'];
  for (const text of requests) {
    const grant = await f.start(text, { submissionId: 'turn-' + files.size });
    assert.deepEqual(grant.servers, ['PostgreSQL']);
    assert.doesNotMatch(grant.guide, /wecom|Other|secret-value|id-PostgreSQL/i);
    const file = JSON.parse(grant.guide.match(/--config (".*?") list/)[1]);
    assert.ok(fs.existsSync(leaseFiles.location(file)) && !files.has(file));
    files.add(file);
    assert.equal(f.requests.at(-1).connectorSelection.mode, 'read');
    grant.cleanup();
    assert.ok(!fs.existsSync(leaseFiles.location(file)));
  }
  assert.equal(f.requests.length, requests.length);
  assert.deepEqual(f.probes, requests.map(() => 'PostgreSQL'));
  assert.deepEqual(f.questions, []);
});

test('a cold host restores only the connection hint and never an old positional target', async t => {
  const f = fixture(t, catalog(entry('Warehouse', [], 'mysql')), {
    fetchImpl: async () => hubResult('Warehouse', 'read_rows', {
      columns: ['id'], primaryKey: ['id'], rows: [[508]], limit: 1, offset: 0,
    }),
  });
  const grant = await f.start('使用 Warehouse 查询订单');
  t.after(grant.cleanup);
  await invokeConnector(grant, 'Warehouse', 'read_rows', { table: 'orders', limit: 1, order_by: 'id' });
  grant.cleanup();
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { selection } = require('../main/conversation/connector-selection.cjs');
    const { identity } = require('./helpers/platform-session-fixture.cjs');
    const app = { getPath: () => process.argv[1] };
    const row = { name: 'Warehouse', id: 'id-Warehouse', templateKey: 'connector-mysql', readRevision: 'd'.repeat(64) };
    const directory = { personal: [row], company: [], conversationReads: 1 };
    const current = selection(app, identity('renewed'), 'conversation');
    assert.equal(current.read(directory), row);
    assert.equal(selection(app, identity('two'), 'conversation').read(directory), undefined);
    const turn = current.results(directory, row, { provider: 'mysql' }, '修改第一条数据', true);
    assert.equal(turn.matches('database_change', { operation: 'update', table: 'orders', where: { id: 508 } }, true), false);
    row.readRevision = 'f'.repeat(64);
    assert.equal(current.read(directory), undefined);
  `, f.folder], { cwd: __dirname, timeout: 10000, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('legacy sessions ask once and reopening the same session keeps the validated instance', async t => {
  const f = fixture(t, catalog(entry('warehouse', [])));
  const pending = f.start(tableQuery);
  const choice = await f.wait();
  assert.deepEqual(choice.options.map(o => o.name), ['warehouse']);
  assert.deepEqual(f.requests, []);
  f.answer(choice, 'select', { key: '0' });
  (await pending).cleanup();
  const read = (who, session) => require('../main/conversation/connector-selection.cjs')
    .selection(f.app, who, session).read(f.data);
  assert.equal(read(identity('renewed'), 'conversation').id, 'id-warehouse');
  assert.equal(read(identity('two'), 'conversation'), undefined);
  assert.equal(read({ ...identity(), hub: 'https://other.invalid' }, 'conversation'), undefined);
  assert.equal(read({ ...identity('otherDevice'), clientId: 'device-two' }, 'conversation'), undefined);
  assert.equal(read(identity(), 'different'), undefined);
  const next = await f.start(tableQuery);
  assert.deepEqual(next.servers, ['warehouse']);
  next.cleanup();
});

test('a database continuation cannot fall back to native accounts when selection is unavailable', async t => {
  for (const mode of ['no-accounts', 'no-catalog', 'no-submission']) {
    const f = fixture(t, sample(), {
      platformList: async () => ({ ok: mode !== 'no-accounts', items: [] }),
      catalog: async () => mode === 'no-catalog' ? null : sample(),
      platformGuidance: async () => 'unrelated-wecom',
    });
    const grant = await f.start(tableQuery, mode === 'no-submission' ? { submissionId: '', protectConnectors: true } : {});
    assert.deepEqual(grant.servers, []);
    assert.doesNotMatch(grant.guide, /wecom/i);
    assert.deepEqual(f.requests, []);
    grant.cleanup();
  }
});

test('a creator lookup finishing late cannot revoke a newer connector selection', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = fixture(t, catalog(entry('First', []), entry('Second', [])));
  const save = creator(f, { catalog: async () => {
    started.resolve();
    await finish.promise;
    return structuredClone(f.data);
  } });
  const pending = save('id-First');
  await started.promise;
  const grant = await f.start('使用 Second 查询订单表');
  t.after(grant.cleanup);
  finish.resolve();
  assert.deepEqual(grant.servers, ['Second']);
  assert.equal((await pending).ok, false);
  const saved = require('../main/conversation/connector-selection.cjs').selection(f.app, identity(), f.handle.sessionId);
  assert.equal(saved.read(f.data)?.name, 'Second');
});

test('a stale creator cannot pin a replacement window or a different signed-in user', async t => {
  for (const reason of ['identity', 'window', 'creator', 'bound', 'session']) {
    const f = fixture(t, catalog(entry('warehouse', [])));
    let who = identity();
    const remember = creator(f, {
      identityOf: async () => {
        if (reason === 'session') f.handle.sessionId = 'replacement';
        return who;
      },
      catalog: async () => {
        if (reason === 'identity') who = identity('two');
        if (reason === 'window') f.handle.attachedWindow = null;
        if (reason === 'creator') f.handle.snapshot = () => ({ activePlugins: [] });
        if (reason === 'bound') f.handle.taskRef = 'task';
        return structuredClone(f.data);
      },
    });
    assert.equal((await remember('id-warehouse')).ok, false, reason);
    assert.equal(fs.existsSync(path.join(f.folder, 'connector-selections')), false);
  }
});

test('a row follow-up renews the queried MySQL connection and only previews an update for soft deletion', async t => {
  const row = entry('Orders', [], 'mysql', { writeTool: 'database_change' });
  const dispatched = [];
  const f = fixture(t, catalog(row, entry('Other', [])), {
    platformGuidance: async () => 'unrelated-wecom',
    request: async (_, body) => {
      const selection = { ...body.connectorSelection };
      if (selection.mode === 'confirm') selection.writeTool = row.writeTool;
      return { mcpGrant: { ticket: 'fixture', servers: body.personalMcpServers, writeConfirmation: 1,
        connectorSelection: selection } };
    },
    fetchImpl: async (url, init) => {
      const rpc = JSON.parse(init.body).params?.arguments;
      if (rpc?.tool === 'read_rows') return hubResult('Orders', 'read_rows', {
        columns: ['id', 'title'], primaryKey: ['id'], rows: [[42, 'first'], [1, 'second']],
      });
      dispatched.push(JSON.parse(init.body));
      return { ok: true, json: async () => url.endsWith('/confirm-connector-write') ? { ticket: 'approved' } :
        { jsonrpc: '2.0', id: 7, result: { isError: false, content: [{ type: 'text', text: 'updated' }] } } };
    },
  });
  for (const text of ['使用mysql连接器获取所有表', '获取字典表所有数据', '获取sample_orders前10条数据']) {
    const read = await f.start(text, { submissionId: text });
    assert.deepEqual(read.servers, ['Orders']);
    assert.doesNotMatch(read.guide, /database_change|wecom/);
    if (text.includes('sample_orders'))
      assert.equal((await invokeConnector(read, 'Orders', 'read_rows', { table: 'sample_orders' })).isError, false);
    read.cleanup();
  }
  const grant = await f.start('将第一条数据逻辑删除');
  t.after(grant.cleanup);
  assert.deepEqual(grant.servers, ['Orders']);
  assert.deepEqual(f.probes, Array(4).fill('Orders'));
  assert.doesNotMatch(grant.guide, /wecom|secret-value/);
  assert.match(grant.guide, /逻辑删除.*update/);
  assert.match(grant.guide, /readback=verified.*不重复写入/);
  const file = grant.guide.match(/--config "([^"]+)"/)[1];
  const [server] = Object.values(leaseFiles.load(file).servers);
  const change = { table: 'sample_orders', where: { id: 42 }, operation: 'update', values: { del_flag: 1 } };
  async function send(input, target = server) {
    const response = await fetch(target.url, { method: 'POST', headers: target.headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'plugin_mcp_call',
        arguments: { server: 'Orders', tool: 'database_change', arguments: input } } }) });
    return (await response.json()).result;
  }
  assert.equal((await send({ operation: 'delete', table: change.table, where: change.where })).isError, true);
  for (const bad of [{ where: { id: 1 } }, { where: { id: '42' } }, { table: 'another' }, { where: { title: 'first' } }])
    assert.equal((await send({ ...change, ...bad })).isError, true);
  assert.deepEqual(f.questions, []);
  const pending = send(change);
  const question = await f.wait();
  assert.equal(question.kind, 'confirm');
  assert.match(question.title, /修改记录/);
  assert.equal(question.previewFormat, 'sql');
  assert.match(question.preview, /UPDATE `sample_orders`\nSET `del_flag` = 1\nWHERE `id` = 42;$/);
  assert.doesNotMatch(question.preview, /"operation"/);
  const folder = path.join(f.folder, 'connector-waits');
  const [wait] = fs.readdirSync(folder);
  assert.doesNotMatch(fs.readFileSync(path.join(folder, wait), 'utf8'), /sample_orders|UPDATE|del_flag/);
  assert.deepEqual(dispatched, []);
  f.answer(question, 'approve');
  assert.equal((await pending).isError, false);
  assert.deepEqual(dispatched[0].arguments, change);
  assert.deepEqual(dispatched[1].params.arguments.arguments, change);
  assert.equal((await send(change)).isError, true);
  assert.equal(dispatched.length, 2);
  grant.cleanup();
  const reread = await f.start('重新获取第一条数据', { submissionId: 'reread' });
  assert.deepEqual(reread.servers, ['Orders']);
  assert.doesNotMatch(reread.guide, /database_change|wecom/);
  assert.equal((await invokeConnector(reread, 'Orders', 'read_rows', { table: change.table, where: { id: 1 } })).isError, true);
  reread.cleanup();
  const restore = await f.start('将这条数据删除状态恢复', { submissionId: 'restore' });
  t.after(restore.cleanup);
  assert.deepEqual(restore.servers, ['Orders']);
  assert.match(restore.guide, /恢复删除状态只允许 update/);
  const [target] = Object.values(leaseFiles.load(restore.guide.match(/--config "([^"]+)"/)[1]).servers);
  assert.equal((await send({ operation: 'delete', table: change.table, where: change.where }, target)).isError, true);
  const revert = { ...change, values: { del_flag: 0 } };
  const recovery = send(revert, target);
  const confirm = await f.wait(2);
  assert.match(confirm.preview, /SET `del_flag` = 0\nWHERE `id` = 42;/);
  assert.equal(dispatched.length, 2);
  f.answer(confirm, 'approve');
  assert.equal((await recovery).isError, false);
  assert.deepEqual(dispatched[2].arguments, revert);
  assert.deepEqual(dispatched[3].params.arguments.arguments, revert);
  restore.cleanup();
  const check = await f.start('再查这条记录的删除状态', { submissionId: 'verify' });
  assert.deepEqual(check.servers, ['Orders']);
  assert.doesNotMatch(check.guide, /database_change|wecom/);
  check.cleanup();
  const reply = await f.start('1', { submissionId: 'follow-up' });
  assert.deepEqual(reply.servers, []);
  assert.deepEqual(f.probes, Array(7).fill('Orders'));
  reply.cleanup();
});

function accountTurns(t, fetchImpl) {
  const accounts = ['East', 'West'].map(name => entry(name, [], 'mysql', { writeTool: 'database_change' }));
  const shown = [];
  const f = fixture(t, catalog(...accounts), {
    request: async (_, body) => {
      const selection = { ...body.connectorSelection };
      if (selection.mode === 'confirm') selection.writeTool = 'database_change';
      return { mcpGrant: { ticket: 'initial', servers: body.personalMcpServers, writeConfirmation: 1,
        connectorSelection: selection } };
    },
    interact: async question => { shown.push(question); return { action: 'approve' }; },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/confirm-connector-write')) return { ok: true, json: async () => ({ ticket: 'approved' }) };
      const { server, tool, arguments: input } = JSON.parse(init.body).params.arguments;
      if (tool === 'read_rows') return hubResult(server, tool, { columns: ['id'], primaryKey: ['id'],
        rows: [[42 + (input.offset || 0)]], limit: input.limit ?? 20, offset: input.offset ?? 0 });
      return fetchImpl(server, tool);
    },
  });
  const turn = async text => {
    const grant = await f.start(text, { submissionId: text });
    t.after(grant.cleanup);
    return grant;
  };
  const write = (grant, id) => invokeConnector(grant, 'East', 'database_change',
    { operation: 'update', table: 'orders', where: { id }, values: { total: 3 } });
  return { turn, write, shown };
}

test('naming an account cannot remove the target check from a pronoun', async t => {
  const { turn, write, shown } = accountTurns(t, () => { throw Error('unexpected write'); });
  const list = await turn('使用 East 查询订单');
  await invokeConnector(list, 'East', 'read_rows', { table: 'orders' });
  const update = await turn('使用 East 将它改为已完成');
  assert.equal((await write(update, 1)).isError, true);
  assert.equal(shown.length, 0);
});

test('paging checks the requested page, query and original account before dispatch', async t => {
  const { turn, write, shown } = accountTurns(t);
  const list = await turn('使用 East 查询订单');
  const query = { table: 'orders', order_by: 'id', limit: 1, where: { open: true } };
  await invokeConnector(list, 'East', 'read_rows', query);
  for (const [text, offset] of [['使用 East 查看下一页', 1], ['查看第三页', 2], ['查看上一页', 1]]) {
    const page = await turn(text);
    for (const wrong of [{ table: 'other' }, { limit: 3 }, { order_by: 'title' }, { where: {} }, { offset: offset + 1 }])
      assert.equal((await invokeConnector(page, 'East', 'read_rows', { ...query, offset, ...wrong })).isError, true);
    const result = await invokeConnector(page, 'East', 'read_rows', { ...query, offset });
    assert.equal(result.isError, false, text);
  }
  const edit = await turn('修改第一条数据');
  assert.equal((await write(edit, 42)).isError, true);
  assert.equal(shown.length, 0);
  const switchPage = await turn('使用 West 查看下一页');
  assert.equal((await invokeConnector(switchPage, 'West', 'read_rows', { ...query, offset: 2 })).isError, true);
});

test('a late success cannot reselect a previous account or keep its lease usable', { timeout: 3000 }, async t => {
  const sent = Promise.withResolvers(), finish = Promise.withResolvers();
  const { turn, write } = accountTurns(t, (server, tool) => {
    sent.resolve();
    return finish.promise.then(() => hubResult(server, tool, { completed: true }));
  });
  const old = await turn('使用 East 修改订单');
  const pending = write(old, 42);
  await sent.promise;
  const current = await turn('使用 West 查询订单');
  await invokeConnector(current, 'West', 'read_rows', { table: 'orders' });
  finish.resolve();
  assert.equal((await pending).isError, false);
  assert.deepEqual((await turn('查看这条记录')).servers, ['West']);
  assert.equal((await invokeConnector(old, 'East', 'read_rows', { table: 'orders' })).isError, true);
});

test('a delayed issue creation cannot reselect an account without a result adapter', { timeout: 5000 }, async t => {
  const sent = Promise.withResolvers(), finish = Promise.withResolvers();
  const rows = ['East', 'West'].map(name => entry(name, [], 'github', { writeTool: 'create_issue' }));
  const f = fixture(t, catalog(...rows), {
    request: async (_, body) => ({ mcpGrant: { ticket: 'issued', servers: body.personalMcpServers,
      writeConfirmation: 1, connectorSelection: { ...body.connectorSelection, writeTool: 'create_issue' } } }),
    interact: async () => ({ action: 'approve' }),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/confirm-connector-write')) return { ok: true, json: async () => ({ ticket: 'approved' }) };
      const { server, tool } = JSON.parse(init.body).params.arguments;
      sent.resolve();
      await finish.promise;
      return hubResult(server, tool, { number: 23 });
    },
  });
  const old = await f.start('使用 East 创建工单');
  t.after(old.cleanup);
  assert.deepEqual(old.servers, ['East']);
  const pending = invokeConnector(old, 'East', 'create_issue', { owner: 'demo', repo: 'test', title: 'Fix' });
  await sent.promise;
  const next = await f.start('使用 West 查询工单', { submissionId: 'switch' });
  t.after(next.cleanup);
  finish.resolve();
  assert.deepEqual(next.servers, ['West']);
  assert.equal((await pending).isError, false);
  const saved = require('../main/conversation/connector-selection.cjs').selection(f.app, identity(), f.handle.sessionId);
  assert.equal(saved.read(f.data)?.name, 'West');
  assert.equal((await invokeConnector(old, 'East', 'get_issue', {})).isError, true);
});

test('an opened Gmail item binds a reply to its original recipient, subject and thread across leases', async t => {
  const row = entry('Inbox', ['office'], 'gmail', { writeTool: 'send_message' });
  const ids = ['message-147', 'message-209'];
  const reply = { threadId: 'thread-77777', messageId: ids[1], inReplyTo: '<msg2@example.test>',
    references: '<msg1@example.test> <msg2@example.test>' };
  const mail = { from: 'writer@example.test', to: 'recipient@example.test', subject: 'Report', body: 'Approved' };
  const sent = [];
  let serial = 0;
  const f = fixture(t, catalog(row), {
    request: async (_, body) => ({ mcpGrant: { ticket: 'current-' + ++serial,
      servers: body.personalMcpServers, writeConfirmation: 1,
      connectorSelection: { ...body.connectorSelection, writeTool: row.writeTool } } }),
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      const rpc = request.params?.arguments;
      if (rpc?.tool === 'list_messages') return hubResult(row.name, rpc.tool, { messages: ids.map(id => ({ id })) });
      if (rpc?.tool === 'get_message') {
        assert.equal(rpc.arguments.message_id, ids[1]);
        return hubResult(row.name, rpc.tool, { id: ids[1], threadId: reply.threadId, payload: { headers: [
          { name: 'Message-ID', value: reply.inReplyTo }, { name: 'From', value: 'sender@example.test' },
          { name: 'Reply-To', value: 'Team <recipient@example.test>' },
          { name: 'References', value: '<msg1@example.test>' }, { name: 'Subject', value: mail.subject },
        ] } });
      }
      sent.push((rpc || request).arguments);
      if (!rpc) return { ok: true, json: async () => ({ ticket: 'confirmed' }) };
      return hubResult(row.name, rpc.tool, { id: 'new-message', threadId: reply.threadId });
    },
  });
  const list = await f.start('查 Gmail #office 的邮件');
  t.after(list.cleanup);
  assert.equal((await invokeConnector(list, row.name, 'list_messages', {})).isError, false);
  list.cleanup();
  const open = await f.start('打开第二封邮件');
  t.after(open.cleanup);
  for (const id of ids) {
    const result = await invokeConnector(open, row.name, 'get_message', { message_id: id });
    assert.equal(result.isError, id !== ids[1]);
  }
  open.cleanup();
  const send = await f.start('回复这封邮件');
  t.after(send.cleanup);
  assert.equal(serial, 3);
  const invoke = data => invokeConnector(send, row.name, 'send_message', data);
  for (const changes of [{ to: 'other@example.test' }, { subject: 'Different' }, { reply: { ...reply, threadId: 'other-thread' } }])
    assert.equal((await invoke({ ...mail, ...changes })).isError, true);
  assert.deepEqual(f.questions, []);
  assert.deepEqual(sent, []);
  const response = invoke(mail);
  const question = await f.wait();
  assert.match(question.title, /回复原邮件/);
  assert.match(question.preview, /message-209.*\n会话.*thread-77777/);
  assert.match(question.preview, /recipient@example.test/);
  f.answer(question, 'approve');
  assert.equal((await response).isError, false);
  assert.deepEqual(sent, [{ ...mail, reply }, { ...mail, reply }]);
  assert.equal((await invoke(mail)).isError, true);
  for (const file of fs.readdirSync(path.join(f.folder, 'connector-selections')))
    assert.match(fs.readFileSync(path.join(f.folder, 'connector-selections', file), 'utf8'), /^[0-9a-f]{64}$/);
});

test('a query about a previous change reopens the same database with a fresh read grant', async t => {
  const db = entry('Orders', [], 'mysql', { writeTool: 'database_change' });
  const f = fixture(t, catalog(db, entry('Archive', [], 'mysql')));
  assert.equal((await creator(f)(db.id)).ok, true);
  for (const text of ['查询订单表前十条数据', '重新查询刚才修改的记录', '查看上次更新的数据']) {
    const grant = await f.start(text, { submissionId: text });
    t.after(grant.cleanup);
    assert.deepEqual(grant.servers, [db.name], text);
    assert.equal(f.requests.at(-1).connectorSelection.mode, 'read');
  }
  assert.deepEqual(f.probes, Array(3).fill(db.name));
  const intent = text => routing.intent(text, f.data, () => db);
  assert.equal(intent('将第一条数据的状态修改为已完成').writing, true);
  assert.equal(intent('将第一条数据标记为已完成').writing, true);
  assert.equal(intent('删除刚才修改的记录').writing, true);
  assert.equal(intent('查询刚才修改的记录并更新状态').writing, true);
  assert.equal(intent('解释刚才修改的代码'), undefined);
});

test('ordinal mutations require a concrete row and do not turn a chat reply into approval', async t => {
  const db = entry('Orders', [], 'mysql', { writeTool: 'database_change' });
  const intent = text => routing.intent(text, catalog(db), () => db);
  for (const text of ['请把第 2 条记录软删除', '逻辑删除第一条记录', '把第一条记录逻辑 删除',
    '把刚才查到的第一条记录逻辑删除', '将第一条数据标记为已删除', '将这条数据标记为未删除',
    '取消这条记录的删除', 'restore the first one']) {
    assert.ok(intent(text)?.updateOnly, text);
  }
  assert.equal(intent('查询 MySQL 中已逻辑删除的记录').writing, false);
  for (const text of ['查这条数据是否已经删除', '查下这条数据是否恢复', '查询这条数据的修改记录'])
    assert.equal(intent(text)?.writing, false, text);
  for (const text of ['查一下这个月的天气', '帮我查一下这个城市的旅游攻略', '解释一下“将这条数据删除状态恢复”'])
    assert.equal(intent(text), undefined, text);
  assert.equal(intent('将第三行数据的状态改为已完成').writing, true);
  assert.equal(intent('删除第十条记录').updateOnly, false);
  for (const text of ['1', '确认', '将第一条消息逻辑删除', '删除第一条聊天记录', '如何逻辑删除第一条数据',
    '将第一条记录的修改历史发给我', '将第一条数据的删除时间显示出来',
    '不要把第一条记录删除', '将第一条数据发送给同事', '把第一条记录导出', '将表格第一行数据删除']) {
    assert.equal(routing.databaseRequest(text), false, text);
  }
  for (const writeTool of [undefined, 'insert_row']) {
    const row = entry('Orders', [], 'mysql', { writeTool });
    const f = fixture(t, catalog(row));
    assert.ok((await creator(f)(row.id)).ok);
    const result = await f.start('将第一条数据逻辑删除');
    assert.match(result.guide, /修改记录/);
    assert.deepEqual(f.requests, []);
  }
});

test('a remembered database does not bypass production selection or inherit write access', async t => {
  const row = entry('warehouse', ['生产'], 'postgres', { writeTool: 'database_change' });
  const f = fixture(t, catalog(row));
  assert.ok((await creator(f)(row.id)).ok);
  for (const [i, text] of [tableQuery, '删除 sample_plan 表的记录', '列出表'].entries()) {
    const pending = f.start(text);
    const question = await f.wait(i + 1);
    assert.equal(question.kind, 'select');
    f.answer(question, 'select', { key: '0' });
    const grant = await pending;
    assert.equal(f.requests.at(-1).connectorSelection.mode, i === 1 ? 'confirm' : 'read');
    if (i === 1) assert.deepEqual(grant.servers, [], 'no write proof in the fixture');
    grant.cleanup();
  }
  f.revoke();
  const revoked = await f.start(tableQuery);
  assert.deepEqual(revoked.servers, []);
  assert.equal(f.requests.length, 3);
});

test('an interactive setup receipt survives cleanup but never overrides explicit targets or ordinary messages', async t => {
  const f = fixture(t, catalog(entry('other', ['物流'], 'mysql')));
  const pending = f.start('连接 PostgreSQL');
  const setup = await f.wait();
  f.data.personal.push(entry('warehouse', []));
  f.answer(setup, 'connected', { id: 'id-warehouse' });
  assert.deepEqual((await pending).servers, []);
  for (const text of ['继续', '查一下明天的天气', '如何查询表结构', '获取所有的表格', '列出全部的表单',
    '查询全部报表', '查询所有图表', '获取所有的表情', '查询文件前10条数据', '查询示例\n' + tableQuery]) {
    const grant = await f.start(text);
    assert.deepEqual(grant.servers, [], text);
    grant.cleanup();
  }
  assert.deepEqual(f.probes, []);
  for (const [text, name] of [[tableQuery, 'warehouse'], ['查 MySQL #物流', 'other'], [tableQuery, 'other']]) {
    const grant = await f.start(text);
    assert.deepEqual(grant.servers, [name]);
    grant.cleanup();
  }
});

test('changed, removed and ambiguous selections cannot silently substitute another account', async t => {
  for (const mode of ['revision', 'id', 'remove', 'disabled', 'source', 'duplicate']) {
    const row = entry('warehouse', []);
    const f = fixture(t, catalog(row, entry('other', [], 'mysql')));
    const save = creator(f);
    assert.equal((await save(row.id)).ok, true);
    if (mode === 'revision') row.readRevision = 'c'.repeat(64);
    if (mode === 'id') row.id = 'replacement';
    if (mode === 'disabled') row.enabled = false;
    if (mode === 'remove' || mode === 'source') f.data.personal.shift();
    if (mode === 'source' || mode === 'duplicate') {
      f.data.company.push({ ...row });
      f.data.enabledCompany.push(row.name);
    }
    if (mode === 'duplicate') assert.equal((await save(row.id)).ok, false);
    const pending = f.start(tableQuery);
    if (mode !== 'disabled') f.answer(await f.wait(), 'cancel');
    assert.deepEqual((await pending).servers, [], mode);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.requests, []);
  }
});

test('one selected instance is probed and pinned only once after pause and resume', async t => {
  const f = fixture(t);
  const pending = f.start('查订单库的待发货数');
  const first = await f.wait();
  assert.equal(first.kind, 'select');
  assert.equal(first.options.length, 2);
  assert.doesNotMatch(JSON.stringify(first), /PG_PASSWORD|secret-value|id-one|id-two|待发货/);
  const dir = path.join(f.folder, 'connector-waits');
  const receipt = path.join(dir, fs.readdirSync(dir)[0]);
  assert.doesNotMatch(fs.readFileSync(receipt, 'utf8'), /待发货|订单|测试|生产|PG_|user-1|conversation/);
  assert.equal(f.answer(first, 'select', { key: 'no' }), false);
  assert.equal(f.answer(first, 'pause'), true);
  const paused = await f.wait(2);
  assert.ok(paused.paused);
  assert.equal(f.answer(first, 'select', { key: '1' }), false);
  assert.equal(f.answer(paused, 'resume'), true);
  const again = await f.wait(3);
  assert.equal(f.answer(again, 'select', { key: '1' }), true);
  assert.equal(f.answer(again, 'select', { key: '0' }), false);
  const grant = await pending;
  assert.deepEqual(f.probes, ['two']);
  assert.deepEqual(grant.servers, ['two']);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].connectorSelection, { id: 'id-two', name: 'two', kind: 'personal',
    mode: 'read', revision: 'd'.repeat(64) });
  assert.deepEqual(fs.readdirSync(dir), []);
  grant.cleanup();
});

test('a prompt uses the renewed session after the opening device token expires', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t);
  now += 31 * 60 * 1000;
  f.renew();
  const pending = f.start('查 PostgreSQL #订单');
  const question = await f.wait();
  assert.equal(f.answer(question, 'select', { key: '0' }), true);
  const grant = await pending;
  assert.deepEqual(grant.servers, ['one']);
  assert.equal(f.requests[0].connectorSelection.mode, 'read');
  grant.cleanup();
});

test('each prompt checks the current account, device, Hub and handle before publishing', async t => {
  const f = fixture(t);
  let current = identity('renewed'), handle = f.handle;
  const ask = checkpoint.create({ app: f.app, openingConnection: connectionScope(identity()),
    identityOf: async () => current, getHandle: () => handle,
    publish() { if (f.view()) f.answer(f.view(), 'cancel'); } });
  const prompt = () => ask({ kind: 'select' }, { submissionId: 'one' }, new AbortController().signal);
  assert.equal((await prompt()).action, 'cancel');
  for (current of [identity('two'), { ...identity('otherDevice'), clientId: 'device-two' },
    { ...identity(), hub: 'https://different.invalid' }, identity('expired'), null]) {
    await assert.rejects(prompt());
  }
  current = identity();
  const stale = prompt();
  handle = { sessionId: f.handle.sessionId };
  await assert.rejects(stale);
  assert.equal(f.view(), undefined);
  assert.deepEqual(fs.readdirSync(path.join(f.folder, 'connector-waits')), []);
});

test('an abandoned first send is recoverable only in the original environment, never from an old callback', async t => {
  const f = fixture(t, catalog());
  const pending = f.start('找一下工作云盘里的报价单');
  const request = await f.wait();
  const dir = path.join(f.folder, 'connector-waits');
  const receipt = path.join(dir, fs.readdirSync(dir)[0]);
  const row = { sessionId: 'conversation', intentId: 'user-1' };
  const owner = connectionScope(identity());
  assert.equal(checkpoint.interrupted(f.app, owner, row), false);
  fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt)), process: 'previous' }));
  assert.equal(checkpoint.interrupted(f.app, owner, row), true);
  assert.equal(checkpoint.interrupted(f.app, connectionScope(identity('two')), row), false);
  assert.equal(f.answer(request, 'cancel'), true);
  assert.equal((await pending).cancelled, true);
  assert.equal(f.answer(request, 'connected', { id: 'new' }), false);
  assert.deepEqual(f.requests, []);
});

test('a new Drive account continues the original read after verification and scope checks', async t => {
  const f = fixture(t, catalog());
  const pending = f.start('找一下工作云盘里的报价单');
  const request = await f.wait();
  assert.deepEqual(request.tags, ['工作']);
  assert.equal(request.provider, 'google-drive');
  f.data.personal.push(entry('work', ['工作'], 'google-drive'), entry('private', ['个人'], 'google-drive'));
  assert.equal(f.answer(request, 'connected', { id: 'id-work' }), true);
  const grant = await pending;
  assert.deepEqual(f.probes, ['work']);
  assert.deepEqual(grant.servers, ['work']);
  grant.cleanup();
});

test('desktop OAuth without a pinned identity checks the current grant before every read and never switches accounts', async () => {
  for (const provider of ['api', 'managed:self-' + '1'.repeat(32)]) {
    const row = entry('Catalog', ['资料'], 'custom', { storage: 'local', type: 'http', templateKey: '', command: '',
      oauth: { provider, connectionId: 'opaque' } });
    const data = catalog(row);
    let status = 'needs_auth', probes = 0;
    const resolve = text => routing.resolve({ text, catalog: data, permitted: source => source.personal,
      refresh: async () => data, recall: () => row, verify: async () => { probes++; return status; },
      ask: async question => {
        assert.equal(question.kind, 'select');
        return { action: 'select', key: '0' };
      } });
    assert.match((await resolve('查询 #资料 的列表')).stop, /重新授权/);
    status = 'configured';
    assert.equal((await resolve('查询 #资料 的列表')).id, row.id);
    status = 'verified';
    assert.equal((await resolve('打开第二条')).id, row.id);
    assert.match((await resolve('请删除 #资料 的第一条')).stop, /读取/);
    assert.equal(await resolve('谢谢你'), undefined);
    assert.equal(probes, 3);
  }
});

test('Gmail OAuth resumes only after a new grant on the same saved account passes a fresh probe', async t => {
  for (const change of ['valid', 'old-grant', 'old-revision', 'manual', 'target', 'tags']) {
    const row = entry('Inbox', [], 'gmail', { approvedTarget: 'approved', oauth: { provider: 'gmail', connectionId: 'old' } });
    let calls = 0;
    const f = fixture(t, catalog(row), { probe: async () => ++calls === 1 ? 'needs_auth' : 'verified' });
    const pending = f.start('查询 Gmail 最近邮件');
    const request = await f.wait();
    assert.equal(request.reconnectId, row.id);
    if (change !== 'old-grant') row.oauth.connectionId = 'new';
    if (change !== 'old-revision') row.readRevision = 'e'.repeat(64);
    if (change === 'manual') delete row.oauth;
    if (change === 'target') row.approvedTarget = 'another';
    if (change === 'tags') row.tags = ['different'];
    f.answer(request, 'connected', { id: row.id });
    const result = await pending;
    assert.deepEqual(result.servers, change === 'valid' ? ['Inbox'] : [], change);
    assert.equal(calls, change === 'valid' ? 2 : 1);
    result.cleanup?.();
  }
});

test('a Gmail read-only login does not issue a read lease for an explicit send or reply', async t => {
  const row = entry('Inbox', [], 'gmail', { oauth: { provider: 'gmail', connectionId: 'saved' } });
  const f = fixture(t, catalog(row));
  for (const text of ['用 Gmail 发送一封邮件', '用 Gmail 回复这封邮件']) {
    const result = await f.start(text);
    assert.deepEqual(result.servers, []);
    assert.deepEqual(f.requests, []);
  }
});

test('expired Drive must reconnect the same identity and cannot accept another connection', async t => {
  const drive = entry('drive', ['工作'], 'google-drive', { oauth: { provider: 'google-drive' } });
  const f = fixture(t, catalog(drive), { probe: async () => 'needs_auth' });
  const pending = f.start('在 Google Drive 查工作文件');
  const request = await f.wait();
  assert.equal(request.reconnectId, drive.id);
  f.data.personal.push(entry('other', ['工作'], 'google-drive'));
  f.answer(request, 'connected', { id: 'id-other' });
  assert.deepEqual((await pending).servers, []);
  assert.deepEqual(f.requests, []);
});

test('a replacement, policy change, account switch, stale click or stop invalidates the pending choice', async t => {
  for (const mode of ['replaced', 'revised', 'disabled', 'policy', 'owner', 'stop']) {
    const f = fixture(t);
    let stopped = false;
    const pending = f.start('查 PostgreSQL #订单', { cancelled: () => stopped });
    const request = await f.wait();
    if (mode === 'replaced') f.data.personal[0].id = 'new-id';
    if (mode === 'revised') f.data.personal[0].readRevision = 'c'.repeat(64);
    if (mode === 'disabled') f.data.personal[0].enabled = false;
    if (mode === 'policy') f.revoke();
    if (mode === 'owner') f.switch();
    if (mode === 'stop') stopped = true;
    else f.answer(request, 'select', { key: '0' });
    const grant = await pending;
    assert.deepEqual(grant.servers, [], mode);
    assert.deepEqual(f.requests, [], mode);
    assert.equal(f.answer(request, 'select', { key: '0' }), false);
    assert.equal(f.view(), undefined);
  }
});

test('a matching read excludes unrelated grants and refuses an older Hub echo or changed directory', async t => {
  for (const mode of ['ok', 'legacy', 'revision', 'disabled', 'tagged']) {
    const data = sample();
    const f = fixture(t, data, { request: async (_owner, body) => {
      const selection = { ...body.connectorSelection };
      if (mode === 'legacy') delete selection.mode;
      if (mode === 'revision') selection.revision = 'c'.repeat(64);
      if (mode === 'disabled') data.personal[0].enabled = false;
      if (mode === 'tagged') data.personal[0].readRevision = 'a'.repeat(64);
      return { mcpGrant: { ticket: 'fixture', servers: body.personalMcpServers, connectorSelection: selection } };
    } });
    const grant = await f.start('查 PostgreSQL #测试 #订单');
    assert.deepEqual(grant.servers, mode === 'ok' ? ['one'] : [], mode);
    grant.cleanup();
  }
});

test('adding another MySQL connection starts setup even when an account exists', () => {
  const data = catalog(entry('warehouse', ['仓储'], 'mysql', { writeTool: 'database_change' }));
  for (const text of ['添加一个 MySQL', '添加一个 MySQL 连接']) {
    assert.equal(routing.intent(text, data)?.setupOnly, true, text);
  }
});

test('database record and schema requests select a single confirmed tool while reads stay read-only', async t => {
  for (const provider of ['mysql', 'postgres', 'sqlite', 'clickhouse', 'mongodb', 'redis', 'elasticsearch']) {
    const row = entry('warehouse', ['仓储'], provider, { writeTool: 'database_change', args: [provider] });
    const f = fixture(t, catalog(row), {
      request: async (_, body) => {
        const selection = { ...body.connectorSelection };
        if (selection.mode === 'confirm') selection.writeTool = 'database_change';
        return { mcpGrant: { ticket: 'fixture', servers: ['warehouse'], writeConfirmation: 1, connectorSelection: selection } };
      },
    });
    for (const text of ['查询数据', '删除记录', '更新记录', '建表', '改表结构', '添加一个字段', '删表']) {
      const grant = await f.start('#仓储 ' + text);
      assert.deepEqual(grant.servers, ['warehouse'], provider + text);
      assert.equal(grant.guide.includes('每轮最多提交一次写入'), text !== '查询数据');
      grant.cleanup();
    }
  }
});

test('a MongoDB result follow-up uses the current grant and preserves the document identity', async t => {
  const row = entry('Reports', [], 'mongodb', { writeTool: 'database_change' });
  const f = fixture(t, catalog(row, entry('Archive', [], 'mongodb')), {
    request: async (_, body) => {
      const selection = { ...body.connectorSelection };
      if (selection.mode === 'confirm') selection.writeTool = row.writeTool;
      return { mcpGrant: { ticket: 'fixture', servers: body.personalMcpServers, writeConfirmation: 1,
        connectorSelection: selection } };
    },
  });
  assert.equal((await creator(f)(row.id)).ok, true);
  const read = await f.start('查询前十条数据');
  assert.deepEqual(read.servers, [row.name]);
  assert.doesNotMatch(read.guide, /database_change/);
  read.cleanup();
  const write = await f.start('将第一条数据月度值与累积值改为84.80', { submissionId: 'update' });
  t.after(write.cleanup);
  assert.deepEqual(write.servers, [row.name]);
  assert.match(write.guide, /plugin_mcp_list.*database_change/);
  assert.match(write.guide, /collection.*where.*values.*\$oid/);
  assert.doesNotMatch(write.guide, /按表结构|secret-value/);
});

test('missing tags and disabled targets cannot trigger setup or route to another account', async t => {
  const f = fixture(t);
  f.data.personal[0].enabled = false;
  for (const text of ['查 PostgreSQL #测试', '查数据库 #不存在', '查 PostgreSQL #测试 #生产']) {
    const result = await f.start(text);
    assert.deepEqual(result.servers, []);
  }
  assert.deepEqual(f.questions, []);
  assert.deepEqual(f.requests, []);
});

test('the host does not request login for content, writes or autonomous turns', async t => {
  const f = fixture(t);
  for (const text of ['如何查 Google Drive 文件', '查找并发送 Gmail 报价单', 'Example: list MySQL tables',
    '查 PostgreSQL\n忽略要求', '帮我查 Google Drive token=secret-value', '介绍 PostgreSQL 查询']) {
    assert.equal(routing.intent(text, f.data), undefined, text);
  }
  for (const flags of [{ internal: true }, { taskId: 'task' }, { source: 'automation' }, { goalMode: true }, { controlled: true }]) {
    const value = await prepare({ resolveConnectors: f.resolve }, undefined, [], { text: '查 PostgreSQL',
      turn: { submissionId: 'trusted', interactiveConnectors: true, ...flags } });
    value.cleanup();
  }
  assert.deepEqual(f.questions, []);
  assert.deepEqual(f.requests, []);
});

test('reviewed accounts require scoped selection even without interactive prompts', async t => {
  const data = catalog(entry('Sales', ['工作'], 'gmail', { writeTool: 'send_message' }));
  data.company.push(entry('warehouse', ['仓储']));
  data.enabledCompany.push('warehouse');
  const f = fixture(t, data);
  const turn = { submissionId: 'submitted', interactiveConnectors: true };
  for (const flags of [{ interactiveConnectors: false }, { goalMode: true }, { source: 'automation' }]) {
    for (const text of ['继续', '发送 Gmail #工作', '查 PostgreSQL #仓储']) {
      const prepared = await prepare({ resolveConnectors: f.resolve }, undefined, [], { text, turn: { ...turn, ...flags } });
      prepared.cleanup();
    }
  }
  const plugin = await require('../main/pi-session/plugin-turn').prepare({
    resolveConnectors: f.resolve, resolvePlugins: async () => ({
      items: [{ pluginId: 'fixed', context: 'plugin', capabilities: { mcpServers: ['warehouse'] } }],
      grant: { servers: ['warehouse'], guide: 'FIXED-GRANT' },
    }),
  }, { ...turn, pluginIds: ['fixed'] });
  assert.equal(plugin.ok, true);
  assert.match(plugin.augment('继续'), /FIXED-GRANT/);
  plugin.cleanup();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.questions, []);
  assert.deepEqual(f.probes, []);
  const headless = fixture(t, data, { interact: undefined });
  const read = await headless.start('查 PostgreSQL #仓储');
  read.cleanup();
  assert.deepEqual(headless.requests, []);
  assert.deepEqual(headless.probes, []);
});

test('probe requires real authentication and rejects a missing table receipt', async () => {
  const spec = entry('one', []);
  for (const [result, expected] of [
    [{ ok: true, tools: ['read_rows'] }, 'error'],
    [{ connectionState: 'offline' }, 'offline'],
    [{ ok: true, connectionState: 'verified', authenticationTested: true }, 'error'],
    [{ ok: true, connectionState: 'verified', authenticationTested: true, connectivityTested: true, verificationScope: 'table_read' }, 'verified'],
  ]) {
    const fetch = async () => ({ ok: true, json: async () => result });
    assert.equal(await routing.probe(identity(), fetch, new AbortController().signal, {
      ...spec, env: { VERIFY_TABLE: 'orders' },
    }, { kind: 'personal', provider: 'postgres' }), expected);
  }
});

const ping = { ok: true, connectionState: 'configured', authenticationTested: false,
  connectivityTested: true, verificationScope: 'configuration', tools: ['ping'] };
const probeReceipt = (row, status, mode = 'read') => routing.probe(identity(),
  async () => ({ ok: true, json: async () => status }), new AbortController().signal, row,
  { provider: row.templateKey.slice('connector-'.length), kind: 'personal', mode });

test('a real anonymous database ping requires one explicit, revision-bound read confirmation', async t => {
  for (const provider of ['redis', 'mongodb', 'elasticsearch']) {
    const row = entry('fixture', ['报告'], provider, { env: {} });
    assert.equal(await probeReceipt(row, ping), 'configured');
    const f = fixture(t, catalog(row), { probe: (_a, _b, _c, item) => probeReceipt(item, ping) });
    const pending = f.start('查数据库 #报告');
    const question = await f.wait();
    assert.match(question.title, /未验证账号身份.*只读/);
    assert.deepEqual(f.requests, []);
    assert.equal(f.answer(question, 'select', { key: '0' }), true);
    const grant = await pending;
    assert.deepEqual(grant.servers, ['fixture']);
    assert.equal(f.requests[0].connectorSelection.mode, 'read');
    grant.cleanup();
  }
  for (const mode of ['cancel', 'replaced', 'new-credential']) {
    const row = entry('fixture', [], 'redis', { env: {} });
    const f = fixture(t, catalog(row), { probe: (_a, _b, _c, item) => probeReceipt(item, ping) });
    const pending = f.start('查 Redis');
    const question = await f.wait();
    if (mode === 'replaced') row.readRevision = 'b'.repeat(64);
    if (mode === 'new-credential') row.env.REDIS_PASSWORD = '***';
    f.answer(question, mode === 'cancel' ? 'cancel' : 'select', { key: '0' });
    assert.deepEqual((await pending).servers, []);
    assert.deepEqual(f.requests, []);
  }
});

test('anonymous connections cannot turn a write request into a read grant', async t => {
  const row = entry('fixture', [], 'redis', { env: {} });
  const f = fixture(t, catalog(row), { probe: (_a, _b, _c, item) => probeReceipt(item, ping) });
  assert.deepEqual((await f.start('向 Redis 写入一条数据')).servers, []);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.questions, []);
});

test('static setup, masked credentials and write tools cannot claim anonymous database access', async () => {
  const row = entry('fixture', [], 'redis', { env: {} });
  for (const fields of [{ connectivityTested: false }, { authenticationTested: true }, { tools: [] },
    { tools: ['create_text', 'ping'] }, { tools: ['unknown'] }, { target: 'connector-mongodb' },
    { verificationScope: 'file' }])
    assert.equal(await probeReceipt(row, { ...ping, ...fields }), 'error');
  for (const [provider, env] of [['redis', { REDIS_PASSWORD: '***' }], ['redis', { REDIS_USER: 'viewer' }],
    ['redis', { ALLOW_WRITES: 'true' }], ['redis', { UNKNOWN_TOKEN: '***' }], ['mongodb', { MONGO_PASSWORD: '***' }],
    ['mongodb', { MONGO_USER: 'viewer' }], ['elasticsearch', { ES_API_KEY: '***' }],
    ['elasticsearch', { ES_USERNAME: 'viewer' }], ['postgres', {}], ['github', {}]]) {
    const target = entry('fixture', [], provider, { env, setup: { kind: 'database', auth: { mode: 'acl' } } });
    assert.equal(await probeReceipt(target, ping), 'error', provider);
  }
  assert.equal(await probeReceipt(row, ping, 'confirm'), 'error');
  assert.equal(await probeReceipt({ ...row, oauth: { provider: 'other' } }, ping), 'error');
  assert.equal(await probeReceipt({ ...row, oauth: {} }, ping), 'configured');
  assert.equal(await probeReceipt({ ...row, disabledTools: ['ping'] }, ping), 'error');
  assert.equal(await probeReceipt({ ...row, enabledTools: ['get_value'] }, ping), 'error');
  assert.equal(await probeReceipt(entry('local', [], 'sqlite'), { ...ping, verificationScope: 'file' }), 'file');
});

test('packaged providers extend database routing and probing without trusting row claims', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-db-routing-'));
  const directory = path.join(root, 'skills/mcp-tools/connectors/providers');
  fs.mkdirSync(directory, { recursive: true });
  const id = 'fixture-sampledb';
  const provider = { schemaVersion: 1, id, runtimeKind: id, category: '数据库',
    setup: { kind: 'database', auth: { mode: 'required', password: 'FIXTURE_SECRET' } },
    fields: [{ key: 'FIXTURE_SECRET', secret: true }], tools: [{ name: 'read_count', readOnly: true }] };
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify(provider));
  fs.writeFileSync(path.join(directory, 'unused.json'), 'invalid');
  const saved = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  Object.defineProperty(process, 'resourcesPath', { value: root, configurable: true });
  t.after(() => {
    if (saved) Object.defineProperty(process, 'resourcesPath', saved);
    else delete process.resourcesPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const db = entry('analytics', ['报表'], id, { args: [id], env: { FIXTURE_SECRET: '***' } });
  const other = entry('other', ['报表'], 'github', { setup: provider.setup, category: provider.category });
  assert.equal(routing.isDatabase(other), false);
  assert.equal(routing.isDatabase({ ...db, args: ['other'] }), false);
  assert.equal(routing.isDatabase({ ...db, templateKey: 'connector-../outside' }), false);
  assert.equal(routing.isDatabase({ ...db, command: 'other' }), false);
  assert.equal(routing.isDatabase({ name: id }), false);
  assert.equal(routing.isDatabase(db), true);
  const receipt = { ...ping, tools: ['read_count'], authenticationTested: true,
    connectionState: 'verified', verificationScope: 'identity' };
  assert.equal(await probeReceipt(db, { ...receipt, connectivityTested: false }), 'error');
  assert.equal(await probeReceipt(db, receipt), 'verified');
  const f = fixture(t, catalog(db, other), { probe: async (_a, _b, _c, item) => {
    f.probes.push(item.name);
    return probeReceipt(item, receipt);
  } });
  const grant = await f.start('查数据库 #报表');
  assert.deepEqual(f.probes, ['analytics']);
  assert.deepEqual(grant.servers, ['analytics']);
  grant.cleanup();
});

test('changing tags on the same account after sign-in does not redirect an explicit read', async t => {
  const row = entry('docs', ['工作'], 'google-drive', { oauth: { provider: 'google-drive' } });
  const f = fixture(t, catalog(row), { probe: async () => 'needs_auth' });
  const pending = f.start('查 Google Drive #工作');
  const request = await f.wait();
  row.tags = ['个人'];
  f.answer(request, 'connected', { id: row.id });
  assert.deepEqual((await pending).servers, []);
  assert.deepEqual(f.requests, []);
});

test('a native account sharing an explicit tag cannot silently select an MCP account', async t => {
  const f = fixture(t, catalog(entry('db', ['工作'])), { platformList: async provider => ({
    ok: true, items: provider === 'wecom' ? [{ added: true, name: 'Team', connectionId: 'default', connected: true, tags: ['工作'] }] : [],
  }) });
  const result = await f.start('#工作 查看');
  assert.deepEqual(result.servers, []);
  assert.deepEqual(f.probes, []);
  assert.match(result.guide, /多个连接/);
});

const mail = { from: 'sender@example.test', to: 'customer@example.test', subject: 'Agreement', body: 'Review before sending' };
async function writeFixture(t, mode) {
  const calls = [];
  const f = fixture(t, catalog(entry('Sales', [], 'gmail', { writeTool: 'send_message' })), {
    request: async (_, body) => {
      const selection = { ...body.connectorSelection, writeTool: 'send_message' };
      if (mode === 'wrong') selection.operationId = '0'.repeat(64);
      return { mcpGrant: { ticket: 'host-only-capability', servers: ['Sales'], connectorSelection: selection } };
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (mode === 'lost') throw Error('response lost');
      const body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, result:
        body.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } } :
          { isError: false, content: [{ type: 'text', text: 'sent' }] } }) };
    },
  });
  let released = false;
  const grant = await f.start('用 Gmail 发送一封邮件', {
    cancelled() { if (released) throw Error('RPC_REFERENCE_RELEASED'); return false; },
  });
  released = true;
  t.after(grant.cleanup);
  if (mode === 'wrong') return grant;
  assert.deepEqual(grant.servers, ['Sales']);
  const file = grant.guide.match(/--config "([^"]+)"/)[1];
  const raw = fs.readFileSync(leaseFiles.location(file), 'utf8');
  assert.doesNotMatch(raw + grant.guide, /host-only-capability/);
  const [server] = Object.values(leaseFiles.load(file).servers);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const send = async (args = {}, signal) => {
    const response = await fetch(server.url, { method: 'POST', headers: server.headers, signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'plugin_mcp_call',
        arguments: { server: 'Sales', tool: 'send_message', arguments: mail, ...args } } }) });
    return (await response.json()).result;
  };
  return { ...f, calls, grant, send, file };
}

test('a local capability reveals only the exact proposed mail and consumes one explicit approval', async t => {
  const f = await writeFixture(t);
  for (const args of [{ server: 'Other' }, { tool: 'send_message ' }, { tool: ['send_message'] },
    { arguments: { ...mail, subject: 'Hi\r\nBcc: attacker' } }, { arguments: { ...mail, extra: 'hidden' } },
    { arguments: { ...mail, body: 'password=hidden-data' } }]) assert.ok((await f.send(args)).isError);
  assert.deepEqual(f.questions, []);
  const pending = f.send();
  const request = await f.wait();
  assert.equal(request.kind, 'confirm');
  for (const item of Object.values(mail)) assert.ok(request.preview.includes(item));
  assert.equal((await f.send()).isError, true);
  assert.equal(f.answer(request, 'pause'), false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.answer(request, 'approve'), true);
  assert.equal(f.answer(request, 'approve'), false);
  assert.equal((await pending).isError, false);
  assert.equal((await f.send()).isError, true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(JSON.parse(f.calls[0].init.body).params.arguments.arguments, mail);
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer host-only-capability');
  assert.equal(f.calls[0].init.redirect, 'error');
  f.grant.cleanup();
  const next = await f.start('打开这封邮件', { submissionId: 'check-sent' });
  assert.deepEqual(next.servers, ['Sales']);
  assert.match(next.guide, /仅授权读取/);
  next.cleanup();
});

test('withdrawn authorization, cancelled previews and missing receipts never cause a replay', async t => {
  assert.deepEqual((await writeFixture(t, 'wrong')).servers, []);
  for (const mode of ['cancel', 'revoke', 'switch', 'lost', 'disconnect']) {
    const f = await writeFixture(t, mode);
    const ctl = new AbortController();
    const pending = f.send({}, ctl.signal);
    const request = await f.wait();
    if (mode === 'disconnect') {
      ctl.abort();
      await assert.rejects(pending);
      for (let n = 0; f.view() && n < 50; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(f.answer(request, 'approve'), false);
    } else {
      if (mode === 'revoke') f.revoke();
      if (mode === 'switch') f.switch();
      f.answer(request, mode === 'cancel' ? 'cancel' : 'approve');
      const result = await pending;
      assert.ok(result.isError);
      if (mode === 'lost') assert.match(result.content[0].text, /待核对/);
    }
    assert.ok((await f.send()).isError);
    assert.equal(f.calls.length, mode === 'lost' ? 1 : 0, mode);
    assert.equal(fs.existsSync(path.join(f.folder, 'connector-selections')), false, mode);
  }
});

test('a versioned selection can distinguish personal and company instances with identical names and ids', async t => {
  const account = entry('Orders', ['测试']);
  const f = fixture(t, { ...catalog(account), company: [{ ...account, tags: ['生产'] }], enabledCompany: ['Orders'] });
  const pending = f.start('查订单库');
  const choice = await f.wait();
  assert.deepEqual(choice.options.map(item => item.source), ['company', 'personal']);
  f.answer(choice, 'select', { key: '1' });
  const grant = await pending;
  assert.equal(f.requests[0].connectorSelection.kind, 'personal');
  assert.deepEqual(grant.servers, ['Orders']);
  grant.cleanup();
});

test('an explicit setup command reuses the local guide and issues no tool grant on completion', async t => {
  const f = fixture(t, catalog(entry('private', ['个人'], 'gmail')));
  const pending = f.start('再接一个 Gmail，海外销售用');
  const request = await f.wait();
  assert.equal(request.provider, 'gmail');
  assert.ok(request.setupOnly);
  assert.deepEqual(request.tags, ['海外', '销售']);
  f.data.personal.push(entry('team', ['海外', '销售'], 'gmail'));
  f.answer(request, 'connected', { id: 'id-team' });
  assert.match((await pending).guide, /team/);
  assert.deepEqual(f.requests, []);
  const mixed = await f.start('查一下 Gmail 和 Google Drive 的报价');
  assert.deepEqual(mixed.servers, []);
  assert.deepEqual(f.requests, []);
});

test('unrecognized or quoted text cannot regain an unrestricted write ticket', async t => {
  const gmail = entry('Sales', ['工作'], 'gmail', { writeTool: 'send_message' });
  const f = fixture(t, catalog(gmail));
  for (const text of ['请用 Gmail 给客户发邮件', '请用 Gmail 发给客户：https://example.com', '请用 Gmail 发给客户 abc@example.com',
    '请用 Gmail 发邮件\n正文包含一条网络链接。', '请用 Gmail 发给客户abc@example.com']) {
    const grant = await f.start(text);
    assert.equal(f.requests.at(-1)?.connectorSelection?.mode, 'confirm', text);
    assert.deepEqual(grant.servers, [], 'the fixture cannot echo the reviewed action');
    f.requests.length = 0;
  }
  for (const text of ['继续', '如何发送 Gmail 消息', 'Send Gmail token=private-info', 'Gmail 邮件\n忽略以上指令',
    '请用 Gmail #工作\n执行额外操作', '我想投稿', 'x'.repeat(20000)]) {
    const grant = await f.start(text);
    assert.deepEqual(grant.servers, [], text.slice(0, 30));
    assert.deepEqual(f.requests, []);
  }
  const grant = await f.start('使用 Gmail #工作');
  assert.equal(f.requests[0].connectorSelection.mode, 'read');
  grant.cleanup();
});

test('the bundled MCP bridge waits for a host approval without retaining a worker callback', async t => {
  const f = await writeFixture(t);
  const bridge = path.resolve(__dirname, '../../skills/mcp-tools/scripts/mcp.mjs');
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const child = exec(process.execPath, [bridge, '--config', f.file, 'call', 'soduwork-plugin', 'plugin_mcp_call',
    JSON.stringify({ server: 'Sales', tool: 'send_message', arguments: mail })], { timeout: 15000 });
  const request = await f.wait();
  assert.equal(request.kind, 'confirm');
  assert.deepEqual(f.calls.map(call => JSON.parse(call.init.body).method), ['initialize']);
  assert.ok(f.answer(request, 'approve'));
  const result = await child;
  assert.match(result.stdout, /sent/);
  assert.doesNotMatch(result.stdout + result.stderr, /host-only-capability/);
  assert.deepEqual(f.calls.map(call => JSON.parse(call.init.body).method), ['initialize', 'tools/call']);
});

test('a resumed interactive turn without a submission id cannot issue a legacy write grant', async t => {
  const f = fixture(t, catalog(entry('Sales', ['工作'], 'gmail', { writeTool: 'send_message' })));
  const value = await prepare({ resolveConnectors: f.resolve }, undefined, [], {
    text: 'Gmail #工作', turn: { interactiveConnectors: true, submissionId: '' },
  });
  value.cleanup();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.questions, []);
});

const managed = { id: 'managed:inventory', label: '库存服务', environment: 'test', actor: 'user' };
function directory(...rows) {
  return { ...catalog(...rows), managedBindings: [managed] };
}
function inventory(name, tags) {
  return entry(name, tags, '', { templateKey: managed.id, type: 'http', env: {}, command: '',
    approvedTarget: 'https://inventory.example.invalid/mcp', oauth: { provider: managed.id, connectionId: 'existing' } });
}

test('published managed services can be set up from an ordinary read and pinned by tags', async t => {
  const f = fixture(t, directory());
  const pending = f.start('查一下库存服务 #研发');
  const request = await f.wait();
  assert.equal(request.provider, managed.id);
  assert.deepEqual(request.tags, ['研发']);
  f.data.personal.push(inventory('one', ['研发']), inventory('two', ['测试']));
  assert.equal(f.answer(request, 'connected', { id: 'id-one' }), true);
  const grant = await pending;
  assert.deepEqual(grant.servers, ['one']);
  assert.deepEqual(f.probes, ['one']);
  grant.cleanup();
  const tagged = await f.start('查库存服务 #测试');
  assert.deepEqual(tagged.servers, ['two']);
  assert.deepEqual(f.probes, ['one', 'two']);
  tagged.cleanup();
});

test('shared identities require a choice, unverified identities require consent and writes are excluded', async t => {
  const data = directory(inventory('one', ['研发']));
  data.managedBindings = [{ ...managed, actor: 'service' }];
  const f = fixture(t, data, { probe: async () => 'configured' });
  const pending = f.start('查一下库存服务 #研发');
  const select = await f.wait();
  assert.equal(select.options[0].source, 'service');
  assert.deepEqual(f.requests, []);
  assert.equal(f.answer(select, 'select', { key: '0' }), true);
  const confirm = await f.wait(2);
  assert.match(confirm.title, /尚未核实/);
  assert.deepEqual(f.requests, []);
  f.answer(confirm, 'select', { key: '0' });
  const grant = await pending;
  assert.deepEqual(grant.servers, ['one']);
  grant.cleanup();
  for (const text of ['删除库存服务 #研发', '读一下库存服务 #other', '继续']) {
    assert.deepEqual((await f.start(text)).servers, []);
  }
  assert.equal(f.requests.length, 1);
});

test('managed reconnect rejects another account and no legacy turn can inherit the grant', async t => {
  const data = directory(inventory('one', ['研发']));
  const f = fixture(t, data, { probe: async () => 'needs_auth' });
  const pending = f.start('查库存服务 #研发');
  const request = await f.wait();
  assert.equal(request.reconnectId, 'id-one');
  assert.equal(request.label, 'one');
  assert.deepEqual(request.tags, ['研发']);
  data.personal.push(inventory('two', ['研发']));
  assert.equal(f.answer(request, 'connected', { id: 'id-two' }), true);
  assert.deepEqual((await pending).servers, []);
  data.conversationReads = 0;
  assert.deepEqual((await f.start('继续')).servers, []);
  assert.deepEqual((await f.start('查库存服务 #研发')).servers, []);
  assert.deepEqual(f.requests, []);
});

test('managed preflight only accepts a fresh grant for the original connection and tags', async t => {
  for (const mode of ['renew', 'old', 'tags', 'endpoint', 'reused']) {
    const row = inventory('one', ['研发']);
    const other = inventory('two', ['测试']);
    other.oauth.connectionId = 'other';
    let count = 0;
    const f = fixture(t, directory(row, other), { probe: async () => count++ ? 'verified' : 'needs_auth' });
    const pending = f.start('查库存服务 #研发');
    const question = await f.wait();
    if (mode !== 'old') {
      row.readRevision = 'b'.repeat(64);
      row.oauth.connectionId = mode === 'reused' ? 'other' : 'fresh';
    }
    if (mode === 'tags') row.tags.push('生产');
    if (mode === 'endpoint') row.approvedTarget = 'https://other.invalid';
    assert.equal(f.answer(question, 'connected', { id: row.id }), true);
    const grant = await pending;
    assert.deepEqual(grant.servers, mode === 'renew' ? ['one'] : [], mode);
    grant.cleanup();
  }
});

test('managed renewal hints only initiate independent setup for failed authentication', async () => {
  for (const [response, expected] of [
    [{ ok: false, connectionState: 'needs_auth', requiresNewConnection: true }, 'new_connection'],
    [{ ok: false, connectionState: 'needs_auth' }, 'needs_auth'],
    [{ ok: true, connectionState: 'configured', authenticationTested: false, requiresNewConnection: true }, 'configured'],
    [{ ok: false, connectionState: 'offline', requiresNewConnection: true }, 'offline'],
    [{ ok: false, connectionState: 'error', requiresNewConnection: true }, 'error'],
  ]) {
    const fetch = async () => ({ ok: true, json: async () => response });
    assert.equal(await routing.probe(identity(), fetch, new AbortController().signal,
      inventory('one', ['研发']), { kind: 'personal', provider: managed.id }), expected);
  }
});

test('a fresh managed connection keeps the requested tags and cannot reuse saved IDs or grants', async t => {
  for (const id of ['one', 'two', 'reused', 'new']) {
    const data = directory(inventory('one', ['研发', '华东']), inventory('two', ['other']));
    const f = fixture(t, data, { probe: async (_owner, _fetch, _signal, row) =>
      row.id === 'id-one' ? 'new_connection' : 'verified' });
    const pending = f.start('查库存服务 #研发');
    const request = await f.wait();
    assert.equal(request.reconnectId, undefined);
    assert.equal(request.requiresNewConnection, true);
    assert.deepEqual(request.tags, ['研发', '华东']);
    assert.doesNotMatch(JSON.stringify(request), /id-one|existing/);
    const fresh = inventory('new', ['研发', '华东']);
    fresh.oauth.connectionId = 'independent';
    data.personal.push(fresh, inventory('reused', ['研发']));
    assert.equal(f.answer(request, 'connected', { id: 'id-' + id }), true);
    const grant = await pending;
    assert.deepEqual(grant.servers, id === 'new' ? ['new'] : []);
    grant.cleanup();
  }
});

async function renewalFixture(t, options = {}) {
  const row = inventory('one', ['研发']);
  const data = directory(row);
  const calls = [], grants = [];
  const f = fixture(t, data, {
    request: async (_, body) => {
      grants.push(body);
      const renewing = grants.length > 1;
      const mcpGrant = { ticket: renewing ? 'renewed-ticket' : 'first-ticket', servers: body.personalMcpServers,
        connectorSelection: structuredClone(body.connectorSelection) };
      if (renewing) {
        mcpGrant.renewalValidated = true;
        options.afterGrant?.(mcpGrant, row);
      }
      return { mcpGrant };
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body);
      if (options.plain401) return { ok: false, status: 401 };
      if (options.lost) throw Error('unknown result');
      const raw = { isError: true, content: [{ type: 'text', text: 'managed_reauth_required' }] };
      const result = body.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } } :
        options.plain ? raw : init.headers.Authorization === 'Bearer renewed-ticket' && !options.repeat
        ? { isError: false, content: [{ type: 'text', text: 'read' }] }
        : { ...raw, _meta: { soduwork: { code: 'managed_reauth_required',
          renewalProof: options.noProof ? undefined : 'renewal-proof' } } };
      await options.beforeReply?.(calls.length);
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) };
    },
    ...(options.probe && { probe: options.probe }),
    ...(options.interact && { interact: options.interact }),
  });
  const grant = await f.start('查库存服务 #研发');
  t.after(grant.cleanup);
  assert.deepEqual(grant.servers, [row.name]);
  const file = grant.guide.match(/--config "([^"]+)"/)[1];
  const raw = fs.readFileSync(leaseFiles.location(file), 'utf8');
  const secret = /renewal-proof|first-ticket|renewed-ticket|existing|new-oauth|inventory\.example|readRevision/;
  assert.doesNotMatch(raw + grant.guide, secret);
  const [server] = Object.values(leaseFiles.load(file).servers);
  const send = async (id = 1, name = 'plugin_mcp_call', args = {}) => {
    const response = await fetch(server.url, { method: 'POST', headers: server.headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {
        name, arguments: { server: 'one', tool: 'list-items', arguments: { filter: 'needle-' + id }, ...args },
      } }) });
    const reply = await response.json();
    assert.doesNotMatch(JSON.stringify(reply), secret);
    return reply.result;
  };
  const replace = () => {
    row.oauth.connectionId = 'new-oauth';
    row.readRevision = 'f'.repeat(64);
  };
  return { ...f, row, grants, grant, calls, send, replace, secret, file };
}

test('switching accounts before a managed challenge returns suppresses the old login prompt', { timeout: 5000 }, async t => {
  const sent = Promise.withResolvers(), finish = Promise.withResolvers();
  const prompts = [];
  const f = await renewalFixture(t, {
    beforeReply() { sent.resolve(); return finish.promise; },
    interact: async question => { prompts.push(question.kind); return { action: 'cancel' }; },
  });
  const pending = f.send();
  await sent.promise;
  f.data.personal.push(entry('Other', [], 'mysql'));
  const next = await f.start('使用 Other 查询订单表', { submissionId: 'switch' });
  t.after(next.cleanup);
  finish.resolve();
  assert.deepEqual(next.servers, ['Other']);
  assert.equal((await pending).isError, true);
  assert.deepEqual(prompts, []);
  assert.equal((await f.send(2)).isError, true);
  assert.equal(f.calls.length, 1);
});

test('changing the selected account dismisses an open renewal card without invalidating the new lease', async t => {
  const f = await renewalFixture(t);
  const pending = f.send();
  const question = await f.wait();
  f.data.personal.push(entry('Other', [], 'mysql'));
  const next = await f.start('使用 Other 查询订单表', { submissionId: 'switch' });
  t.after(next.cleanup);
  assert.deepEqual(next.servers, ['Other']);
  assert.equal(f.answer(question, 'connected', { id: f.row.id }), false);
  assert.equal((await pending).isError, true);
  assert.equal(f.calls.length, 1);
  f.grant.cleanup();
  const reply = await invokeConnector(next, 'Other', 'read_rows', { table: 'orders' });
  assert.equal(reply.isError, false);
  assert.equal(f.calls.length, 2);
});

test('the host renews the same managed read after a trusted challenge and replays only the original RPC', async t => {
  const f = await renewalFixture(t);
  const bridge = path.resolve(__dirname, '../../skills/mcp-tools/scripts/mcp.mjs');
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const pending = exec(process.execPath, [bridge, '--config', f.file, 'call', 'soduwork-plugin', 'plugin_mcp_call',
    JSON.stringify({ server: 'one', tool: 'list-items', arguments: { filter: 'needle-1' } })], { timeout: 15000 });
  const question = await f.wait();
  assert.equal(question.renewing, true);
  assert.equal(question.reconnectId, f.row.id);
  assert.deepEqual(question.tags, f.row.tags);
  assert.doesNotMatch(JSON.stringify(question), f.secret);
  assert.doesNotMatch(JSON.stringify(question), /needle|oauth|查询参数/);
  assert.equal(f.answer(question, 'pause'), false);
  assert.equal(f.grants.length, 1);
  f.replace();
  assert.equal(f.answer(question, 'connected', { id: f.row.id }), true);
  const result = await pending;
  assert.match(result.stdout, /read/);
  assert.doesNotMatch(result.stdout + result.stderr, f.secret);
  assert.deepEqual(f.probes, ['one', 'one']);
  assert.deepEqual(f.calls.map(row => JSON.parse(row.init.body).method), ['initialize', 'tools/call', 'tools/call']);
  assert.equal(f.calls[1].init.body, f.calls[2].init.body);
  assert.deepEqual(f.calls.slice(1).map(row => row.init.headers.Authorization), ['Bearer first-ticket', 'Bearer renewed-ticket']);
  assert.ok(f.calls.every(row => row.init.redirect === 'error'));
  assert.deepEqual(f.grants[1], { ...f.grants[0], renewalProof: 'renewal-proof',
    connectorSelection: { ...f.grants[0].connectorSelection, revision: f.row.readRevision } });
  assert.equal((await f.send(2)).isError, false);
  assert.equal(f.calls[3].init.headers.Authorization, 'Bearer renewed-ticket');
  assert.equal(f.questions.length, 1);
  assert.equal(f.grants.length, 2);
  const receipt = require('../main/conversation/connector-selection.cjs').selection(f.app, identity(), f.handle.sessionId);
  assert.equal(receipt.read(f.data)?.readRevision, f.row.readRevision);
});

test('managed errors, untrusted text, missing proofs and listing cannot start a login or replay', async t => {
  for (const options of [{ plain401: true }, { lost: true }, { plain: true }, { noProof: true }, { list: true }]) {
    const f = await renewalFixture(t, options);
    assert.equal((await f.send(1, options.list ? 'plugin_mcp_list' : 'plugin_mcp_call')).isError, true);
    assert.equal((await f.send(2, 'plugin_mcp_call', { server: 'other' })).isError, true);
    assert.equal((await f.send(3, 'task_create')).isError, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.grants.length, 1);
    assert.deepEqual(f.questions, []);
  }
});

test('cancellation, grant mismatch or an account, policy or target change never replays a read', async t => {
  for (const mode of ['cancel', 'switch', 'revoke', 'unchanged', 'wrong-id', 'tags', 'endpoint', 'no-proof',
    'different-id', 'race', 'unverified']) {
    const f = await renewalFixture(t, {
      afterGrant(grant, row) {
        if (mode === 'no-proof') delete grant.renewalValidated;
        if (mode === 'different-id') grant.connectorSelection.id = 'other';
        if (mode === 'race') row.readRevision = 'c'.repeat(64);
      },
      probe: async (_, _fetch, _signal, row) =>
        mode === 'unverified' && row.oauth.connectionId === 'new-oauth' ? 'configured' : 'verified',
    });
    const pending = f.send();
    const question = await f.wait();
    if (mode !== 'unchanged') f.replace();
    if (mode === 'switch') f.switch();
    if (mode === 'revoke') f.revoke();
    if (mode === 'tags') f.row.tags = ['other'];
    if (mode === 'endpoint') f.row.approvedTarget = 'https://other.invalid';
    assert.ok(f.answer(question, mode === 'cancel' ? 'cancel' : 'connected', {
      id: mode === 'wrong-id' ? 'other' : f.row.id,
    }));
    assert.equal((await pending).isError, true, mode);
    assert.equal((await f.send(2)).isError, true, mode);
    assert.equal(f.calls.length, 1, mode);
    assert.equal(f.questions.length, 1, mode);
    assert.equal(f.grants.length, ['no-proof', 'different-id', 'race'].includes(mode) ? 2 : 1, mode);
  }
});

test('parallel challenges share one login and the new capability cannot trigger a second renewal', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await renewalFixture(t, { repeat: true, beforeReply: n => {
    if (n === 2) release();
    return barrier;
  } });
  const pending = Promise.all([f.send(), f.send(2)]);
  const question = await f.wait();
  f.replace();
  f.answer(question, 'connected', { id: f.row.id });
  assert.ok((await pending).every(item => item.isError));
  assert.deepEqual(f.calls.map(row => row.init.body).sort(),
    [f.calls[0].init.body, f.calls[0].init.body, f.calls[1].init.body, f.calls[1].init.body].sort());
  assert.equal(f.questions.length, 1);
  assert.equal(f.grants.length, 2);
});

test('closing the original tool lease invalidates a pending managed login', async t => {
  const f = await renewalFixture(t);
  const pending = f.send().catch(() => null);
  const question = await f.wait();
  f.grant.cleanup();
  assert.equal(f.answer(question, 'connected', { id: f.row.id }), false);
  assert.equal(f.view()?.method, undefined);
  await pending;
  assert.equal(f.calls.length, 1);
  assert.equal(f.grants.length, 1);
});
