'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function fixture(t, history, session, confirmForkAccess) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fork-preview-'));
  const previous = process.env.SODUWORK_LOCAL_FORK;
  process.env.SODUWORK_LOCAL_FORK = '1';
  const actor = { owner: 'alice', identity: { hub: 'https://test.invalid', clientId: 'fixture' },
    readScope: 'alice', authenticated: true, epoch: 'one' };
  const access = require('../main/conversation/history-access');
  t.mock.method(access, 'actor', () => ({ ...actor }));
  t.mock.method(require('../main/work-preview'), 'isAppComposer', () => false);
  t.mock.method(access, 'assertCurrent', (_app, captured) => access.assertSameActor(captured, actor));
  t.mock.method(require('../main/platform-connections/runtime.cjs'), 'connectionScope', () => actor.owner);
  t.mock.method(require('../main/access-control/preferences'), 'isTrusted', event => event?.trusted === true);
  const source = { parent: 'A', revision: 'one', turns: [['question', 'answer']], through: 1, directory: null };
  t.mock.method(require('../main/conversation/local-fork-source.cjs'), 'read', async ({ inherited }) => {
    assert.ok(Array.isArray(inherited));
    return { ...structuredClone(source), turns: inherited.concat(source.turns) };
  });
  let handler;
  const service = require('../main/conversation/local-fork.cjs').install({
    confirmForkAccess,
    history, session, newCwd: () => fs.mkdtempSync(path.join(root, 'scratch-')), workRoot: () => root, app: { getPath: () => root }, ipcMain: { handle(_name, fn) { handler = fn; } },
  });
  t.after(() => {
    if (previous === undefined) delete process.env.SODUWORK_LOCAL_FORK;
    else process.env.SODUWORK_LOCAL_FORK = previous;
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const frame = {}, event = { senderFrame: frame, sender: { mainFrame: frame }, trusted: true };
  const call = (op, input, from = event) => handler(from, op, input);
  return { actor, event, source, call, root, service };
}

function nativeFixture(t, confirmForkAccess) {
  const rows = [], archives = new Map(), session = {
    async reserveArchive(app, cwd, title) { return { id: 'child-' + rows.length, cwd, title }; },
    async commitArchive(app, plan, turns) { archives.set(plan.id, turns); },
    async abandonArchive(app, plan) { archives.delete(plan.id); },
  };
  const history = { register: async items => rows.push(...items),
    store: { get: async id => rows.find(row => row.id === id) } };
  const f = fixture(t, history, session, confirmForkAccess);
  const now = Math.floor(Date.now() / 1000);
  const claims = { typ: 'device', uid: 'alice', cid: 'fixture', iat: now, exp: now + 3600 };
  f.actor.identity.session = Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + '0'.repeat(64);
  return { ...f, rows, archives, session, history };
}

test('creation registers a normal chat immediately and never stages a first send', async t => {
  const { call, actor, event, source, service, rows, archives } = nativeFixture(t);
  source.sourceTitle = 'A';
  const first = await call('create', { id: 'A' });
  assert.ok(first.ok, first.reason);
  const row = first.value;
  assert.equal(row.title, 'A (2)');
  assert.equal(row.count, 0);
  assert.deepEqual(rows, [row]);
  assert.deepEqual(archives.get(row.id), source.turns);
  assert.deepEqual((await call('list')).value, []);
  const open = service.prepare(actor, event, { chatId: row.id, adapterId: 'codex' }, '', true);
  assert.equal(open.turns, undefined);
  assert.throws(() => service.prepare(actor, event, { chatId: row.id, cloud: true }, '', true));
  source.sourceTitle = row.title;
  source.turns = [];
  const next = await call('create', { id: row.id });
  assert.equal(next.value.title, 'A (3)');
  assert.notEqual(next.value.id, row.id);
  assert.deepEqual(archives.get(next.value.id), archives.get(row.id));
  assert.deepEqual((await call('list')).value, []);
});

test('disabling new forks preserves authorized text only and still checks the owner', async t => {
  const { actor, source, call } = nativeFixture(t);
  actor.owner = require('../main/platform-connections/runtime.cjs').scope(actor.identity);
  const created = await call('create', { id: 'A' });
  assert.ok(created.ok);
  const id = created.value.id;
  const access = require('../main/conversation/history-access');
  t.mock.method(access, 'usesDeviceChatContext', () => true);
  t.mock.method(access, 'assertReadable', () => {});
  process.env.SODUWORK_LOCAL_FORK = '0';
  const history = await call('child', { id });
  assert.ok(history.ok, history.reason);
  assert.deepEqual(Object.keys(history.value).sort(), ['child', 'id', 'turns']);
  assert.deepEqual(history.value.turns, source.turns);
  assert.equal((await call('create', { id })).ok, false);
  assert.equal((await call('materials', { id: history.value.id, to: 1 })).ok, false);
  actor.owner = 'bob';
  assert.equal((await call('child', { id })).ok, false);
});

test('only the verified source supplies fork settings and changes during allocation abort publication', async t => {
  const { call, source, session, rows } = nativeFixture(t);
  source.preferences = { name: 'model-b', providerId: 'second', mode: 'readonly' };
  const committed = [];
  session.commitArchive = async (_app, _plan, _turns, prefs) => committed.push(prefs);
  const spoof = { id: 'A', preferences: { name: 'other', mode: 'full' }, accessMode: 'full' };
  const created = await call('create', spoof);
  assert.ok(created.ok, created.reason);
  assert.deepEqual(committed, [source.preferences]);
  assert.equal(created.value.preferences, undefined);
  const reserve = session.reserveArchive;
  session.reserveArchive = async (...args) => {
    source.preferences.mode = 'standard';
    return reserve(...args);
  };
  assert.equal((await call('create', spoof)).ok, false);
  assert.equal(rows.length, 1);
  assert.equal(committed.length, 1);
});

test('a full-access fork always needs fresh consent bound to this archive and a stable source', async t => {
  let prompts = 0, allow = false, change = false;
  const { call, source, session, rows, event } = nativeFixture(t, async sender => {
    assert.equal(sender, event);
    prompts++;
    if (change) source.revision = 'changed';
    return allow;
  });
  const commits = [];
  session.commitArchive = async (_app, plan, _turns, prefs) => {
    assert.equal(prefs.confirmedFullAccessFor, plan.id);
    commits.push(prefs.adapterId);
  };
  source.preferences = { adapterId: 'freehand', mode: 'full' };
  const spoof = { id: 'A', confirmedFullAccessFor: 'child-0' };
  assert.equal((await call('create', spoof)).cancelled, true);
  allow = true;
  change = true;
  assert.equal((await call('create', spoof)).ok, false);
  assert.equal(rows.length, 0);
  assert.deepEqual(commits, []);
  change = false;
  assert.equal((await call('create', spoof)).ok, true);
  source.preferences.adapterId = 'pi';
  assert.equal((await call('create', spoof)).ok, true);
  assert.deepEqual(commits, ['freehand', 'pi']);
  assert.equal(prompts, 4);
});

test('creation fails closed on source change or write failure and permits a clean retry', async t => {
  const { call, source, service, rows, session, root, history, archives } = nativeFixture(t);
  source.sourceTitle = 'Stable';
  const reserve = session.reserveArchive;
  session.reserveArchive = async (...args) => {
    source.revision = 'two';
    return reserve(...args);
  };
  assert.equal((await call('create', { id: 'A' })).ok, false);
  session.reserveArchive = reserve;
  const commit = session.commitArchive;
  session.commitArchive = async () => { throw Error('disk full'); };
  assert.equal((await call('create', { id: 'A' })).ok, false);
  assert.deepEqual(rows, []);
  assert.deepEqual((await call('list')).value, []);
  assert.equal(service.marked('child-0'), false);
  assert.equal(require('../main/conversation/workspace-binding.cjs').read({ getPath: () => root }, 'child-0'), null);
  session.commitArchive = commit;
  const register = history.register;
  history.register = async () => { throw Error('catalog busy'); };
  assert.equal((await call('create', { id: 'A' })).ok, false);
  assert.equal(archives.size, 0);
  assert.equal(service.marked('child-0'), false);
  assert.deepEqual((await call('list')).value, []);
  history.register = register;
  const retry = await call('create', { id: 'A' });
  assert.equal(retry.value.title, 'Stable (2)');
  assert.equal(rows.length, 1);
});

test('evidence pages resume within long chats without exposing foreign cursors or restoring forgotten statements', async t => {
  const messages = Array.from({ length: 101 }, (_, index) => ({ role: 'user', text: 'delivery result ' + index }));
  const store = {
    page: async () => ({ chats: [{ id: 'A' }] }),
    conversationTranscript: async () => messages,
    get: async id => ({ id, title: 'Example' }),
  };
  const { call, actor } = fixture(t, { store });
  const access = require('../main/conversation/history-access');
  t.mock.method(access, 'usesDeviceChatContext', () => true);
  t.mock.method(access, 'assertReadable', () => {});
  t.mock.method(require('../main/conversation/local-fork-source.cjs'), 'verifyOwner', () => {});
  const first = (await call('evidence', {})).value;
  assert.equal(first.rows.length, 50);
  assert.equal((await call('evidence', { after: first.next, query: 'other' })).ok, false);
  const second = (await call('evidence', { after: first.next })).value;
  const third = (await call('evidence', { after: second.next })).value;
  assert.equal(third.next, null);
  assert.deepEqual([...first.rows, ...second.rows, ...third.rows].map(item => item.text), messages.map(item => item.text));
  assert.equal((await call('forgetFact', { ...first.rows[0], id: 'A', end: 2, text: 'de' })).ok, false);
  assert.equal((await call('forgetFact', { ...first.rows[0], id: 'A' })).ok, true);
  assert.equal((await call('evidence', {})).value.rows[0].forgotten, true);
  actor.epoch = 'another';
  assert.equal((await call('evidence', { after: first.next })).ok, false);
});

test('preview is read only and bound to the original account, window, frame and archive', async t => {
  const { call, root, actor, event, source } = fixture(t);
  const input = { id: 'A' };
  actor.authenticated = false;
  assert.equal((await call('preview', input)).ok, false);
  assert.equal((await call('list')).ok, false);
  actor.authenticated = true;
  assert.equal((await call('preview', input, { ...event, trusted: false })).ok, false);
  assert.equal((await call('preview', input, { ...event, senderFrame: {} })).ok, false);
  const plan = await call('preview', input);
  assert.ok(plan.ok, plan.reason);
  const other = {};
  assert.equal((await call('confirm', plan.value, { ...event, senderFrame: other, sender: { mainFrame: other } })).ok, false);
  source.revision = 'two';
  assert.equal((await call('confirm', plan.value)).ok, false);
  source.revision = 'one';
  actor.epoch = 'two';
  assert.equal((await call('confirm', plan.value)).ok, false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('local-only history stays visible across forks and never enters the worker', async t => {
  const { call, service, actor, event } = fixture(t);
  const preview = (await call('preview', { id: 'A' })).value;
  const save = await call('confirm', { token: preview.token, skipHistory: true });
  assert.equal(save.value.turns.length, 1);
  const fork = service.prepare(actor, event, { localForkId: save.value.id }, 'first', true);
  assert.deepEqual(fork.turns, []);
  fork.bind('child');
  const next = (await call('preview', { id: 'child' })).value;
  assert.equal(next.turns.length, 2);
  assert.equal(next.sendFrom, 1);
  assert.equal((await call('confirm', { token: next.token, sendFrom: 0 })).ok, false);
  const nested = await call('confirm', { token: next.token });
  const child = service.prepare(actor, event, { localForkId: nested.value.id }, 'nested', true);
  assert.deepEqual(child.turns, next.turns.slice(1));
});

test('a destination change preserves the reviewed source and invalidates the shared preview', async t => {
  const { source, call, actor, event } = fixture(t);
  const previous = process.env.SODUWORK_FORK_WORKTREE;
  t.after(() => {
    if (previous === undefined) delete process.env.SODUWORK_FORK_WORKTREE;
    else process.env.SODUWORK_FORK_WORKTREE = previous;
  });
  process.env.SODUWORK_FORK_WORKTREE = '1';
  let commit = 'a'.repeat(40);
  t.mock.method(require('../main/conversation/local-fork-worktree.cjs'), 'inspect', () => ({ commit }));
  source.directory = { cwd: 'shared' };
  source.turns.push(['second', 'reply'], ['third', 'done']);
  const { token } = (await call('preview', { id: 'A' })).value;
  source.revision = 'edited';
  assert.equal((await call('worktree', { token })).ok, false);
  source.revision = 'one';
  actor.epoch = 'changed';
  assert.equal((await call('worktree', { token })).ok, false);
  actor.epoch = 'one';
  const frame = {};
  assert.equal((await call('worktree', { token }, { ...event, senderFrame: frame, sender:{ mainFrame:frame } })).ok, false);
  const changed = await call('worktree', { token });
  assert.equal(changed.ok, true);
  assert.deepEqual(Object.keys(changed.value).sort(), ['commit','token']);
  assert.equal(changed.value.commit, commit);
  assert.equal((await call('confirm', { token })).ok, false);
  const selection = { token:changed.value.token, keepFrom:1, sendFrom:2, skipHistory:true };
  commit = 'b'.repeat(40);
  assert.equal((await call('confirm', selection)).ok, false);
  commit = 'a'.repeat(40);
  const draft = (await call('confirm', selection)).value;
  assert.equal(draft.skipHistory, true);
  assert.equal(draft.cwd, '');
  assert.deepEqual(draft.turns, source.turns.slice(1));
  assert.equal(draft.sendFrom, 1);
  assert.equal((await call('worktree', selection)).ok, false);
  assert.equal((await call('list')).value.length, 1);
});

test('two confirmations create one draft and foreign paths, automation and duplicate send intents fail closed', async t => {
  const { call, service, actor, event } = fixture(t);
  const { value } = await call('preview', { id: 'A' });
  const rows = await Promise.all([call('confirm', value), call('confirm', value)]);
  assert.ok(rows.every(row => row.ok));
  assert.equal(rows[0].value.id, rows[1].value.id);
  const options = { localForkId: rows[0].value.id, adapterId: 'pi' };
  const edited = await call('edit', { id: options.localForkId, version: 0, draft: '密码不应进入草稿' });
  assert.deepEqual(edited.value, { version: 1, private: true });
  assert.equal((await call('get', { id: options.localForkId })).value.draft, '');
  assert.throws(() => service.prepare(actor, event, { ...options, cwd: 'foreign' }, 'first', true));
  assert.throws(() => service.prepare(actor, event, options, 'first', false));
  assert.throws(() => service.prepare(actor, event, options, undefined, true));
  const fork = service.prepare({ ...actor }, event, options, 'first', true);
  assert.throws(() => service.prepare(actor, event, options, 'other', true));
  fork.bind('B');
  assert.equal((await call('get', { id: options.localForkId })).ok, false);
  const handle = { sessionId: 'B' };
  fork.attach(handle);
  handle.assertForkSend(event, {});
  handle.assertForkSend(undefined, {}, true);
  assert.throws(() => handle.assertForkSend(undefined, {}));
  for (const selection of [{ source: 'automation' }, { taskId: 'x' }, { plugins: ['x'] }, { nativeRelay: true }]) {
    assert.throws(() => handle.assertForkSend(event, selection));
  }
  actor.epoch = 'two';
  assert.throws(() => handle.assertForkSend(event, {}));
  actor.epoch = 'one';
  assert.deepEqual(service.prepare(actor, event, { chatId: 'B' }, undefined, true).turns, value.turns);
  assert.throws(() => service.prepare(actor, event, { chatId: 'B', memoryIds: ['unrelated'] }, undefined, true));
  assert.equal(service.prepare(actor, event, { chatId: 'A' }, undefined, true), null);
});

test('only an authorized completed input corroborates a weak hint and forgetting wins before dispatch', async t => {
  for (const key of ['SODUWORK_FORK_MEMORY', 'SODUWORK_FORK_RECALL']) {
    const initial = process.env[key];
    process.env[key] = '1';
    t.after(() => { if (initial === undefined) delete process.env[key]; else process.env[key] = initial; });
  }
  const text = '个人约定：客户回访安排在星期三上午。';
  const previous = '正在讨论客户回访的安排';
  const query = '对接人的二次沟通定在周几';
  const messages = [{ role: 'user', text }, { role: 'user', text: previous }];
  const { service, actor, root, call } = fixture(t, { store: {
    get: async id => ({ id, title: 'Test' }),
    conversationTranscript: async () => messages,
  } });
  const access = require('../main/conversation/history-access');
  t.mock.method(access, 'usesDeviceChatContext', () => true);
  t.mock.method(access, 'assertReadable', () => {});
  t.mock.method(require('../main/conversation/local-fork-source.cjs'), 'verifyOwner', () => {});
  const store = require('../main/conversation/local-fork-store.cjs').create(root);
  t.after(() => store.close());
  const index = store.facts(true);
  index.record('alice', 'A', 0, text, false);
  const history = messages.slice(1);
  const { stage, material, supplement } = require('../main/conversation/local-fork-recall.cjs');
  const session = {}, base = { messages: [{ role: 'user', content: query }] };
  const dispatch = () => supplement(base, { contextWindow: 4096, maxTokens: 512 }, material(session));
  const resolve = service.personal(actor, () => 'A');
  const remote = () => require('../main/conversation/local-fork-recall.cjs').runnerReference(
    resolve, { messages: history, contextWindow: 4096 }, { text: query, options: {} }, query, []);
  assert.equal(await remote(), '');
  await stage(session, query, resolve, history);
  assert.equal(dispatch(), base);
  const catalog = async () => (await call('catalog', {})).value.rows;
  assert.equal((await catalog())[0].usage.state, 'weak');
  index.enqueue('alice', 'A', previous, false, 'one');
  index.resolve(index.pending('alice')[0], messages);
  assert.ok((await remote()).includes(text));
  assert.deepEqual(await service.personal(actor, () => 'B')(query, history, true), []);
  await stage(session, query, resolve, history);
  assert.ok(JSON.stringify(dispatch()).includes(text));
  const entry = (await catalog())[0];
  assert.equal(entry.usage.reason, 'recent');
  assert.equal(entry.usage.state, 'used');
  assert.deepEqual(Object.keys(entry.usage).sort(), ['at', 'reason', 'state']);
  assert.equal(entry.locator, undefined);
  await stage(session, query, resolve, history);
  index.forget('alice', previous);
  assert.equal(await remote(), '');
  assert.equal(dispatch(), base);
  index.forget('alice', text);
  assert.equal(dispatch(), base);
  assert.deepEqual(await catalog(), []);
  store.close();
});

test('evidence reaches the 501st chat and detects a non-advancing or repeated history page', async t => {
  const chats = Array.from({ length: 501 }, (_, n) => ({ id: String(n) }));
  let stalled = false;
  const { call } = fixture(t, { store: {
    get: async id => ({ id }),
    conversationTranscript: async id => [{ role: 'user', text: 'entry ' + id }],
    page: async ({ after = 0, limit }) => ({
      chats: chats.slice(stalled ? 0 : after, (stalled ? 0 : after) + limit),
      next: after + limit < chats.length ? after + limit : null,
    }),
  } });
  const access = require('../main/conversation/history-access');
  t.mock.method(access, 'usesDeviceChatContext', () => true);
  t.mock.method(access, 'assertReadable', () => {});
  t.mock.method(require('../main/conversation/local-fork-source.cjs'), 'verifyOwner', () => {});
  const ids = [];
  let after;
  for (let count = 0; count < 52; count++) {
    const page = (await call('evidence', { after })).value;
    ids.push(...page.rows.map(row => row.sessionId));
    after = page.next;
    if (!after) break;
  }
  assert.deepEqual(ids, chats.map(x => x.id));
  const first = (await call('evidence', {})).value;
  stalled = true;
  const duplicate = (await call('evidence', { after: first.next })).value;
  assert.equal(duplicate.incomplete, true);
  assert.equal(duplicate.next, null);
  assert.deepEqual(duplicate.rows, []);
});

test('a manual rename starts a new title family without changing the original or being overwritten on reopen', async t => {
  const { actor, source, call, event, service, root } = fixture(t);
  source.sourceTitle = 'Review';
  const create = async id => {
    const plan = (await call('preview', { id })).value;
    return (await call('confirm', { token:plan.token })).value;
  };
  const draft = await create('A');
  const open = service.prepare(actor,event,{ localForkId:draft.id },'one',true);
  assert.equal(open.title,'Review (2)');
  const handle = { sessionId:'B', ui:{} };
  open.bind('B');
  open.attach(handle);
  const titles = require('../main/conversation/titles');
  const app = { getPath: () => root };
  assert.equal(titles.read(app,'A'),null);
  assert.equal(titles.read(app,'B').title,open.title);
  source.parent = 'B';
  source.sourceTitle = open.title;
  assert.equal((await create('B')).title,'Review (3)');
  titles.save(app,'B','New label');
  service.prepare(actor,event,{chatId:'B'},undefined,true).attach(handle);
  assert.equal(titles.read(app,'B').title,'New label');
  source.sourceTitle = 'New label';
  assert.equal((await create('B')).title,'New label (2)');
});

test('both fork entry points honor pending catalog choices only from the attached source preview', async t => {
  const { call, source, event, session, service, actor } = nativeFixture(t);
  const view = { sessionId: 'A', historyPreview: true, localReplica: true, attachedWindow: { webContents: event.sender },
    snapshot: () => ({ execution: { canContinueOnDevice: true } }) };
  session.get = ref => ref === 'preview' ? view : null;
  source.preferences = { adapterId: 'pi', name: 'old', mode: 'standard' };
  let stored;
  session.commitArchive = async (_app, _plan, _turns, prefs) => { stored = prefs; };
  const picker = { ref: 'preview', name: 'new', providerId: 'second', mode: 'readonly', thinkingLevel: 'high' };
  source.preferences.mode = 'readonly';
  const perRequest = { ...picker, adapterId: 'codebuddy', mode: undefined };
  assert.ok((await call('create', { id: 'A', preview: perRequest })).ok);
  assert.equal(stored.mode, undefined, 'per-request approval cannot inherit a different Agent permission');
  source.preferences.mode = 'standard';
  for (const { id } of require('../main/agent-runtime/runtime-catalog').runtimes()) {
    const preview = { ...picker, adapterId: id };
    const fork = await call('create', { id: 'A', preview, through: 1, anchor: 'answer' });
    assert.ok(fork.ok, id);
    assert.deepEqual(stored, { adapterId: id, name: 'new', providerId: 'second', mode: 'readonly', thinkingLevel: 'high' });
    const op = service.prepare(actor, event, { chatId: fork.value.id, adapterId: id }, '', true);
    assert.match(op.handover()[0], /question/);
  }
  source.preferences = { ...source.preferences, providerId: 'first', thinkingLevel: 'medium' };
  const attempt = changes => call('create', { id: 'A', preview: { ...picker, adapterId: 'pi', ...changes } });
  assert.ok((await attempt({ name: 'old', providerId: '', thinkingLevel: undefined })).ok);
  assert.equal(stored.providerId, 'first');
  assert.equal(stored.thinkingLevel, 'medium');
  for (const invalid of [{ mode: 'full' }, { ref: 'stale' }, { adapterId: 'unknown' }, { name: 'a\nb' }])
    assert.equal((await attempt(invalid)).ok, false);
  view.sessionId = 'B';
  assert.equal((await attempt({})).ok, false);
  view.sessionId = 'A';
  view.attachedWindow = {};
  assert.equal((await attempt({})).ok, false);
});
