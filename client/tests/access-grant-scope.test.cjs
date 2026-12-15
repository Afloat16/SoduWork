'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), os = require('node:os');
const policies = require('../main/access-control/policy');
const { create } = require('../main/access-control/broker');

test('session shell grants ignore display metadata but preserve command, cwd, env, tool and unknown inputs', async t => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({ policy });
  t.after(() => broker.close());
  const operation = { action: 'command.execute', tool: 'bash', cwd: policy.workspaceRoot,
    arguments: { command: 'npm test', description: 'Run tests', timeout: 10 }, verdict: 'ask' };
  const first = broker.authorize(operation), request = broker.pending()[0];
  broker.answer({ ...request, decision: 'session' }); assert.equal(await first, true);
  assert.equal(await broker.authorize({ ...operation, arguments: { command: 'npm test', description: 'Recheck', timeout: 20 } }), true);
  for (const change of [
    { arguments: { command: 'npm install' } }, { cwd: policy.workspaceRoot + '-other' },
    { arguments: { command: 'npm test', env: { MODE: 'write' } } },
    { arguments: { command: 'npm test', unknownOption: true } }, { tool: 'custom_bash' },
  ]) {
    const waiting = broker.authorize({ ...operation, ...change });
    assert.equal(broker.pending().length, 1, JSON.stringify(change));
    broker.cancel(); assert.equal(await waiting, false);
  }
});

test('session grants release matching queued operations; once releases only one and mandatory once cannot be bypassed', async t => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({ policy });
  t.after(() => broker.close());
  const op = { action: 'command.execute', tool: 'bash', arguments: { command: 'npm test' }, verdict: 'ask' };
  const first = broker.authorize(op), second = broker.authorize(op);
  broker.answer({ ...broker.pending()[0], decision: 'once' });
  assert.equal(await first, true); assert.equal(broker.pending().length, 1);
  broker.answer({ ...broker.pending()[0], decision: 'deny' }); assert.equal(await second, false);
  broker.beginTurn();
  const a = broker.authorize(op), b = broker.authorize(op);
  broker.answer({ ...broker.pending()[0], decision: 'session' });
  assert.deepEqual(await Promise.all([a, b]), [true, true]); assert.equal(broker.pending().length, 0);
  const forced = broker.authorize({ ...op, allowSession: false }), request = broker.pending()[0];
  assert.deepEqual(request.choices, ['once', 'deny']);
  assert.equal(broker.answer({ ...request, decision: 'session' }).ok, false);
  broker.answer({ ...request, decision: 'once' }); assert.equal(await forced, true);
});

test('MCP fields named description or timeout remain part of the grant', async t => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({ policy });
  t.after(() => broker.close());
  const op = { action: 'tool.execute', tool: 'mcp.create_record', arguments: { description: 'Original', timeout: 1 }, verdict: 'ask' };
  const first = broker.authorize(op); broker.answer({ ...broker.pending()[0], decision: 'session' }); await first;
  const other = broker.authorize({ ...op, arguments: { description: 'Changed', timeout: 2 } });
  assert.equal(broker.pending().length, 1); broker.cancel(); assert.equal(await other, false);
});

test('a session reply never admits an expired queued request before its timer fires', async t => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({ policy, timeoutMs: 10000 });
  t.after(() => broker.close());
  const op = { action: 'command.execute', tool: 'bash', arguments: { command: 'npm test' }, verdict: 'ask' };
  const now = Date.now;
  try {
    const first = broker.authorize(op);
    Date.now = () => now() + 5000;
    const second = broker.authorize(op), later = broker.pending()[1];
    Date.now = () => now() + 12000;
    assert.equal(broker.answer({ ...later, decision: 'session' }).ok, true);
    assert.equal(await first, false); assert.equal(await second, true);
  } finally { Date.now = now; }
});

test('durable Pi grants survive reopening only for the same account, chat, workspace identity and policy', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-grants-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, workspace = path.join(root, 'work');
  fs.mkdirSync(workspace);
  const policy = policies.create('standard', workspace);
  const store = require('../main/access-control/conversation-grants.cjs');
  const identity = uid => {
    const now = Math.floor(Date.now()/1000);
    const claims = { typ: 'device', uid, cid: 'device', exp: now + 600, iat: now };
    return { hub: 'https://test.invalid', clientId: 'device',
      session: Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + '0'.repeat(64) };
  };
  const open = (uid = 'a', id = 'c1', effective = policy) =>
    create({ policy: effective, grantStore: store.create(app, identity(uid), id, workspace) });
  const op = { action: 'command.execute', tool: 'bash', arguments: { command: 'test-command private-value' }, verdict: 'ask' };
  const first = open(), requested = first.authorize(op);
  assert.equal(first.answer({ ...first.pending()[0], decision: 'session' }).ok, true);
  assert.equal(await requested, true); first.close();
  const restored = open();
  const automatic = restored.authorize(op);
  assert.equal(restored.pending().length, 0); assert.equal(await automatic, true); restored.close();
  const reask = async broker => {
    const ask = broker.authorize(op);
    assert.equal(broker.pending().length, 1);
    broker.close();
    assert.equal(await ask, false);
  };
  await reask(open('other')); await reask(open('a', 'other')); await reask(open('a', 'c1', { ...policy, revision: 3 }));
  fs.renameSync(workspace, workspace + '-old'); fs.mkdirSync(workspace);
  await reask(open());
  assert.equal(fs.readFileSync(path.join(root, 'conversation-access', 'grants.sqlite')).includes('private-value'), false);
});

test('a verified local command survives token expiry, while account changes revoke grants and pending answers', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-local-grant-')));
  const app = { getPath: () => root }, auth = require('../main/device-auth-request');
  const login = new AbortController();
  let admissions = 0;
  auth.setRequestAdmission(() => { admissions++; return {signal: login.signal}; });
  t.after(() => { auth.setRequestAdmission(null); fs.rmSync(root, {recursive:true, force:true}); });
  const initialTime = Date.now(), now = Math.floor(initialTime / 1000);
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const token = (uid, exp) => Buffer.from(JSON.stringify({ typ:'device', cid:identity.clientId,
    uid, iat:now - 100, exp })).toString('base64url') + '.' + 'a'.repeat(64);
  identity.session = token('one', now + 2);
  const store = require('../main/access-control/conversation-grants.cjs').create(app, identity, 'chat', root);
  const policy = policies.create('standard', root), broker = create({ policy, grantStore: store });
  t.after(() => broker.close());
  const op = cmd => policies.operation(policy, 'bash', {command: cmd}, root);
  const check = op('which python3; python3 --version'), fonts = op('ls /System/Library/Fonts/ | head -5');
  const first = broker.authorize(check);
  assert.equal(broker.answer({...broker.pending()[0], decision:'session'}).ok, true);
  assert.equal(await first, true);
  t.mock.method(Date, 'now', () => initialTime + 5000);
  assert.equal(await broker.authorize(check), true);
  const second = broker.authorize(fonts);
  assert.equal(broker.pending().length, 1);
  assert.equal(broker.answer({...broker.pending()[0], decision:'session'}).ok, true);
  assert.equal(await second, true);
  broker.close();
  identity.session = token('one', now + 120);
  const reopened = create({ policy, grantStore: require('../main/access-control/conversation-grants.cjs').create(app, identity, 'chat', root) });
  t.after(() => reopened.close());
  assert.equal(await reopened.authorize(fonts), true);
  assert.equal(await reopened.authorize(check), true);
  assert.equal(admissions, 2, 'only opening/reopening captures the login lifetime');
  const third = reopened.authorize(op('which another-program'));
  const request = reopened.pending()[0];
  login.abort();
  assert.equal(reopened.answer({...request, decision:'session'}).ok, false);
  assert.equal(await third, false);
  assert.equal(await reopened.authorize(check), false);
  assert.equal(admissions, 2);
});
test('when a persistent grant scope cannot be established an operation offers only once or deny', async () => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({policy, grantStore: null});
  const waiting = broker.authorize({ action:'command.execute', tool:'bash', arguments:{command:'echo sample'}, verdict:'ask' });
  const request = broker.pending()[0];
  assert.equal(request.allowSession, false);
  assert.deepEqual(request.choices, ['once','deny']);
  assert.equal(broker.answer({...request, decision:'session'}).ok, false);
  assert.equal(broker.answer({...request, decision:'once'}).ok, true);
  assert.equal(await waiting, true); broker.close();
});

test('a locked SQLite grant is retryable, while replacing the original directory invalidates the pending approval', async t => {
  const fs = require('node:fs'), path = require('node:path'), { DatabaseSync } = require('node:sqlite');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-grant-lock-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'work');
  fs.mkdirSync(workspace);
  const store = require('../main/access-control/conversation-grants.cjs').create({ getPath: () => root },
    require('./helpers/platform-session-fixture.cjs').identity(), 'test-chat', workspace);
  const policy = policies.create('standard', workspace), broker = create({ policy, grantStore: store });
  t.after(() => broker.close());
  const approve = () => broker.answer({ ...broker.pending()[0], decision: 'session' });
  const operation = name => policies.operation(policy, 'bash', { command: 'which ' + name }, workspace);
  const first = broker.authorize(operation('first'));
  assert.equal(approve().ok, true);
  assert.equal(await first, true);
  const pending = broker.authorize(operation('second'));
  const connection = new DatabaseSync(path.join(root, 'conversation-access', 'grants.sqlite'));
  try {
    connection.exec('BEGIN IMMEDIATE');
    assert.equal(approve().code, 'GRANT_STORE_BUSY');
    assert.equal(broker.pending().length, 1);
    assert.equal(store.list().length, 1);
  } finally { connection.close(); }
  assert.equal(approve().ok, true);
  assert.equal(await pending, true);
  const changed = broker.authorize(operation('third'));
  fs.renameSync(workspace, workspace + '-old');
  fs.mkdirSync(workspace);
  assert.equal(approve().code, 'GRANT_WORKSPACE_CHANGED');
  assert.equal(await changed, false);
});

test('failure to persist a session grant leaves the operation pending for a one-time decision', async () => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({ policy,
    grantStore: { load: () => [], remember() { throw Error('full disk'); } } });
  const waiting = broker.authorize({ action: 'tool.execute', tool: 'external', arguments: {}, verdict: 'ask' });
  const request = broker.pending()[0];
  assert.equal(broker.answer({ ...request, decision: 'session' }).ok, false);
  assert.equal(broker.pending().length, 1);
  assert.equal(broker.answer({ ...request, decision: 'once' }).ok, true);
  assert.equal(await waiting, true); broker.close();
});

test('a user can list and revoke one saved grant across broker restarts without exposing its arguments', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-revoke-grant-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const app = {getPath: () => root}, policy = policies.create('standard', root);
  const store = require('../main/access-control/conversation-grants.cjs').create(app,
    require('./helpers/platform-session-fixture.cjs').identity(), 'chat', root);
  const open = () => create({policy, grantStore: store}), initial = open();
  const ops = ['one-secret', 'two-secret'].map(command => ({
    action: 'command.execute', tool: 'bash', arguments: {command}, verdict: 'ask',
  }));
  for (const op of ops) {
    const waiting = initial.authorize(op);
    initial.answer({...initial.pending()[0], decision: 'session'});
    assert.equal(await waiting, true);
  }
  initial.close();
  const restored = open(), rows = restored.manageGrants(1).grants;
  assert.equal(rows.length, 2);
  assert.equal(JSON.stringify(rows).includes('secret'), false);
  assert.throws(() => restored.manageGrants(2, rows[0].key));
  assert.equal(restored.manageGrants(1, rows[0].key).grants.length, 1);
  assert.equal(open().manageGrants(1).grants.length, 1);
  const waiting = ops.map(op => restored.authorize(op));
  assert.equal(restored.pending().length, 1);
  restored.answer({...restored.pending()[0], decision: 'deny'});
  assert.deepEqual((await Promise.all(waiting)).sort(), [false, true]);
  restored.close();
});

test('safe labels identify file targets and only preserve allowlisted executable and command names', () => {
  const { describe } = require('../main/access-control/grant-view.cjs');
  assert.equal(describe('a', {action: 'file.read', target: '/private/users/engineering/design.md'}, 1).label, 'engineering/design.md');
  assert.equal(describe('b', {kind: 'edit', arguments: {changes: [{path: 'C:\\repo\\docs\\manual.md'}]}}, 2).label, 'docs/manual.md');
  const result = describe('c', {kind: 'execute', arguments: {command: 'git', args: ['commit', '-m', 'secret-value']}}, 1);
  assert.equal(result.action, 'command.execute'); assert.equal(result.label, 'git commit');
  assert.equal(JSON.stringify(result).includes('secret-value'), false);
});
test('denying one prompt leaves a parallel identical prompt available for an independent decision', async () => {
  const policy = policies.create('standard', os.tmpdir()), broker = create({policy});
  const op = {action: 'tool.execute', tool: 'external', arguments: {}, verdict: 'ask'};
  const first = broker.authorize(op), second = broker.authorize(op);
  const [a,b] = broker.pending();
  broker.answer({...a, decision: 'deny'});
  assert.equal(await first, false);
  assert.deepEqual(broker.pending().map(item => item.requestId), [b.requestId]);
  broker.answer({...b, decision: 'once'});
  assert.equal(await second, true); broker.close();
});

test('a native tool denial cannot become an approval or a full-access override', async () => {
  for (const mode of ['standard', 'full', 'readonly']) {
    const native = {block:true,terminate:true,reason:'Native tool restriction'};
    const session = {agent:{beforeToolCall: async () => native}};
    const access = require('../main/access-control/pi').install(session, policies.create(mode, os.tmpdir()), os.tmpdir());
    const result = await session.agent.beforeToolCall({toolCall:{id:'source',name:'write'},args:{path:'report.txt',content:'data'}});
    assert.equal(result, native);
    assert.deepEqual(access.broker.pending(), []);
    access.broker.close();
  }
});
