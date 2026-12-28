'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/workspace/workspace-sidebar-state.js'), 'utf8');
function fixture() {
  const window = {SoduWorkPluginIcon:require('../core/plugin-icon')}, values = new Map();
  vm.runInNewContext(source, { window });
  let blocked = false;
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => {
    if (blocked) throw Error('quota exceeded'); values.set(key, value);
  } };
  return { window, api: window.WorkspaceSidebarState, values, storage, block: () => { blocked = true; },
    create: key => window.WorkspaceSidebarState.create({ storage, key: key || 'one' }) };
}
const ids = rows => Array.from(rows, row => row.id);

test('a delayed first-send receipt respects manual organization and removed projects after restart', () => {
  const f = fixture(), initial = f.create();
  const original = initial.saveProject({ name: 'Original' }), moved = initial.saveProject({ name: 'Moved' });
  const row = id => ({ id, title: id });
  for (const [id, target] of [['moved', moved], ['recent', 'recent'], ['pinned', 'pinned']])
    initial.move(row(id), target, '', [row(id)]);
  const s = f.create(), claim = (id, project = original) => s.fileChat(id, project, row(id), { ifUnassigned: true });
  for (const id of ['fresh','fresh','moved','recent','pinned']) assert.equal(claim(id), true);
  assert.deepEqual(Array.from(s.get().projects[0].chatIds), ['fresh']);
  assert.deepEqual(Array.from(s.get().projects[1].chatIds), ['moved']);
  assert.ok(s.get().recent.includes('recent')); assert.ok(s.get().pins.includes('pinned'));
  s.archiveProject(moved); claim('moved'); assert.ok(s.get().archivedProjects[0].chatIds.includes('moved'));
  s.removeProject(original); assert.equal(claim('removed'), true); assert.equal(s.get().projects.length, 0);
});

test('mobile task memberships display existing PC projections once without rewriting saved IDs', () => {
  const f = fixture(), s = f.create();
  s.applyRemoteProject({id:'project-mobile', name:'Mobile', chatIds:['cloud-task:task-one', 'native', 'task:task-two', 'cloud-sync-one']});
  const rows = [{id:'native'}, {id:'cloud-sync-one', taskId:'task-one'}, {id:'cloud-sync-two', taskIds:['task-two']}];
  const before = f.storage.getItem('one');
  const view = s.view(rows);
  assert.deepEqual(ids(view.projects[0].items), ['cloud-sync-one', 'native', 'cloud-sync-two']);
  assert.deepEqual(ids(view.recent), []);
  assert.equal(f.storage.getItem('one'), before);
  s.remember(rows);
  assert.deepEqual(ids(f.create().view([]).projects[0].items), ['cloud-sync-one', 'native', 'cloud-sync-two']);
});

test('moving a mobile project member out and back removes aliases and preserves other members', () => {
  const f = fixture(), s = f.create(), one = {id:'cloud-sync-one',taskId:'task-one'}, two = {id:'cloud-sync-two',taskId:'task-two'};
  s.applyRemoteProject({id:'project-mobile',name:'Mobile',chatIds:['cloud-task:task-one','cloud-task:task-two']});
  s.move(one, 'recent', '', [one,two]);
  assert.deepEqual(Array.from(s.get().projects[0].chatIds), ['cloud-task:task-two']);
  assert.deepEqual(ids(s.view([one,two]).recent), ['cloud-sync-one']);
  s.fileChat(one.id,'project-mobile',one);
  assert.deepEqual(ids(s.view([one,two]).projects[0].items), ['cloud-sync-two','cloud-sync-one']);
  assert.deepEqual(ids(s.view([one,two]).recent), []);
  s.removeProject('project-mobile');
  assert.deepEqual(ids(s.view([one,two]).recent).sort(), ['cloud-sync-one','cloud-sync-two']);
});

test('canonical cloud project members reopen a handoff retaining its native conversation ID', () => {
  const f = fixture(), store = f.create();
  const cloud = { id: 'original-native-id', cloud: true, taskId: 'handoff-task', title: 'Cloud handoff' };
  store.applyRemoteProject({ id: 'project-handoff', name: 'Shared', chatIds: ['cloud-task:handoff-task'] });
  assert.deepEqual(ids(store.view([cloud]).projects[0].items), [cloud.id]);
  store.remember([cloud]);
  assert.deepEqual(ids(f.create().view([]).projects[0].items), [cloud.id]);
  store.move(cloud, 'recent', '', [cloud]);
  assert.deepEqual(Array.from(store.get().projects[0].chatIds), []);
});

test('task aliases do not guess among multiple projections or match unrelated native conversations', () => {
  const s = fixture().create();
  s.applyRemoteProject({id:'project-mobile',name:'Mobile',chatIds:['cloud-task:task-one']});
  const rows = [{id:'cloud-sync-one',taskId:'task-one'}, {id:'cloud-sync-two',taskId:'task-one'}, {id:'native',taskId:'task-one'}];
  assert.deepEqual(ids(s.view(rows).projects[0].items), []);
  assert.equal(s.view(rows).recent.length,3);
  assert.deepEqual(ids(s.view([rows[2]]).projects[0].items), []);
});

test('archiving, restoring and forgetting a task-linked project member do not revive its alias', () => {
  const s = fixture().create(), row = {id:'cloud-sync-one',taskId:'task-one'};
  s.applyRemoteProject({id:'project-mobile',name:'Mobile',chatIds:['cloud-task:task-one']});
  s.view([row]); s.remember([row]); s.archiveProject('project-mobile');
  assert.deepEqual(ids(s.view([row]).recent), []);
  s.restoreProject('project-mobile');
  assert.deepEqual(ids(s.view([row]).projects[0].items), [row.id]);
  s.forget(row.id);
  assert.deepEqual(Array.from(s.get().projects[0].chatIds), []);
});
test('background timestamp refreshes do not reorder existing recent conversations', () => {
  const s = fixture().create();
  const first = [{ id: 'a', at: 300 }, { id: 'b', at: 200 }, { id: 'c', at: 100 }];
  assert.deepEqual(ids(s.view(first).recent), ['a', 'b', 'c']);
  const refreshed = [{ id: 'c', at: 900, state: 'running' }, { id: 'b', at: 800 }, { id: 'a', at: 300 }];
  assert.deepEqual(ids(s.view(refreshed).recent), ['a', 'b', 'c']);
  assert.deepEqual(ids(s.view([{ id: 'new', at: 1000 }, ...refreshed]).recent), ['new', 'a', 'b', 'c']);
});

test('replacing a synchronization alias keeps its established position', () => {
  const s = fixture().create();
  s.view([{ id: 'a', at: 300 }, { id: 'acct-source', _uiKey: 'shared', at: 100 }]);
  assert.deepEqual(ids(s.view([{ id: 'native-source', _uiKey: 'shared', at: 900 }, { id: 'a', at: 300 }]).recent),
    ['a', 'native-source']);
});
const a = { id: 'a', title: '需求沟通', adapterId: 'codex', taskIds: ['task-one'], state: 'running' };
const b = { id: 'b', title: '项目进展', state: 'completed' };
const appIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxqkAAAAASUVORK5CYII=';

test('account project sync imports groups, preserves PC folders and applies only explicit removals', async () => {
  const f = fixture(), store = f.create();
  const id = store.saveProject({name: '本地项目', folders: ['C:/work']});
  store.fileChat('native-chat', id, {id: 'native-chat', title: '会话'});
  store.fileChat('cloud-one', id, {id: 'cloud-one', cloud: true, taskId: 'task-one'});
  const remote = new Map(), writes = [], errors = [];
  const sync = f.api.projectSync({store, storage: f.storage, key: 'one', error: e => errors.push(e), api: {
    conversationProjects: async () => ({items: [...remote.values()]}),
    saveConversationProject: async (key, body) => {
      writes.push(key); assert.equal(body.revision, remote.get(key)?.revision || 0);
      const value = {...body, id: key, revision: body.revision + 1}; remote.set(key, value); return value;
    },
  }});
  await sync.run(); assert.equal(writes.length, 1);
  assert.deepEqual(Array.from(remote.get(id).chatIds), ['cloud-task:task-one']);
  remote.set(id, {...remote.get(id), name: '手机改名', revision: 2});
  remote.set('project-phone', {id: 'project-phone', name: '手机项目', chatIds: ['cloud-task:phone-task'], revision: 1});
  await sync.run();
  const project = store.get().projects.find(p => p.id === id);
  assert.equal(project.name, '手机改名'); assert.deepEqual(Array.from(project.folders), ['C:/work']);
  assert.ok(project.chatIds.includes('native-chat'));
  remote.delete('project-phone'); await sync.run();
  assert.ok(store.get().projects.some(p => p.id === 'project-phone'), 'missing records do not imply deletion');
  remote.set('project-phone', {id: 'project-phone', name: '手机项目', chatIds: [], revision: 2, deleted: true});
  await sync.run(); assert.ok(!store.get().projects.some(p => p.id === 'project-phone'));
  assert.equal(errors.length, 0);
});

test('project sync preserves edits made in flight and does not publish application groups', async () => {
  const f = fixture(), store = f.create(), remote = new Map();
  const id = store.saveProject({name: '初始'});
  store.fileChat('cloud-one', id, {id: 'cloud-one', cloud: true, taskId: 'task-one'});
  store.recordAppChat('app-local', '应用专用', a);
  let release, pause = true;
  const sync = f.api.projectSync({store, storage: f.storage, key: 'one', api: {
    conversationProjects: async () => ({items: [...remote.values()]}),
    saveConversationProject: async (key, body) => {
      assert.equal(key, id);
      if (pause) await new Promise(resolve => { release = resolve; });
      const value = {...body, id: key, revision: body.revision + 1}; remote.set(key, value); return value;
    },
  }});
  const job = sync.run(); await new Promise(resolve => setImmediate(resolve));
  store.saveProject({id, name: '发送期间的改名'}); pause = false; release(); await job;
  await sync.run(); assert.equal(remote.get(id).name, '发送期间的改名'); assert.equal(remote.size, 1);
});

test('deleting a chat while another project saves cannot restore its old project membership', async () => {
  const f = fixture(), remote = new Map(), errors = [];
  let sync, autoSync = false, pause = false, release;
  const store = f.api.create({storage: f.storage, key: 'one', onChange: () => {
    if (autoSync) void sync.run();
  }});
  const first = store.saveProject({name: 'First'}), second = store.saveProject({name: 'Second'});
  store.fileChat('first-cloud', first, {id: 'first-cloud', cloud: true, taskId: 'first-task'});
  store.fileChat('deleted-chat', second, {id: 'deleted-chat', title: 'Deleted conversation', cloud: true, taskId: 'deleted-task'});
  sync = f.api.projectSync({store, storage: f.storage, key: 'one', error: e => errors.push(e), api: {
    conversationProjects: async () => ({items: [...remote.values()]}),
    saveConversationProject: async (id, body) => {
      if (pause && id === first) await new Promise(resolve => { release = resolve; });
      assert.equal(body.revision, remote.get(id)?.revision || 0);
      const row = {...body, id, revision: body.revision + 1}; remote.set(id, row); return row;
    },
  }});
  await sync.run();
  store.saveProject({id: first, name: 'First edited'});
  autoSync = true; pause = true;
  const work = sync.run(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  store.forgetMany(['deleted-chat']);
  assert.deepEqual(Array.from(store.get().projects.find(row => row.id === second).chatIds), []);
  pause = false; release(); await work;
  assert.deepEqual(Array.from(store.get().projects.find(row => row.id === second).chatIds), []);
  assert.deepEqual(Array.from(remote.get(second).chatIds), []);
  assert.equal(f.create().view([]).projects.find(row => row.id === second).items.length, 0);
  assert.equal(errors.length, 0);
});

test('project push during a pending read is reconciled once without recursive remote-write loops', async () => {
  const f = fixture(); let sync, release, calls = 0, remote = {id: 'project-phone', name: 'Old', revision: 1, chatIds: ['cloud-task:phone-task']};
  const store = f.api.create({storage: f.storage, key: 'one', onChange: () => { void sync?.run(); }});
  sync = f.api.projectSync({store, storage: f.storage, key: 'one', api: {
    conversationProjects: async () => {
      const snapshot = {...remote}; calls++;
      if (calls === 1) await new Promise(resolve => { release = resolve; });
      return {items: [snapshot]};
    }, saveConversationProject: async () => assert.fail('remote updates must not write back'),
  }});
  const work = sync.run(); await new Promise(resolve => setImmediate(resolve));
  remote = {...remote, name: 'New', revision: 2};
  for (let i = 0; i < 100; i++) void sync.run();
  release(); await work;
  assert.equal(calls, 2); assert.equal(store.get().projects[0].name, 'New');
});

test('project revision conflict and account changes cannot overwrite local groups', async () => {
  const f = fixture(), store = f.create(), errors = [];
  const id = store.saveProject({name: '保留本地'});
  store.fileChat('cloud-one', id, {id: 'cloud-one', cloud: true, taskId: 'task-one'});
  const sync = f.api.projectSync({store, storage: f.storage, key: 'one', error: e => errors.push(e), api: {
    conversationProjects: async () => ({items: []}),
    saveConversationProject: async () => {throw Error('409 conflict');},
  }});
  await sync.run(); assert.equal(errors.length, 1); assert.equal(store.get().projects[0].name, '保留本地');
  let current = true;
  const switched = f.api.projectSync({store, storage: f.storage, key: 'one', current: () => current, api: {
    conversationProjects: async () => {current = false; return {items: [{id, name:'别的账号', revision: 1, chatIds: []}]};},
    saveConversationProject: async () => assert.fail('must not write after account switch'),
  }});
  await switched.run(); assert.equal(store.get().projects[0].name, '保留本地');
});

test('application project artwork reuses only validated app PNGs and survives archive/restore', () => {
  const f=fixture(), s=f.create();
  s.recordAppChat('local:art', '应用', a, appIcon);
  assert.equal(f.create().get().projects[0].appIcon, appIcon);
  const id=s.get().projects[0].id; s.archiveProject(id); s.restoreProject(id);
  assert.equal(s.get().projects[0].appIcon, appIcon);
  s.recordAppChat('local:art', '应用', b);
  assert.equal(s.get().projects[0].appIcon, appIcon, 'older clients cannot erase saved artwork');
  for(const icon of ['https://example.invalid/icon.png','file:///private/icon.png','data:image/svg+xml,<svg onload="alert(1)"/>']) {
    s.recordAppChat('local:art', '应用', b, icon);
    assert.equal(s.get().projects[0].appIcon, undefined);
  }
});

test('application groups reuse app identity, retain all chats and last selection across reloads without colliding with projects', () => {
  const f = fixture(), s = f.create();
  s.saveProject({ name: '运营应用' });
  s.recordAppChat('local:ops', '运营应用', a);
  s.recordAppChat('local:ops', '运营应用', b);
  s.recordAppChat('local:ops', '运营应用', a);
  s.recordAppChat('market:other', '运营应用', { id: 'other', title: '另一个应用' });
  const reloaded = f.create(), groups = reloaded.get().projects;
  assert.equal(groups.length, 3);
  const app = groups.find(p => p.appId === 'local:ops');
  assert.deepEqual(Array.from(app.chatIds), ['a', 'b']); assert.equal(app.lastChatId, 'a');
  assert.equal(app.businessProjectId, ''); assert.deepEqual(Array.from(app.folders), []);
  assert.equal(reloaded.view(Array.from({ length: 50 }, (_, i) => ({ id: 'new-' + i }))).projects.find(p => p.appId === 'local:ops').items.length, 2);
  reloaded.forget('a'); assert.equal(reloaded.get().projects.find(p => p.appId === 'local:ops').lastChatId, '');
  assert.equal(f.create('other-account').get().projects.length, 0);
});

test('application grouping refreshes other windows atomically and archive/restore preserves app metadata', () => {
  const f = fixture(), one = f.create(), two = f.create();
  one.recordAppChat('local:ops', '运营', a); two.recordAppChat('local:ops', '运营改名', b);
  let app = one.get().projects[0];
  assert.equal(app.name, '运营改名'); assert.deepEqual(Array.from(app.chatIds), ['a', 'b']);
  one.archiveProject(app.id); one.restoreProject(app.id);
  app = two.get().projects[0]; assert.equal(app.appId, 'local:ops'); assert.equal(app.lastChatId, 'b');
  const saved = f.values.get('one'); f.block();
  assert.throws(() => two.recordAppChat('local:ops', '运营', { id: 'failed' }), /quota/);
  assert.equal(f.values.get('one'), saved);
});

test('older grouped chats retain complete used harnesses across restart and partial rename', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({name:'持续协作'});
  s.fileChat(a.id, project, {...a,usedHarnesses:['pi','codex-harness','harness2','pi'],messages:[{text:'private'}]});
  s.remember([{id:a.id,title:'改名后'}]);
  const row = f.create().view([]).projects[0].items[0];
  assert.deepEqual(Array.from(row.usedHarnesses || []), ['pi','codex-harness','harness2']);
  assert.equal(row.title,'改名后'); assert.equal(row.messages,undefined);
  s.fileChat(b.id, project, {...b,adapterId:'codex',usedHarnesses:[]});
  const draft = f.create().view([]).projects[0].items.find(item=>item.id===b.id);
  assert.ok(Array.isArray(draft.usedHarnesses));
  assert.equal(draft.usedHarnesses.length,0,'Explicitly unused history must not fall back to current adapter after reload');
});

test('grouped work drafts retain the selected runtime without storing model details or claiming execution', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({ name: '自动化' });
  s.fileChat(a.id, project, { ...a, workOnly: true, draftAdapterId: 'qwen', usedHarnesses: [],
    draftSelection: { modelName: 'private-model' } });
  const row = f.create().view([]).projects[0].items[0];
  assert.equal(row.workOnly, true);
  assert.equal(row.draftAdapterId, 'qwen');
  assert.deepEqual(Array.from(row.usedHarnesses), []);
  assert.equal(row.draftSelection, undefined);
  s.remember([{ id: a.id, workOnly: false, draftAdapterId: '', usedHarnesses: ['pi'] }]);
  const executed = f.create().view([]).projects[0].items[0];
  assert.equal(executed.workOnly, false);
  assert.equal(executed.draftAdapterId, '');
});

test('explicit Hub project link survives edits, archive/restore and account isolation',()=>{
  const f=fixture(),s=f.create(),id=s.saveProject({name:'长期项目',folders:['D:/site'],businessProjectId:'hub-id'});
  assert.notEqual(id,'hub-id');
  s.saveProject({id,name:'更名',folders:['D:/site']});assert.equal(s.get().projects[0].businessProjectId,'hub-id');
  s.archiveProject(id);assert.equal(s.get().archivedProjects[0].businessProjectId,'hub-id');
  s.restoreProject(id);assert.equal(f.create().get().projects[0].businessProjectId,'hub-id');
  assert.equal(f.create('other-account').get().projects.length,0);
  s.saveProject({id,name:'更名',folders:['D:/site'],businessProjectId:''});assert.equal(s.get().projects[0].businessProjectId,'');
});

test('one conversation belongs to exactly one group, pin and recent moves are reversible', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({ name: '客户项目' });
  s.move(a, project, '', [a, b]);
  assert.deepEqual(ids(s.view([a, b]).projects[0].items), ['a']);
  assert.deepEqual(ids(s.view([a, b]).recent), ['b']);
  s.move(a, 'pinned', '', [a, b]);
  assert.equal(s.view([a, b]).projects[0].items.length, 0);
  assert.deepEqual(ids(s.view([a, b]).pinned), ['a']);
  s.move(a, 'recent', 'b', [a, b]);
  assert.equal(s.view([a, b]).pinned.length, 0);
  assert.deepEqual(ids(s.view([a, b]).recent), ['a', 'b']);
});
test('recent and project conversations without send receipts use creation time, then keep a manual drag order', () => {
  const f = fixture(), s = f.create();
  const older = { id: 'older', title: '较早', createdAt: 100 };
  const newer = { id: 'newer', title: '较新', createdAt: 300 };
  s.remember([older, newer]);
  assert.deepEqual(ids(s.view([older, newer]).recent), ['newer', 'older']);
  const project = s.saveProject({ name: '按时间排序' });
  s.fileChat(older.id, project, older);
  s.fileChat(newer.id, project, newer);
  assert.deepEqual(ids(s.view([older, newer]).projects[0].items), ['newer', 'older']);
  s.move(older, project, 'newer', [older, newer]);
  assert.deepEqual(ids(s.view([older, newer]).projects[0].items), ['older', 'newer']);
  const reloaded = f.create();
  assert.deepEqual(ids(reloaded.view([older, newer]).projects[0].items), ['older', 'newer']);
});

for (const section of ['recent', 'project']) {
  test(section + ' promotes only accepted user turns and retains their order after reload', () => {
    const f = fixture(), s = f.create();
    const time = minute => Date.UTC(2026, 11, 25, 9, minute);
    const a = { id: 'A', title: 'First', createdAt: time(0), at: time(0) };
    const b = { id: 'B', title: 'Second', createdAt: time(5), at: time(5) };
    const rows = [a, b];
    if (section === 'project') {
      const id = s.saveProject({ name: 'Example' });
      for (const row of rows) s.fileChat(row.id, id, row);
    }
    const order = store => {
      const view = store.view(rows);
      return ids(section === 'project' ? view.projects[0].items : view.recent);
    };
    assert.deepEqual(order(s), ['B', 'A']);
    assert.equal(s.recordSend('A', time(15)), true);
    assert.deepEqual(order(s), ['A', 'B']);
    Object.assign(b, { title: 'Renamed', state: 'completed', at: time(17), updatedAt: time(17) });
    assert.deepEqual(order(s), ['A', 'B']);
    assert.deepEqual(order(f.create()), ['A', 'B']);
    assert.deepEqual(ids(f.create('other').view(rows).recent), ['B', 'A']);
    assert.equal(s.recordSend('A', time(8)), false, 'late acknowledgement cannot roll back a newer send');
    s.recordSend('B', time(11));
    assert.deepEqual(order(s), ['A', 'B']);
    s.recordSend('B', time(18));
    assert.deepEqual(order(s), ['B', 'A']);
  });
}

function deferredSidebar(f) {
  const timers = new Map(), writes = [];
  let sequence = 0;
  f.window.setTimeout = fn => { timers.set(++sequence, fn); return sequence; };
  f.window.clearTimeout = id => timers.delete(id);
  const storage = { ...f.storage, setItem(key, value) {
    if (key === f.api.sendTimesKey('one')) writes.push(JSON.parse(value));
    f.storage.setItem(key, value);
  } };
  const store = f.api.create({ storage, key: 'one', deferSendWrites: true });
  return { store, timers, writes, tick() { for (const fn of [...timers.values()]) fn(); } };
}

test('a burst updates the current view immediately and saves the latest timestamps once', () => {
  const f = fixture(), { store, timers, writes, tick } = deferredSidebar(f);
  const rows = [{ id: 'a', createdAt: 10 }, { id: 'b', createdAt: 20 }];
  store.view(rows);
  for (let at = 30; at < 80; at++) store.recordSend('a', at);
  assert.deepEqual(ids(store.view(rows).recent), ['a', 'b']);
  assert.equal(timers.size, 1);
  assert.equal(writes.length, 0);
  tick();
  assert.deepEqual(writes, [[['a', 79]]]);
  assert.equal(timers.size, 0);
  assert.deepEqual(ids(f.create().view(rows).recent), ['a', 'b']);
  store.recordSend('b', 80);
  store.flushSends();
  tick();
  assert.equal(writes.length, 2);
  assert.deepEqual(ids(f.create().view(rows).recent), ['b', 'a']);
});

test('a deferred write merges another window and cannot roll back a newer receipt or restore a forgotten row', () => {
  const f = fixture(), { store, tick } = deferredSidebar(f);
  store.recordSend('a', 10);
  store.recordSend('b', 20);
  const other = f.create();
  other.recordSend('a', 30);
  other.recordSend('c', 40);
  tick();
  const saved = () => Object.fromEntries(JSON.parse(f.values.get(f.api.sendTimesKey('one'))));
  assert.deepEqual(saved(), { a: 30, b: 20, c: 40 });
  store.recordSend('b', 50);
  store.forget('b');
  tick();
  assert.deepEqual(saved(), { a: 30, c: 40 });
});

test('only a strictly newest single change can bypass the full sidebar sort', () => {
  const f = fixture(), s = f.create(), moves = [];
  const rows = [{id: 'a', createdAt: 100}, {id: 'b', createdAt: 200}, {id: 'c', createdAt: 300}];
  const send = (id, at) => s.recordSend(id, at, target => moves.push(target));
  s.view(rows);
  send('a', 500);
  send('b', 400);
  assert.deepEqual(ids(s.view(rows).recent), ['a', 'b', 'c']);
  send('c', 500);
  f.create().recordSend('b', 550);
  send('a', 600);
  assert.deepEqual(moves, ['a', null, null, null]);
  assert.deepEqual(ids(s.view(rows).recent), ['a', 'b', 'c']);
  const entries = Array.from({length: 4096}, (_, i) => ['chat-' + i, i + 1]);
  f.values.set(f.api.sendTimesKey('one'), JSON.stringify(entries));
  s.view(rows);
  send('b', 5000);
  assert.equal(moves.at(-1), null);
  const saved = new Map(JSON.parse(f.values.get(f.api.sendTimesKey('one'))));
  assert.equal(saved.size, 4096);
  assert.equal(saved.has('chat-0'), false);
});

test('a legacy transcript timestamp cannot overwrite a send on reload and deletion removes the receipt', () => {
  const f = fixture(), s = f.create();
  const rows = [{ id: 'A', at: 600 }, { id: 'B', createdAt: 500 }];
  s.recordSend('A', 400);
  assert.deepEqual(ids(f.create().view(rows).recent), ['B','A']);
  s.forget('A');
  assert.deepEqual(ids(f.create().view(rows).recent), ['A','B']);
});

test('the next send releases only its own manual group, keeping pins and project order', () => {
  const f = fixture(), s = f.create();
  const rows = Array.from('abcdefghi', (id, i) => ({ id, createdAt: 100 + i }));
  const first = s.saveProject({ name: 'First' }), second = s.saveProject({ name: 'Second' });
  s.reorderProjects([second, first]);
  for (const [i, row] of rows.entries()) if (i < 6) s.fileChat(row.id, i < 3 ? first : second, row);
  s.togglePin('d', rows[3], rows);
  s.togglePin('e', rows[4], rows);
  s.move(rows[0], first, 'c', rows);
  s.move(rows[3], second, 'f', rows);
  s.togglePin('d', rows[3], rows);
  s.move(rows[6], 'recent', 'i', rows);
  const check = (store, recent, one, two) => {
    const view = store.view(rows);
    assert.deepEqual(ids(view.projects), [second, first]);
    assert.deepEqual(ids(view.pinned), ['e', 'd']);
    assert.deepEqual(ids(view.recent), [...recent]);
    assert.deepEqual(ids(view.projects[1].items), [...one]);
    assert.deepEqual(ids(view.projects[0].items), [...two]);
  };
  const reopened = f.create(), moves = [];
  const send = (id, at) => reopened.recordSend(id, at, target => moves.push(target));
  check(reopened, 'gih', 'acb', 'dfe');
  send('h', 300);
  check(reopened, 'hig', 'acb', 'dfe');
  send('b', 310);
  check(reopened, 'hig', 'bca', 'dfe');
  send('e', 320);
  check(f.create(), 'hig', 'bca', 'efd');
  send('a', 330);
  send('i', 340);
  check(f.create(), 'ihg', 'abc', 'efd');
  assert.deepEqual(moves, [null, null, null, 'a', 'i']);
  reopened.move(rows[8], first, '', rows);
  check(reopened, 'hg', 'abci', 'efd');
  assert.equal(send('i', 200), false);
  check(reopened, 'hg', 'abci', 'efd');
  send('c', 350);
  check(f.create(), 'hg', 'ciab', 'efd');
  reopened.move(rows[2], 'recent', '', rows);
  check(reopened, 'hgc', 'iab', 'efd');
  send('g', 360);
  check(f.create(), 'gch', 'iab', 'efd');
});

test('project admission before filing releases its own group without syncing layout or disturbing recent', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({ name: 'Work' });
  const rows = Array.from('abcd', (id, i) => ({ id, createdAt: 100 + i }));
  s.move(rows[0], project, '', rows);
  s.move(rows[1], project, '', rows);
  s.move(rows[2], 'recent', 'd', rows);
  let syncs = 0;
  const composer = f.api.create({ storage: f.storage, key: 'one', onChange: () => syncs++ });
  composer.recordSend('new', 300, null, project);
  assert.equal(syncs, 0);
  const added = { id: 'new', createdAt: 200 };
  s.fileChat('new', project, added, { ifUnassigned: true });
  const view = f.create().view([...rows, added]);
  assert.deepEqual(ids(view.recent), ['c', 'd']);
  assert.deepEqual(ids(view.projects[0].items), ['new', 'b', 'a']);
  s.move(rows[0], project, 'new', rows);
  composer.recordSend('c', 400, null, project);
  const after = f.create().view([...rows, added]);
  assert.deepEqual(ids(after.projects[0].items), ['a', 'new', 'b']);
  assert.equal(after.manualOrder.recent, false, 'an explicit move takes precedence over the original project hint');
});

test('a second drop starts from the latest send order without reviving a previous drop', () => {
  const f = fixture(), s = f.create();
  const rows = Array.from('abcd', (id, i) => ({ id, createdAt: 100 + i }));
  s.move(rows[0], 'recent', 'b', rows);
  assert.deepEqual(ids(s.view(rows).recent), ['d', 'c', 'a', 'b']);
  s.recordSend('b', 200);
  s.recordSend('a', 300);
  const reopened = f.create();
  assert.deepEqual(ids(reopened.view(rows).recent), ['a', 'b', 'd', 'c']);
  reopened.move(rows[2], 'recent', 'a', rows);
  const after = f.create().view(rows);
  assert.deepEqual(ids(after.recent), ['c', 'a', 'b', 'd']);
  assert.equal(after.hasPlacement('a'), true, 'the explicit move still prevents delayed project filing');
  assert.equal(after.hasPlacement('b'), false);
});

test('first project drag preserves the visible order of the other conversations', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({ name: '拖动顺序' });
  const rows = [100, 200, 300].map(createdAt => ({ id: String(createdAt), createdAt }));
  rows.forEach(row => s.fileChat(row.id, project, row));
  assert.deepEqual(ids(s.view(rows).projects[0].items), ['300', '200', '100']);
  s.move(rows[0], project, '200', rows);
  assert.deepEqual(ids(s.view(rows).projects[0].items), ['300', '100', '200']);
  assert.deepEqual(ids(f.create().view(rows).projects[0].items), ['300', '100', '200']);
});

function recentOrderFixture() {
  const f = fixture(), store = f.create(), at = Date.UTC(2026, 11, 9, 13);
  const old = ['old-a', 'old-b', 'old-c'].map((id, index) => ({ id, title: id, createdAt: at - (index + 1) * 60000 }));
  store.move(old[2], 'recent', old[0].id, old);
  store.remember(old);
  const fresh = ['fresh-older', 'fresh-newer'].map((id, index) => ({ id, title: id, createdAt: at + index * 60000 }));
  return { ...f, store, old, fresh, rows: [...fresh, ...old], order: ['fresh-newer', 'fresh-older', 'old-c', 'old-a', 'old-b'] };
}

function automaticHistoryFixture() {
  const f = fixture(), at = Date.UTC(2026, 11, 9, 13);
  const row = (id, minutes) => ({ id, title: id, createdAt: at + minutes * 60000 });
  const manual = [row('manual-first', 5), row('manual-second', 6)];
  const automatic = [row('history-a', 30), row('history-b', 10)];
  f.values.set('one', JSON.stringify({ version: 1, recent: ids(manual),
    manualOrder: { recent: true }, rows: manual }));
  return { ...f, store: f.create(), row, manual, automatic, rows: [...automatic, ...manual] };
}

test('pinning an unrelated chat keeps later-discovered automatic history in creation order', () => {
  const f = automaticHistoryFixture(), s = f.store;
  s.view(f.rows); s.togglePin(f.manual[0].id, f.manual[0], f.rows);
  const middle = f.row('history-c', 20), rows = [middle, ...f.rows];
  assert.deepEqual(ids(s.view(rows).recent).filter(id => id.startsWith('history-')), ['history-a', 'history-c', 'history-b']);
  s.togglePin(f.manual[0].id, f.manual[0], rows);
  assert.deepEqual(ids(s.view(rows).recent).filter(id => id.startsWith('manual-')), ids(f.manual));
});

test('loading an older automatic history page does not promote it above newer untouched chats', () => {
  const f = automaticHistoryFixture(), s = f.store;
  s.view(f.rows); s.togglePin(f.manual[0].id, f.manual[0], f.rows); s.togglePin(f.manual[0].id, f.manual[0], f.rows);
  const ancient = f.row('history-ancient', 0), rows = [ancient, ...f.rows];
  assert.deepEqual(ids(s.view(rows).recent).filter(id => id.startsWith('history-')), ['history-a', 'history-b', 'history-ancient']);
  assert.deepEqual(ids(s.view(rows).recent).filter(id => id.startsWith('manual-')), ids(f.manual));
});

for (const target of ['history-a', 'history-b']) {
  test('button pinning ' + target + ' does not turn its automatic order into a manual position after restart', () => {
    const f = automaticHistoryFixture(), s = f.store, pinned = f.automatic.find(row => row.id === target);
    s.view(f.rows); s.togglePin(pinned.id, pinned, f.rows);
    const middle = f.row('history-c', 20), rows = [middle, ...f.rows], reopened = f.create();
    reopened.view(rows); reopened.togglePin(pinned.id, pinned, rows);
    assert.deepEqual(ids(reopened.view(rows).recent).filter(id => id.startsWith('history-')), ['history-a', 'history-c', 'history-b']);
    assert.equal(reopened.view(rows).hasPlacement(pinned.id), true, 'the user pin choice still outranks delayed project association');
    assert.deepEqual(ids(f.create().view(rows).recent).filter(id => id.startsWith('history-')), ['history-a', 'history-c', 'history-b']);
  });
}

test('saved order-only history recovers creation order while genuine manual anchors retain their order', () => {
  const f = automaticHistoryFixture(), middle = f.row('history-c', 20);
  const automatic = [...f.automatic, middle].map(row => ({ ...row, sidebarOrderOnly: true }));
  f.values.set('one', JSON.stringify({ version: 1,
    recent: ['manual-first', 'history-b', 'history-a', 'manual-second', 'history-c'],
    manualOrder: { recent: true }, rows: [...f.manual, ...automatic] }));
  const reopened = f.create(), rows = [...automatic, ...f.manual], recent = ids(reopened.view(rows).recent);
  assert.deepEqual(recent.filter(id => id.startsWith('history-')), ['history-a', 'history-c', 'history-b']);
  assert.deepEqual(recent.filter(id => id.startsWith('manual-')), ids(f.manual));
  assert.equal(recent[0], 'manual-first', 'sorting automatic history must not erase an explicit first position');
});

test('default automatic order remains stable through pinning, metadata refresh and later history discovery', () => {
  const f = fixture(), at = Date.UTC(2026, 11, 9, 13);
  const a = { id: 'history-a', createdAt: at + 30000, at: at + 30000 };
  const b = { id: 'history-b', createdAt: at + 10000, at: at + 10000 };
  const c = { id: 'history-c', createdAt: at + 20000, at: at + 20000 }, s = f.create();
  s.view([a, b]); s.togglePin(a.id, a, [a, b]); s.togglePin(a.id, a, [a, b]);
  const refreshed = [{ ...b, at: at + 90000 }, c, { ...a, at: at + 40000 }];
  assert.deepEqual(ids(s.view(refreshed).recent), [a.id, c.id, b.id]);
  assert.equal(s.get().manualOrder.recent, false);
  assert.deepEqual(ids(f.create().view(refreshed).recent), [a.id, c.id, b.id]);
});

test('an explicitly dropped top chat stays above automatic history as later records are merged', () => {
  const f = fixture(), at = Date.UTC(2026, 11, 9, 13);
  const a = { id: 'history-a', createdAt: at + 30000 }, b = { id: 'history-b', createdAt: at + 10000 };
  const manual = { id: 'manual-top', createdAt: at }, s = f.create(), initial = [a, b, manual];
  s.move(manual, 'recent', a.id, initial);
  assert.deepEqual(ids(s.view(initial).recent), [manual.id, a.id, b.id]);
  const middle = { id: 'history-c', createdAt: at + 20000 }, rows = [middle, ...initial];
  assert.deepEqual(ids(s.view(rows).recent), [manual.id, a.id, middle.id, b.id]);
  assert.deepEqual(ids(f.create().view(rows).recent), [manual.id, a.id, middle.id, b.id]);
});

for (const target of ['fresh-newer', 'fresh-older', 'old-a']) {
  test('pin button restores ' + target + ' without changing the other recent conversation positions', () => {
    const f = recentOrderFixture(), row = f.rows.find(item => item.id === target), s = f.store;
    assert.deepEqual(ids(s.view(f.rows).recent), f.order);
    s.togglePin(target, row);
    assert.deepEqual(ids(s.view(f.rows).recent), f.order.filter(id => id !== target));
    s.togglePin(target, row);
    assert.deepEqual(ids(s.view(f.rows).recent), f.order);
    assert.deepEqual(ids(f.create().view(f.rows).recent), f.order);
    assert.equal(s.get().manualOrder.recent, true);
  });

  test('moving ' + target + ' to pinned retains its recent position for later unpinning', () => {
    const f = recentOrderFixture(), row = f.rows.find(item => item.id === target), s = f.store;
    assert.deepEqual(ids(s.view(f.rows).recent), f.order);
    // Dragging into Pinned and the Move to menu share this operation.
    s.move(row, 'pinned', '', f.rows);
    assert.deepEqual(ids(s.view(f.rows).pinned), [target]);
    const reopened = f.create();
    reopened.view(f.rows);
    reopened.togglePin(target, row);
    assert.deepEqual(ids(reopened.view(f.rows).recent), f.order);
  });
}

test('new conversations created while one is pinned stay above its restored position across restart', () => {
  const f = recentOrderFixture(), row = f.fresh[1], s = f.store;
  s.view(f.rows); s.togglePin(row.id, row);
  const later = { id: 'created-while-pinned', title: 'Later', createdAt: row.createdAt + 60000 };
  const rows = [later, ...f.rows];
  assert.deepEqual(ids(s.view(rows).recent), [later.id, ...f.order.filter(id => id !== row.id)]);
  const reopened = f.create();
  reopened.view(rows); reopened.togglePin(row.id, row);
  assert.deepEqual(ids(reopened.view(rows).recent), [later.id, ...f.order]);
});

test('dragging a pinned conversation back to recent respects the explicit drop position', () => {
  const f = recentOrderFixture(), row = f.fresh[1], s = f.store;
  s.view(f.rows); s.togglePin(row.id, row);
  s.move(row, 'recent', 'old-b', f.rows);
  const expected = ['fresh-older', 'old-c', 'old-a', 'fresh-newer', 'old-b'];
  assert.deepEqual(ids(s.view(f.rows).recent), expected);
  assert.deepEqual(ids(s.view(f.rows).pinned), []);
  assert.deepEqual(ids(f.create().view(f.rows).recent), expected);
});

test('reordering visible recent chats retains a hidden pinned chat before its surviving neighbor', () => {
  const f = recentOrderFixture(), s = f.store, pinned = f.old[2];
  s.view(f.old); s.togglePin(pinned.id, pinned);
  s.move(f.old[1], 'recent', 'old-a', f.old);
  const reopened = f.create();
  reopened.view(f.old); reopened.togglePin(pinned.id, pinned);
  const recent = ids(reopened.view(f.old).recent);
  assert.deepEqual(recent.filter(id => id !== pinned.id), ['old-b', 'old-a']);
  assert.ok(recent.indexOf(pinned.id) < recent.indexOf('old-a'), 'the hidden chat keeps its slot or its original next-neighbor anchor');
});

test('pin round trips preserve unloaded recent references and recover their order when their page arrives', () => {
  const f = fixture(), at = Date.UTC(2026, 11, 9, 13);
  const all = ['off-page-first', 'old-a', 'off-page-middle', 'old-b'].map((id, index) => ({ id, createdAt: at - (index + 1) * 60000 }));
  f.values.set('one', JSON.stringify({ version: 1, recent: ids(all), manualOrder: { recent: true }, rows: [] }));
  const s = f.create(), row = { id: 'new', title: 'New', createdAt: at };
  const loaded = [row, all[1], all[3]];
  s.view(loaded); s.togglePin(row.id, row);
  const reopened = f.create();
  reopened.view(loaded); reopened.togglePin(row.id, row);
  assert.deepEqual(ids(reopened.view([row, ...all]).recent), [row.id, ...ids(all)]);
  assert.deepEqual(Array.from(reopened.get().recent).filter(id => id.startsWith('off-page')), ['off-page-first', 'off-page-middle']);
});

test('pin round trips resolve a saved task alias without appending a duplicate recent reference', () => {
  const f = fixture(), alias = 'cloud-task:task-one';
  const row = { id: 'cloud-sync-one', title: 'Cloud', cloud: true, taskId: 'task-one', createdAt: 200 };
  const rows = [{ id: 'before', createdAt: 100 }, row, { id: 'after', createdAt: 300 }];
  const order = ['before', alias, 'after'];
  f.values.set('one', JSON.stringify({ version: 1, recent: order, manualOrder: { recent: true }, rows: [] }));
  const s = f.create(); s.view(rows); s.togglePin(row.id, row); s.togglePin(row.id, row);
  assert.deepEqual(ids(s.view(rows).recent), ['before', row.id, 'after']);
  assert.deepEqual(Array.from(s.get().recent), order);
});

test('button pins retain project order while moving a project member to pinned changes its membership', () => {
  const f = recentOrderFixture(), s = f.store, project = s.saveProject({ name: 'Project' });
  s.fileChat(f.fresh[0].id, project, f.fresh[0]);
  s.fileChat(f.fresh[1].id, project, f.fresh[1]);
  s.move(f.fresh[0], project, f.fresh[1].id, f.rows);
  const order = ids(s.view(f.rows).projects[0].items), recent = ids(s.view(f.rows).recent);
  s.togglePin(f.fresh[0].id, f.fresh[0]); s.togglePin(f.fresh[0].id, f.fresh[0]);
  assert.deepEqual(ids(s.view(f.rows).projects[0].items), order);
  assert.deepEqual(ids(s.view(f.rows).recent), recent);
  s.move(f.fresh[0], 'pinned', '', f.rows);
  assert.deepEqual(ids(s.view(f.rows).projects[0].items), [f.fresh[1].id]);
  s.togglePin(f.fresh[0].id, f.fresh[0]);
  assert.deepEqual(ids(s.view(f.rows).projects[0].items), [f.fresh[1].id]);
  assert.equal(ids(s.view(f.rows).recent).filter(id => id === f.fresh[0].id).length, 1);
});

for (const operation of ['button', 'move']) for (const restart of [false, true]) {
  test('an unrelated ' + operation + ' pin preserves a delayed project receipt' + (restart ? ' after restart' : ''), () => {
    const f = recentOrderFixture(), project = f.store.saveProject({ name: 'First-send project' });
    const incoming = { id: 'project-native', title: 'Project conversation', createdAt: f.fresh[1].createdAt + 60000 };
    const rows = [incoming, ...f.rows], unrelated = f.old[0];
    let s = f.store;
    assert.equal(s.view(rows).hasPlacement(incoming.id), false);
    if (operation === 'button') s.togglePin(unrelated.id, unrelated, rows);
    else s.move(unrelated, 'pinned', '', rows);
    // Routine history refresh must not turn a saved order slot into an explicit user move.
    s.remember(rows);
    if (restart) s = f.create();
    assert.ok(s.get().recent.includes(incoming.id), 'the incoming conversation has an order slot');
    assert.equal(s.view(rows).hasPlacement(incoming.id), false, 'saving an unrelated position is not a placement choice');
    assert.equal(s.fileChat(incoming.id, project, incoming, { ifUnassigned: true }), true);
    assert.deepEqual(Array.from(s.get().projects.find(item => item.id === project).chatIds), [incoming.id]);
    assert.equal(ids(s.view(rows).recent).includes(incoming.id), false);
  });
}

for (const operation of ['button', 'button round trip', 'move pinned', 'move recent', 'move project']) {
  test('an explicit ' + operation + ' choice outranks a delayed project receipt after restart', () => {
    const f = recentOrderFixture(), s = f.store, intended = s.saveProject({ name: 'Intended first-send project' });
    const chosen = s.saveProject({ name: 'User-selected project' });
    const incoming = { id: 'project-native', title: 'Project conversation', createdAt: f.fresh[1].createdAt + 60000 };
    const rows = [incoming, ...f.rows], unrelated = f.old[0];
    s.view(rows); s.togglePin(unrelated.id, unrelated, rows);
    assert.equal(s.view(rows).hasPlacement(incoming.id), false);
    if (operation.startsWith('button')) {
      s.togglePin(incoming.id, incoming, rows);
      if (operation === 'button round trip') s.togglePin(incoming.id, incoming, rows);
    } else s.move(incoming, operation === 'move pinned' ? 'pinned' : operation === 'move recent' ? 'recent' : chosen, 'old-b', rows);
    s.remember(rows);
    const reopened = f.create();
    assert.equal(reopened.view(rows).hasPlacement(incoming.id), true);
    assert.equal(reopened.fileChat(incoming.id, intended, incoming, { ifUnassigned: true }), true);
    assert.deepEqual(Array.from(reopened.get().projects.find(item => item.id === intended).chatIds), []);
    if (operation === 'move project')
      assert.deepEqual(Array.from(reopened.get().projects.find(item => item.id === chosen).chatIds), [incoming.id]);
    else if (operation === 'button' || operation === 'move pinned')
      assert.ok(reopened.get().pins.includes(incoming.id));
    else assert.ok(reopened.get().recent.includes(incoming.id));
  });
}

for (const grouping of ['application', 'remote project']) {
  test('removing an explicitly chosen ' + grouping + ' keeps its former order-only member in recent', () => {
    const f = recentOrderFixture(), s = f.store, incoming = f.fresh[1];
    const intended = s.saveProject({ name: 'Delayed first-send project' });
    s.view(f.rows); s.togglePin(f.old[0].id, f.old[0], f.rows);
    assert.equal(s.view(f.rows).hasPlacement(incoming.id), false);
    let chosen;
    if (grouping === 'application') {
      s.recordAppChat('local:chosen-app', 'Chosen application', incoming);
      chosen = s.get().projects.find(item => item.appId === 'local:chosen-app').id;
    } else {
      chosen = 'project-remote-choice';
      s.applyRemoteProject({ id: chosen, name: 'Remote project', chatIds: [incoming.id] });
    }
    assert.deepEqual(ids(s.view(f.rows).projects.find(item => item.id === chosen).items), [incoming.id]);
    s.removeProject(chosen);
    const reopened = f.create();
    assert.equal(reopened.view(f.rows).hasPlacement(incoming.id), true);
    assert.equal(reopened.fileChat(incoming.id, intended, incoming, { ifUnassigned: true }), true);
    assert.deepEqual(Array.from(reopened.get().projects.find(item => item.id === intended).chatIds), []);
    assert.equal(ids(reopened.view(f.rows).recent).filter(id => id === incoming.id).length, 1);
  });
}

test('legacy pins without a saved recent position return first without reordering other rows', () => {
  const f = fixture(), recent = ['old-c', 'old-a', 'old-b'];
  const legacy = { id: 'legacy-pin', title: 'Legacy', createdAt: 500 };
  const rows = [...recent.map((id, index) => ({ id, createdAt: 100 + index * 100 })), legacy];
  f.values.set('one', JSON.stringify({ version: 1, pins: [legacy.id], recent,
    manualOrder: { recent: true }, rows }));
  const before = f.values.get('one'), s = f.create();
  assert.deepEqual(ids(s.view(rows).recent), recent);
  assert.equal(f.values.get('one'), before, 'opening legacy state does not rewrite its order');
  s.togglePin(legacy.id, legacy);
  assert.deepEqual(ids(s.view(rows).recent), [legacy.id, ...recent]);
  assert.deepEqual(ids(f.create().view(rows).recent), [legacy.id, ...recent]);
});

test('menu moves default to recent first while an explicit drop tail appends across restart', () => {
  const f = fixture(), s = f.create();
  const rows = ['a', 'b', 'c'].map((id, index) => ({ id, title: id, createdAt: 300 - index * 100 }));
  s.move(rows[2], 'recent', undefined, rows);
  assert.deepEqual(ids(s.view(rows).recent), ['c', 'a', 'b'], 'a menu has no drop location');
  s.move(rows[2], 'recent', '', rows);
  assert.deepEqual(ids(s.view(rows).recent), ['a', 'b', 'c'], 'an empty drop location is the explicit tail');
  const reopened = f.create();
  assert.deepEqual(ids(reopened.view(rows).recent), ['a', 'b', 'c']);
  reopened.move(rows[1], 'recent', undefined, rows);
  assert.deepEqual(ids(reopened.view(rows).recent), ['b', 'a', 'c']);
  reopened.move(rows[1], 'recent', 'c', rows);
  assert.deepEqual(ids(f.create().view(rows).recent), ['a', 'b', 'c'], 'an explicit neighbor wins over menu defaults');
});

test('pin/unpin only toggles the flag: project membership survives, unpin returns to the project', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({ name: '客户项目' });
  s.fileChat('a', project, a);
  assert.deepEqual(ids(s.view([a, b]).projects[0].items), ['a']);
  s.togglePin('a');
  assert.deepEqual(ids(s.view([a, b]).pinned), ['a']);
  assert.deepEqual(ids(s.view([a, b]).projects[0].items), ['a']);       // Keep project grouping visible while pinned.
  assert.ok(!ids(s.view([a, b]).recent).includes('a'), '置顶会话不重复出现在最近聊天');
  s.togglePin('a');                                                     // Remove the pin.
  assert.equal(s.view([a, b]).pinned.length, 0);
  assert.deepEqual(ids(s.view([a, b]).projects[0].items), ['a']);       // Return to the project group.
  assert.ok(!ids(s.view([a, b]).recent).includes('a'));
});
test('filing a pinned chat keeps the flag; unpinning without project membership returns to recent', () => {
  const f = fixture(), s = f.create(), project = s.saveProject({ name: '客户项目' });
  s.remember([b]);
  s.togglePin('b');
  assert.deepEqual(ids(s.view([a, b]).pinned), ['b']);
  s.fileChat('b', project, b);                                          // Assign a pinned conversation to a project.
  assert.ok(s.get().pins.includes('b'), '归属变更不得清除置顶标记');
  s.togglePin('b');
  assert.equal(s.view([a, b]).pinned.length, 0);
  assert.deepEqual(ids(s.view([a, b]).projects[0].items), ['b']);       // Return to the project rather than recent chats.
});
test('unpinning a chat without project membership returns it to recent', () => {
  const f = fixture(), s = f.create();
  s.remember([a, b]);
  s.togglePin('a');
  assert.deepEqual(ids(s.view([a, b]).pinned), ['a']);
  s.togglePin('a');
  assert.equal(s.view([a, b]).pinned.length, 0);
  assert.ok(ids(s.view([a, b]).recent).includes('a'), '无项目归属的会话取消置顶后回到最近聊天'); // Conversation b already belongs to recent chats.
});
test('project names, optional folders and collapse survive reload; names are validated', () => {
  const f = fixture(), s = f.create(), p = s.saveProject({ name: '产品孵化', folders: ['C:\\Work\\product'] });
  s.collapse(p); s.saveProject({ id: p, name: '客户方案', folders: ['C:\\Work\\product', 'D:\\资料'] });
  const saved = f.create().get().projects[0];
  assert.equal(saved.name, '客户方案'); assert.equal(saved.folders.length, 2); assert.equal(saved.collapsed, true);
  assert.throws(() => s.saveProject({ name: '  ' }), /名称/);
  assert.throws(() => s.saveProject({ name: '客户方案' }), /同名/);
  assert.throws(() => s.saveProject({ name: '字'.repeat(81) }), /80/);
});
test('old grouped conversations remain outside the latest-50 inventory without stale running signals', () => {
  const f = fixture(), s = f.create(), p = s.saveProject({ name: '归档资料' });
  s.move(a, p, '', [a]); s.remember([a]);
  const restored = f.create().view(Array.from({ length: 50 }, (_, n) => ({ id: 'new-' + n }))).projects[0].items[0];
  assert.equal(restored.id, a.id); assert.equal(restored.adapterId, 'codex');
  assert.deepEqual(Array.from(restored.taskIds), ['task-one']);
  assert.equal(restored.state, 'completed'); assert.equal(restored.live, false);
});
test('removing project returns conversations to recent without losing metadata; deleting removes references', () => {
  const f = fixture(), s = f.create(), p = s.saveProject({ name: '临时组' });
  s.move(a, p, '', [a]); s.removeProject(p);
  assert.equal(s.get().projects.length, 0); assert.equal(s.view([]).recent[0].title, a.title);
  s.forget('a'); assert.equal(s.view([]).recent.length, 0); assert.equal(s.get().rows.length, 0);
});
test('archiving a project hides its chats, preserves the snapshot, and supports restore or permanent removal', () => {
  const f = fixture(), s = f.create(), p = s.saveProject({ name: '已归档项目', folders: ['D:\\archive'] });
  s.move(a, p, '', [a]); s.remember([a]); s.archiveProject(p);
  assert.equal(s.get().projects.length, 0);
  assert.equal(s.get().archivedProjects[0].id, p);
  assert.deepEqual(Array.from(s.get().archivedProjects[0].chatIds), ['a']);
  assert.equal(s.view([a]).recent.length, 0);
  s.restoreProject(p);
  assert.equal(s.get().archivedProjects.length, 0);
  assert.equal(s.view([a]).projects[0].items[0].id, 'a');
  s.archiveProject(p); s.permanentlyDeleteProject(p);
  assert.equal(s.get().archivedProjects.length, 0);
  assert.equal(s.get().rows.length, 0);
});
test('archived project chat references win conflicts', () => {
  const f = fixture();
  f.values.set('one', JSON.stringify({ version: 1,
    projects: [{ id: 'project-active', name: '活动项目', folders: [], chatIds: ['a'] }],
    archivedProjects: [{ id: 'project-archived', name: '已归档项目', folders: [], chatIds: ['a'] }],
    pins: ['a'], recent: [], rows: [{ id: 'a', title: '会话' }] }));
  const s = f.create();
  assert.deepEqual(Array.from(s.get().archivedProjects[0].chatIds), ['a']);
  assert.deepEqual(Array.from(s.get().projects[0].chatIds), []);
  assert.equal(s.get().archivedProjects[0].id, 'project-archived');
});
test('restoring or deleting a chat updates archived project references', () => {
  const f = fixture(), s = f.create(), p = s.saveProject({ name: '归档同步' });
  s.move(a, p, '', [a]); s.remember([a]); s.archiveProject(p);
  s.restoreChat('a');
  assert.deepEqual(Array.from(s.get().archivedProjects[0].chatIds), []);
  assert.deepEqual(ids(s.view([a]).recent), ['a']);
  const g = fixture(), raw = { version: 1, projects: [], archivedProjects: [{ id: 'project-old', name: '旧项目', folders: [], chatIds: ['a'] }], pins: [], recent: [], rows: [{ id: 'a', title: '会话' }] };
  g.values.set('one', JSON.stringify(raw));
  const other = g.create();
  other.forget('a');
  assert.deepEqual(Array.from(other.get().archivedProjects[0].chatIds), []);
});
test('manual order survives history polling and newer conversations still appear', () => {
  const s = fixture().create(), p = s.saveProject({ name: '交付' });
  s.move(a, p, '', [a, b]); s.move(b, p, 'a', [a, b]);
  assert.deepEqual(ids(s.view([a, b]).projects[0].items), ['b', 'a']);
  s.move(a, 'recent', '', [a, b]); s.move(b, 'recent', 'a', [a, b]);
  assert.deepEqual(ids(s.view([{ id: 'new', title: '新会话' }, a, b]).recent), ['new', 'b', 'a']);
});
test('storage failure is atomic, preserves saved groups, and is not reported as success', () => {
  const f = fixture(), s = f.create(), p = s.saveProject({ name: '保留数据' });
  s.move(a, p, '', [a]); const before = f.values.get('one'); f.block();
  assert.throws(() => s.move(a, 'pinned', '', [a]), /quota/);
  assert.equal(f.values.get('one'), before);
  assert.deepEqual(ids(s.view([a]).projects[0].items), ['a']);
});
test('account/device scopes and simultaneous windows do not overwrite unrelated changes', () => {
  const f = fixture(), one = f.create('account-one'), two = f.create('account-two'), otherWindow = f.create('account-one');
  one.saveProject({ name: '甲的项目' }); two.saveProject({ name: '乙的项目' });
  otherWindow.saveProject({ name: '另一窗口添加' });
  assert.equal(one.get().projects.length, 2); assert.equal(two.get().projects.length, 1);
});
test('pending conversations cannot move; missing destinations do not mutate data; snapshots exclude message content', () => {
  const f = fixture(), s = f.create();
  assert.throws(() => s.move({ ...a, pending: true }, 'pinned', '', [a]), /建立后/);
  assert.throws(() => s.move(a, 'project-missing', '', [a]), /移除/);
  s.move({ ...a, messages: [{ text: 'private body' }], secret: 'key', attachments: ['private file'] }, 'pinned', '', [a]);
  assert.doesNotMatch(f.values.get('one'), /private|secret|attachments/);
});
test('corrupt grouping storage cannot block history rendering or overwrite recoverable original data', () => {
  const f = fixture(); f.values.set('one', '{broken original');
  const s = f.create();
  assert.deepEqual(ids(s.view([a, b]).recent), ['a', 'b']);
  assert.throws(() => s.saveProject({ name: '不能覆盖原数据' }), /原数据已保留/);
  assert.equal(f.values.get('one'), '{broken original');
});
test('partial rename keeps stored runtime/task metadata; editing a removed project fails safely', () => {
  const s = fixture().create(), p = s.saveProject({ name: '旧项目' });
  s.move(a, p, '', [a]); s.remember([{ id: 'a', title: '重新命名' }]);
  assert.equal(s.view([]).projects[0].items[0].adapterId, 'codex');
  assert.deepEqual(Array.from(s.view([]).projects[0].items[0].taskIds), ['task-one']);
  s.removeProject(p);
  assert.throws(() => s.saveProject({ id: p, name: '不应复活' }), /已被移除/);
});
test('new-conversation placeholders stay visible until the real session id arrives', () => {
  const s = fixture().create();
  const pending = { localId: 'pending-one', title: '正在建立会话', pending: true, _uiKey: 'draft:pending-one' };
  const before = s.view([pending, a, b]).recent;
  assert.equal(before.length, 3); assert.equal(before[0].localId, 'pending-one');
  s.move(b, 'pinned', '', [pending, a, b]);
  assert.equal(s.get().recent.includes('undefined'), false);
  assert.equal(s.view([pending, a, b]).recent[0].localId, 'pending-one');
});
test('drag-reordered projects persist their order across restarts, rebuilds and new projects', () => {
  const f = fixture(), s = f.create();
  const first = s.saveProject({name: 'First'}), second = s.saveProject({name: 'Second'});
  const third = s.saveProject({name: 'Third'});
  s.reorderProjects([third, second, first]);
  assert.deepEqual(ids(s.get().projects), [third, second, first]);
  assert.deepEqual(ids(f.create().get().projects), [third, second, first]);
  const fourth = s.saveProject({name: 'Fourth'});
  assert.deepEqual(ids(s.get().projects), [third, second, first, fourth]);
  assert.deepEqual(ids(f.create().get().projects), [third, second, first, fourth]);
  s.saveProject({id: second, name: 'Second renamed'});
  assert.deepEqual(ids(s.get().projects), [third, second, first, fourth]);
  assert.deepEqual(ids(f.create().get().projects), [third, second, first, fourth]);
});
test('project sync does not revert a drag-reordered mixed project order', async () => {
  const f = fixture(), store = f.create(), remote = new Map();
  const local = store.saveProject({name: '本地项目'});
  store.fileChat('cloud-task:one', local, {id: 'cloud-task:one', taskId:'one', cloud:true, title: '会话'});
  const sync = f.api.projectSync({store, storage: f.storage, key: 'one', api: {
    conversationProjects: async () => ({items: [...remote.values()]}),
    saveConversationProject: async (key, body) => {
      const value = {...body, id: key, revision: body.revision + 1}; remote.set(key, value); return value;
    },
  }});
  await sync.run();
  remote.set('project-pc', {id: 'project-pc', name: 'PC项目', chatIds: ['cloud-task:two'], revision: 1});
  await sync.run();
  assert.deepEqual(ids(store.get().projects), [local, 'project-pc']);
  store.reorderProjects(['project-pc', local]);
  assert.deepEqual(ids(store.get().projects), ['project-pc', local]);
  remote.set(local, {...remote.get(local), name: '手机改名', revision: 2});
  await sync.run();
  assert.deepEqual(ids(store.get().projects), ['project-pc', local]);
  assert.deepEqual(ids(f.create().get().projects), ['project-pc', local]);
  assert.equal(store.get().projects.find(p => p.id === local).name, '手机改名');
});


for (const status of [200, 409, 'lost response']) {
  test(`desktop project move saves one batch and handles status ${status}`, async () => {
    const f = fixture(), source = 'project-source', target = 'project-target';
    const one = 'cloud-task:one', two = 'cloud-task:two';
    let rows = [
      {id: source, name: 'Source', revision: 1, chatIds: [one, two]},
      {id: target, name: 'Target', revision: 1, chatIds: []},
    ];
    const original = JSON.stringify(rows);
    let projects = rows.map(row => ({...row})), failure;
    const requests = [];
    const store = {
      get: () => ({projects}),
      applyRemoteProject: row => { projects = projects.map(old => old.id === row.id ? {...row} : old); },
      cloudProjectMembers: ids => Array.from(ids),
    };
    const sync = f.api.projectSync({store, storage: f.storage, key: 'one', error(e) { failure = e; }, api: {
      conversationProjects: async () => ({supportsEmptyProjects: true, directoryRevision: 'directory', items: rows}),
      saveConversationProject: async () => assert.fail('must not save individual projects'),
      saveConversationProjects: async (directoryRevision, edits) => {
        assert.equal(directoryRevision, 'directory');
        requests.push(JSON.parse(JSON.stringify(edits)));
        if (status === 409) throw Object.assign(Error('destination was edited'), {status});
        rows = Array.from(edits, edit => ({...edit, revision: edit.revision + 1}));
        if (status === 'lost response') throw Error('connection dropped after commit');
        return {items: rows};
      },
    }});
    await sync.run();
    const originalCheckpoint = f.storage.getItem('one:sync');
    projects = projects.map(row => ({...row, chatIds: row.id === source ? [two] : [one]}));
    await sync.run();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].map(({id, revision, chatIds}) => ({id, revision, chatIds})), [
      {id: source, revision: 1, chatIds: [two]}, {id: target, revision: 1, chatIds: [one]},
    ]);
    if (status === 409) {
      assert.equal(failure?.status, 409);
      assert.equal(JSON.stringify(rows), original);
      assert.equal(f.storage.getItem('one:sync'), originalCheckpoint);
    } else {
      if (status === 'lost response') {
        assert.match(String(failure), /connection dropped/);
        failure = undefined;
        await sync.run();
        assert.equal(requests.length, 1);
      }
      assert.equal(failure, undefined);
      assert.deepEqual(rows.map(row => row.chatIds), [[two], [one]]);
      assert.equal(JSON.parse(f.storage.getItem('one:sync'))[target].revision, 2);
    }
  });
}


test('refreshing a project in place keeps sidebar order across restart and deletion', () => {
  const f = fixture(), store = f.create();
  const first = store.saveProject({ name: 'First' }), middle = store.saveProject({ name: 'Middle' });
  const last = store.saveProject({ name: 'Last' });
  store.applyRemoteProject({ id: middle, name: 'Renamed', chatIds: ['cloud-task:one'] });
  const restored = f.create();
  assert.deepEqual(ids(restored.get().projects), [first, middle, last]);
  assert.equal(restored.get().projects[1].name, 'Renamed');
  restored.applyRemoteProject({ id: middle, deleted: true });
  restored.applyRemoteProject({ id: 'project-new', name: 'New', chatIds: [] });
  assert.deepEqual(ids(f.create().get().projects), [first, last, 'project-new']);
});


for (const status of [200, 409, 'lost response']) {
  test('desktop project move saves one batch and handles ' + status, async () => {
    const f = fixture(), source = 'project-source', target = 'project-target';
    const one = 'cloud-task:one', two = 'cloud-task:two', three = 'cloud-task:three';
    let rows = [
      {id: source, name: 'Source', revision: 1, chatIds: [one, two]},
      {id: target, name: 'Target', revision: 1, chatIds: [three]},
    ];
    const original = JSON.stringify(rows);
    let projects = rows.map(row => ({...row})), failure;
    const requests = [];
    const store = {
      get: () => ({projects}),
      applyRemoteProject: row => { projects = projects.map(old => old.id === row.id ? {...row} : old); },
      cloudProjectMembers: ids => Array.from(ids),
    };
    const sync = f.api.projectSync({store, storage: f.storage, key: 'one', error(e) { failure = e; }, api: {
      conversationProjects: async () => ({directoryRevision: 'directory', items: rows}),
      saveConversationProject: async () => assert.fail('must not save individual projects'),
      saveConversationProjects: async (directoryRevision, edits) => {
        assert.equal(directoryRevision, 'directory');
        requests.push(JSON.parse(JSON.stringify(edits)));
        if (status === 409) throw Object.assign(Error('destination was edited'), {status});
        rows = Array.from(edits, edit => ({...edit, revision: edit.revision + 1}));
        if (status === 'lost response') throw Error('connection dropped after commit');
        return {items: rows};
      },
    }});
    await sync.run();
    const originalCheckpoint = f.storage.getItem('one:sync');
    projects = projects.map(row => ({...row, chatIds: row.id === source ? [two] : [three, one]}));
    await sync.run();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].map(({id, revision, chatIds}) => ({id, revision, chatIds})), [
      {id: source, revision: 1, chatIds: [two]}, {id: target, revision: 1, chatIds: [three, one]},
    ]);
    if (status === 409) {
      assert.equal(failure?.status, 409);
      assert.equal(JSON.stringify(rows), original);
      assert.equal(f.storage.getItem('one:sync'), originalCheckpoint);
    } else {
      if (status === 'lost response') {
        assert.match(String(failure), /connection dropped/);
        failure = undefined;
        await sync.run();
        assert.equal(requests.length, 1);
      }
      assert.equal(failure, undefined);
      assert.deepEqual(rows.map(row => row.chatIds), [[two], [three, one]]);
      assert.equal(JSON.parse(f.storage.getItem('one:sync'))[target].revision, 2);
    }
  });
}

test('a stable remote project repaint cannot trigger another sync through remember', async () => {
  const f = fixture();
  let reads = 0, sync;
  const store = f.api.create({ storage: f.storage, key: 'one', onChange: () => { void sync.run(); } });
  const remote = { id: 'project-mobile', name: 'Mobile', revision: 1, chatIds: ['cloud-task:task-one'] };
  sync = f.api.projectSync({ store, storage: f.storage, key: 'one', current: () => reads < 4, api: {
    conversationProjects: async () => { reads++; return { items: [remote] }; },
    saveConversationProject: () => assert.fail('unchanged remote project'),
  }, changed: () => store.remember([]) });
  await sync.run();
  assert.equal(reads, 1);
  assert.equal(store.get().projects[0].id, remote.id);
});
