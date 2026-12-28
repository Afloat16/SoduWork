'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/workspace/workspace-sidebar-state.js'), 'utf8');
const hub = 'https://sidebar-fixture.invalid';
const key = user => 'soduwork_sidebar_v1:' + encodeURIComponent(JSON.stringify([hub, user]));
const localKey = 'soduwork_sidebar_device_v1:' + encodeURIComponent('profile-one');
const plain = value => JSON.parse(JSON.stringify(value));
function fixture(initial = {}) {
  const values = new Map(Object.entries(initial));
  let blocked = '', sequence = 0;
  const storage = { get length() { return values.size; }, key: index => [...values.keys()][index] || null,
    getItem: name => values.get(name) ?? null, removeItem: name => values.delete(name),
    setItem(name, value) { if (name === blocked) throw Error('quota'); values.set(name, value); } };
  const window = { crypto: { randomUUID: () => 'new-' + ++sequence } };
  vm.runInNewContext(source, { window, URL });
  const api = window.WorkspaceSidebarState;
  const open = user => api.create(api.accountOptions({ storage, api: {
    hubBase: () => hub, clientAuthSnapshot: () => ({ clientId: 'same-device', user: user ? { id: user } : null }),
  } }));
  const catalog = (items, rows = [], revision = 1, workspace = 'profile-one') =>
    api.setLocalHistory({ workspace, revision, items: items.map(item => typeof item === 'string' ? { id: item } : item) }, rows);
  return { api, values, storage, open, catalog, block: name => { blocked = name; } };
}
function saved({ local = 'native-a', remote = 'remote-a', project = 'project-a', name = 'Local A' } = {}) {
  return { version: 1, pins: [local, remote], recent: [],
    projects: [{ id: project, name, folders: ['C:/saved'], businessProjectId: 'private-business-' + remote,
      chatIds: [local, remote], createdAt: 10 }], archivedProjects: [],
    rows: [{ id: local, title: 'Saved ' + local, taskIds: ['private-task'] },
      { id: remote, title: 'SECRET ' + remote, cached: true, localReplica: true }],
    manualOrder: { recent: false, projects: { [project]: true } } };
}

test('legacy manual order is released independently in device and account storage by the next send', () => {
  const rows = Array.from('abcdef', (id, i) => ({ id, createdAt: 100 + i }));
  const previous = { version: 1, recent: ['a', 'b', 'c'], rows,
    projects: [{ id: 'project-one', name: 'One', chatIds: ['d', 'e', 'f'] }],
    manualOrder: { recent: true, projects: { 'project-one': true } } };
  const f = fixture({ [key('a')]: JSON.stringify(previous) });
  f.catalog(rows.map(row => ({ id: row.id, historyAliasIds: ['alias-' + row.id] })), rows);
  const order = user => {
    const view = f.open(user).view(rows);
    return [view.recent, view.projects[0].items].map(items => plain(items).map(row => row.id).join(''));
  };
  assert.deepEqual(order('a'), ['abc', 'def']);
  f.open('a').recordSend('alias-b', 200);
  assert.deepEqual(order('a'), ['bca', 'def']);
  f.open('a').recordSend('alias-e', 210);
  assert.deepEqual(order('a'), ['bca', 'efd']);
  for (const storageKey of [localKey, key('a')]) {
    const { manualOrder } = JSON.parse(f.values.get(storageKey));
    assert.equal(manualOrder.recent, false);
    assert.deepEqual(manualOrder.projects, {});
  }
  assert.deepEqual(order('b'), ['cba', 'fed'], 'send times are private to the sending account');
  assert.deepEqual(order('a'), ['bca', 'efd']);
});

test('verified device history merges local organization across A/B/A and keeps cloud metadata scoped', () => {
  const a = JSON.stringify(saved({ local: 'old-alias' }));
  const b = JSON.stringify(saved({ local: 'native-b', remote: 'remote-b', project: 'project-b', name: 'Local B' }));
  const f = fixture({ [key('a')]: a, [key('b')]: b });
  f.catalog([{ id: 'native-a', historyAliasIds: ['old-alias'] }, 'native-b']);
  const first = f.open('a'), other = f.open('b'), again = f.open('a');
  for (const store of [first, other, again]) {
    const value = plain(store.get());
    assert.deepEqual(value.pins.filter(id => id.startsWith('native')), ['native-a', 'native-b']);
    assert.deepEqual(value.projects.map(p => [p.id, p.chatIds.filter(id => id.startsWith('native'))]),
      [['project-a', ['native-a']], ['project-b', ['native-b']]]);
  }
  assert.deepEqual(plain(other.get().pins), ['native-a', 'native-b', 'remote-b']);
  assert.equal(other.get().rows.some(row => row.id === 'remote-a'), false);
  assert.equal(other.get().projects.find(p => p.id === 'project-a').businessProjectId, '');
  assert.equal(first.get().projects.find(p => p.id === 'project-a').businessProjectId, 'private-business-remote-a');
  assert.doesNotMatch(f.values.get(localKey), /SECRET|private-business|private-task|remote-a|remote-b/);
  assert.equal(f.values.get(key('a')), a, 'Discovery preserves the recoverable account snapshot');
  assert.equal(f.values.get(key('b')), b);
});

test('download origins migrate saved organization without becoming local identity or account authority', () => {
  const original = JSON.stringify(saved({ local: 'cloud-original' }));
  const f = fixture({ [key('a')]: original });
  f.catalog([{ id: 'downloaded-copy', originIds: ['cloud-original'], historyAliasIds: [] }],
    [{ id: 'downloaded-copy', title: 'Saved download' }]);
  const a = f.open('a'), b = f.open('b');
  assert.equal(f.api.localHistoryId('cloud-original'), '', 'Download origin is not a lifecycle alias');
  assert.deepEqual(plain(b.get().pins), ['downloaded-copy']);
  assert.deepEqual(plain(b.get().projects[0].chatIds), ['downloaded-copy']);
  assert.equal(b.get().rows[0].title, 'Saved download');
  assert.ok(a.get().pins.includes('cloud-original'), 'The current account keeps its independent original pin');
  assert.ok(a.get().projects[0].chatIds.includes('cloud-original'));
  assert.equal(f.values.get(key('a')), original, 'Migration does not rewrite the account snapshot');
  a.togglePin('cloud-original');
  assert.equal(a.get().pins.includes('cloud-original'), false);
  assert.deepEqual(plain(b.get().pins), ['downloaded-copy']);
  f.catalog([{ id: 'downloaded-copy', originIds: ['cloud-original'], deleted: true }], [], 2);
  assert.equal(f.api.localHistoryId('cloud-original'), '');
  assert.equal(a.get().projects[0].chatIds.includes('cloud-original'), true);
  assert.doesNotMatch(f.values.get(localKey), /cloud-original|private-business|private-task/);
});

test('device unpin, project removal and manual ordering survive restart without legacy resurrection', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved({ remote: '' })) });
  const rows = [{ id: 'native-a', title: 'A', createdAt: 10 }, { id: 'native-b', title: 'B', createdAt: 20 }];
  f.catalog(['native-a', 'native-b'], rows);
  const a = f.open('a'); a.togglePin('native-a'); a.removeProject('project-a');
  a.move(rows[0], 'recent', 'native-b', rows);
  for (const user of ['b', 'a', '']) {
    const value = f.open(user);
    assert.equal(value.get().pins.includes('native-a'), false);
    assert.equal(value.get().projects.some(p => p.id === 'project-a'), false);
    assert.deepEqual(plain(value.view(rows).recent).filter(r => r.id.startsWith('native')).map(r => r.id), ['native-a', 'native-b']);
  }
});

test('pinning one of several fresh local chats restores its manual recent position after reopening', () => {
  const f = fixture(), at = Date.parse('2026-12-09T10:00:00Z');
  const older = [{ id: 'native-old-a', createdAt: at - 2000 }, { id: 'native-old-b', createdAt: at - 1000 }];
  f.catalog(older.map(row => row.id), older);
  const store = f.open('a');
  store.move(older[0], 'recent', older[1].id, older);
  const fresh = [{ id: 'native-fresh-a', createdAt: at + 1000 }, { id: 'native-fresh-b', createdAt: at + 2000 }];
  const rows = [...fresh, ...older];
  f.catalog(rows.map(row => row.id), rows, 2);
  const ids = value => plain(value.view(rows).recent).map(row => row.id);
  const expected = ['native-fresh-b', 'native-fresh-a', 'native-old-a', 'native-old-b'];
  assert.deepEqual(ids(store), expected);
  store.togglePin(fresh[0].id, fresh[0], rows);
  assert.deepEqual(ids(store), expected.filter(id => id !== fresh[0].id));
  const reopened = f.open('a');
  reopened.togglePin(fresh[0].id, fresh[0], rows);
  assert.deepEqual(ids(reopened), expected);
  assert.deepEqual(ids(f.open('a')), expected);
  assert.deepEqual(ids(f.open('b')), expected, 'Native order belongs to the device, including after another account opens it');
});

test('saving pin return positions keeps mixed recent order and private cloud rows scoped to their account', () => {
  const at = Date.parse('2026-12-09T10:00:00Z');
  const older = [{ id: 'native-old', title: 'Local older', createdAt: at - 2000 },
    { id: 'cloud-live-old', title: 'Private older cloud', cloud: true, taskId: 'old-task', createdAt: at - 1000 }];
  const f = fixture({ [key('a')]: JSON.stringify({ version: 1, pins: [],
    recent: ['cloud-task:old-task', 'native-old'], rows: older, manualOrder: { recent: true } }) });
  f.catalog(['native-old'], older.slice(0, 1));
  const store = f.open('a');
  const fresh = [{ id: 'native-fresh', title: 'Local fresh', createdAt: at + 1000 },
    { id: 'cloud-live-fresh', title: 'Private fresh cloud', cloud: true, taskId: 'fresh-task', createdAt: at + 2000 }];
  const rows = [...fresh, ...older], localRows = rows.filter(row => row.id.startsWith('native-'));
  f.catalog(localRows.map(row => row.id), localRows, 2);
  const ids = value => plain(value.view(rows).recent).map(row => row.id);
  const expected = ['cloud-live-fresh', 'native-fresh', 'cloud-live-old', 'native-old'];
  assert.deepEqual(ids(store), expected);
  store.togglePin('native-fresh', fresh[0], rows);
  store.togglePin('native-fresh', fresh[0], rows);
  assert.deepEqual(ids(f.open('a')), expected);
  const account = JSON.parse(f.values.get(key('a')));
  assert.ok(account.recent.includes('cloud-task:old-task'), 'Preserve the stored cloud task identity behind its live display row');
  assert.equal(account.recent.includes('cloud-live-old'), false);
  assert.doesNotMatch(f.values.get(localKey), /cloud-live|cloud-task|Private .*cloud/);
  store.togglePin('cloud-live-fresh', fresh[1], rows);
  const other = f.open('b'), otherView = plain(other.view(localRows));
  assert.deepEqual(otherView.recent.map(row => row.id), ['native-fresh', 'native-old']);
  assert.deepEqual(otherView.pinned, []);
  assert.equal(other.get().rows.some(row => row.id.startsWith('cloud-')), false);
  assert.equal(f.open('a').get().pins.includes('cloud-live-fresh'), true);
  store.togglePin('cloud-live-fresh', fresh[1], rows);
  assert.deepEqual(ids(f.open('a')), expected);
});

test('pinning through a cloud display alias preserves the original recent source identity', () => {
  const at = Date.parse('2026-12-09T10:00:00Z');
  const cloud = { id: 'cloud-live', title: 'Private cloud', cloud: true, taskId: 'shared-task', createdAt: at };
  const native = { id: 'native-old', createdAt: at - 1000 }, rows = [cloud, native];
  const f = fixture({ [key('a')]: JSON.stringify({ version: 1, pins: [],
    recent: ['cloud-task:shared-task', native.id], rows, manualOrder: { recent: true } }) });
  f.catalog([native.id], [native]);
  const store = f.open('a');
  store.view(rows);
  store.togglePin(cloud.id, cloud, rows);
  f.open('a').togglePin(cloud.id, cloud, rows);
  assert.deepEqual(plain(f.open('a').view(rows).recent).map(row => row.id), [cloud.id, native.id]);
  const account = JSON.parse(f.values.get(key('a')));
  assert.deepEqual(account.recent, ['cloud-task:shared-task', native.id]);
  assert.doesNotMatch(f.values.get(localKey), /cloud-live|cloud-task|Private cloud/);
});

test('native aliases keep one saved return position when a pinned fresh chat joins its public identity', () => {
  const at = Date.parse('2026-12-09T10:00:00Z'), f = fixture();
  const older = [{ id: 'native-old-a', createdAt: at - 2000 }, { id: 'native-old-b', createdAt: at - 1000 }];
  f.catalog(older.map(row => row.id), older);
  const store = f.open('a');
  store.move(older[0], 'recent', older[1].id, older);
  const child = { id: 'runtime-child', title: 'New local chat', createdAt: at + 1000 };
  f.catalog([...older.map(row => row.id), child.id], [child, ...older], 2);
  store.view([child, ...older]);
  store.togglePin(child.id, child, [child, ...older]);
  const parent = { ...child, id: 'public-parent' };
  f.catalog([...older.map(row => row.id), { id: child.id, deleted: true },
    { id: parent.id, historyAliasIds: [child.id] }], [parent, ...older], 3);
  const reopened = f.open('a');
  reopened.view([parent, ...older]);
  reopened.togglePin(parent.id, parent, [parent, ...older]);
  assert.deepEqual(plain(f.open('a').view([parent, ...older]).recent).map(row => row.id),
    [parent.id, ...older.map(row => row.id)]);
  const device = JSON.parse(f.values.get(localKey));
  assert.equal(device.recent.filter(id => id === parent.id).length, 1);
  assert.equal(device.recent.includes(child.id), false);
  assert.equal(device.pins.includes(child.id), false);
});

test('failure while saving a pin return position rolls back both account and device layouts', () => {
  const at = Date.parse('2026-12-09T10:00:00Z'), f = fixture();
  const older = [{ id: 'native-old-a', createdAt: at - 2000 }, { id: 'native-old-b', createdAt: at - 1000 }];
  f.catalog(older.map(row => row.id), older);
  const store = f.open('a');
  store.move(older[0], 'recent', older[1].id, older);
  const fresh = { id: 'native-fresh', createdAt: at + 1000 }, rows = [fresh, ...older];
  f.catalog(rows.map(row => row.id), rows, 2);
  const expected = plain(store.view(rows).recent).map(row => row.id);
  const before = [...f.values.entries()];
  f.block(localKey);
  assert.throws(() => store.togglePin(fresh.id, fresh, rows), /quota/);
  assert.deepEqual([...f.values.entries()], before);
  f.block('');
  assert.deepEqual(plain(f.open('a').view(rows).recent).map(row => row.id), expected);
  assert.equal(f.open('a').get().pins.includes(fresh.id), false);
  store.togglePin(fresh.id, fresh, rows);
  const pinned = [...f.values.entries()];
  f.block(localKey);
  assert.throws(() => store.togglePin(fresh.id, fresh, rows), /quota/);
  assert.deepEqual([...f.values.entries()], pinned);
  f.block('');
  const reopened = f.open('a');
  assert.equal(reopened.get().pins.includes(fresh.id), true);
  reopened.togglePin(fresh.id, fresh, rows);
  assert.deepEqual(plain(f.open('a').view(rows).recent).map(row => row.id), expected);
});

test('order-only fresh slots survive catalog refresh and restart without blocking delayed project association', () => {
  const at = Date.parse('2026-12-09T10:00:00Z'), f = fixture();
  const older = [{ id: 'native-old-a', createdAt: at - 2000 }, { id: 'native-old-b', createdAt: at - 1000 }];
  f.catalog(older.map(row => row.id), older);
  const store = f.open('a'), project = store.saveProject({ name: 'Delayed project' });
  store.move(older[0], 'recent', older[1].id, older);
  const pinned = { id: 'native-pin-target', createdAt: at + 1000 };
  const pending = { id: 'native-awaiting-project', title: 'Before catalog refresh', createdAt: at + 2000 };
  const cloud = { id: 'cloud-private-fresh', title: 'Private account-only cloud', cloud: true,
    taskId: 'private-task', createdAt: at + 3000 };
  const rows = [cloud, pending, pinned, ...older], localRows = [pending, pinned, ...older];
  f.catalog(localRows.map(row => row.id), localRows, 2);
  store.view(rows);
  store.togglePin(pinned.id, pinned, rows);
  assert.equal(store.get().rows.find(row => row.id === pending.id).sidebarOrderOnly, true);
  assert.equal(store.view(rows).hasPlacement(pending.id), false, 'Saving a return slot is not an explicit membership decision');
  const updated = { ...pending, title: 'Fresh catalog title' }, refreshed = [updated, pinned, ...older];
  f.catalog(refreshed.map(row => row.id), refreshed, 3);
  const reopened = f.open('a'), savedRow = reopened.get().rows.find(row => row.id === pending.id);
  assert.equal(savedRow.sidebarOrderOnly, true);
  assert.equal(savedRow.title, updated.title, 'Only the layout marker survives; current catalog metadata remains authoritative');
  const other = f.open('b');
  assert.equal(other.get().rows.find(row => row.id === pending.id).sidebarOrderOnly, true);
  assert.equal(other.get().rows.some(row => row.id === cloud.id), false);
  assert.doesNotMatch(f.values.get(localKey), /cloud-private|Private account-only|private-task/);
  assert.equal(reopened.fileChat(pending.id, project, { id: pending.id }, { ifUnassigned: true }), true);
  const final = f.open('a').view([cloud, ...refreshed]);
  assert.deepEqual(plain(final.projects.find(row => row.id === project).items).map(row => row.id), [pending.id]);
  assert.equal(final.recent.some(row => row.id === pending.id), false);
  assert.equal(reopened.fileChat(pinned.id, project, pinned, { ifUnassigned: true }), true);
  assert.equal(f.open('a').get().projects.find(row => row.id === project).chatIds.includes(pinned.id), false,
    'The actual pin target still outranks a delayed project receipt');
});

test('an explicit recent move clears an order-only native slot and still outranks a delayed project receipt', () => {
  const at = Date.parse('2026-12-09T10:00:00Z'), f = fixture();
  const older = [{ id: 'native-old-a', createdAt: at - 2000 }, { id: 'native-old-b', createdAt: at - 1000 }];
  f.catalog(older.map(row => row.id), older);
  const store = f.open('a'), project = store.saveProject({ name: 'Delayed destination' });
  store.move(older[0], 'recent', older[1].id, older);
  const pinned = { id: 'native-pin-target', createdAt: at + 1000 };
  const pending = { id: 'native-awaiting-project', createdAt: at + 2000 }, rows = [pending, pinned, ...older];
  f.catalog(rows.map(row => row.id), rows, 2);
  store.togglePin(pinned.id, pinned, rows);
  assert.equal(store.get().rows.find(row => row.id === pending.id).sidebarOrderOnly, true);
  store.move(pending, 'recent', older[1].id, rows);
  assert.notEqual(store.get().rows.find(row => row.id === pending.id).sidebarOrderOnly, true);
  f.catalog(rows.map(row => row.id), rows, 3);
  const reopened = f.open('a');
  assert.equal(reopened.view(rows).hasPlacement(pending.id), true);
  assert.equal(reopened.fileChat(pending.id, project, pending, { ifUnassigned: true }), true);
  const view = f.open('a').view(rows);
  assert.deepEqual(plain(view.projects.find(row => row.id === project).items), []);
  assert.deepEqual(plain(view.recent).map(row => row.id), [older[0].id, pending.id, older[1].id]);
});

test('stored order-only native history sorts by creation time while actual manual anchors keep their order', () => {
  const at = Date.parse('2026-12-10T10:00:00Z');
  const automatic = [{ id: 'native-one', createdAt: at + 1000 }, { id: 'native-two', createdAt: at + 3000 },
    { id: 'native-three', createdAt: at + 2000 }];
  const anchors = [{ id: 'native-anchor-a', createdAt: at + 9000 }, { id: 'native-anchor-b', createdAt: at + 10000 }];
  const rows = [...automatic, ...anchors];
  const f = fixture({ [key('a')]: JSON.stringify({ version: 1, pins: [], recent: rows.map(row => row.id),
    rows: [...automatic.map(row => ({ ...row, sidebarOrderOnly: true })), ...anchors], manualOrder: { recent: true } }) });
  f.catalog(rows.map(row => row.id), rows);
  const expected = ['native-two', 'native-three', 'native-one', 'native-anchor-a', 'native-anchor-b'];
  for (const user of ['a', 'b', 'a']) assert.deepEqual(plain(f.open(user).view(rows).recent).map(row => row.id), expected);
  assert.equal(f.open('a').view(rows).hasPlacement('native-one'), false);
  assert.equal(f.open('a').view(rows).hasPlacement('native-anchor-a'), true);
});

test('late-loaded native history joins the middle of automatic dates after another row was pinned', () => {
  const at = Date.parse('2026-12-10T10:00:00Z');
  const anchors = [{ id: 'native-anchor-a', createdAt: at - 2000 }, { id: 'native-anchor-b', createdAt: at - 1000 }];
  const automatic = [{ id: 'native-old', createdAt: at + 1000 }, { id: 'native-late', createdAt: at + 2000 },
    { id: 'native-new', createdAt: at + 3000 }];
  const initial = [automatic[0], automatic[2], ...anchors], all = [...automatic, ...anchors];
  const f = fixture({ [key('a')]: JSON.stringify({ version: 1, pins: [], recent: anchors.map(row => row.id),
    rows: anchors, manualOrder: { recent: true } }) });
  f.catalog(all.map(row => row.id), initial);
  const store = f.open('a'); store.view(initial);
  store.togglePin(automatic[0].id, automatic[0], initial);
  store.togglePin(automatic[0].id, automatic[0], initial);
  f.catalog(all.map(row => row.id), all, 2);
  assert.deepEqual(plain(f.open('a').view(all).recent).map(row => row.id),
    ['native-new', 'native-late', 'native-old', 'native-anchor-a', 'native-anchor-b']);
});

test('implicit native references do not become private account anchors across account changes', () => {
  const at = Date.parse('2026-12-10T10:00:00Z');
  const native = [{ id: 'native-one', createdAt: at + 1000 }, { id: 'native-two', createdAt: at + 2000 },
    { id: 'native-three', createdAt: at + 3000 }, { id: 'native-manual', createdAt: at - 1000 }];
  const cloudA = [{ id: 'cloud-a-one', title: 'PRIVATE A ONE', cloud: true, taskId: 'a-one', createdAt: at + 1500 },
    { id: 'cloud-a-two', title: 'PRIVATE A TWO', cloud: true, taskId: 'a-two', createdAt: at + 2500 },
    { id: 'cloud-a-manual', title: 'PRIVATE A MANUAL', cloud: true, taskId: 'a-manual', createdAt: at - 2000 }];
  const cloudB = { id: 'cloud-b', title: 'PRIVATE B', cloud: true, taskId: 'b', createdAt: at + 2200 };
  const savedA = { version: 1, pins: [], manualOrder: { recent: true },
    recent: [native[0].id, cloudA[0].id, native[1].id, cloudA[1].id, native[2].id, native[3].id, cloudA[2].id],
    rows: [...native.slice(0, 3), ...cloudA.slice(0, 2)].map(row => ({ ...row, sidebarOrderOnly: true }))
      .concat([native[3], cloudA[2]]) };
  const savedB = { version: 1, pins: [], manualOrder: { recent: true },
    recent: [native[2].id, cloudB.id, native[0].id, native[1].id, native[3].id],
    rows: [{ ...cloudB, sidebarOrderOnly: true }] };
  const f = fixture({ [key('a')]: JSON.stringify(savedA), [key('b')]: JSON.stringify(savedB) });
  f.catalog(native.map(row => row.id), native);
  const rowsA = [...native, ...cloudA], rowsB = [...native, cloudB];
  const expectedA = ['native-three', 'cloud-a-two', 'native-two', 'cloud-a-one', 'native-one', 'native-manual', 'cloud-a-manual'];
  const expectedB = ['native-three', 'cloud-b', 'native-two', 'native-one', 'native-manual'];
  assert.deepEqual(plain(f.open('a').view(rowsA).recent).map(row => row.id), expectedA);
  const other = f.open('b');
  assert.deepEqual(plain(other.view(rowsB).recent).map(row => row.id), expectedB);
  other.togglePin(native[1].id, native[1], rowsB);
  other.togglePin(native[1].id, native[1], rowsB);
  assert.deepEqual(plain(f.open('a').view(rowsA).recent).map(row => row.id), expectedA);
  assert.deepEqual(plain(f.open('b').view(rowsB).recent).map(row => row.id), expectedB);
  assert.equal(f.open('b').get().rows.some(row => row.id.startsWith('cloud-a')), false);
  assert.equal(f.open('a').get().rows.some(row => row.id === cloudB.id), false);
  assert.doesNotMatch(f.values.get(localKey), /cloud-a|cloud-b|PRIVATE/);
});

test('pin choice preserves automatic dates after restart while still overriding delayed project receipts', () => {
  const at = Date.parse('2026-12-10T10:00:00Z');
  const anchor = { id: 'native-manual', createdAt: at - 1000 };
  const automatic = [{ id: 'native-old', createdAt: at + 1000 }, { id: 'native-middle', createdAt: at + 2000 },
    { id: 'native-new', createdAt: at + 3000 }];
  const rows = [...automatic, anchor];
  const f = fixture({ [key('a')]: JSON.stringify({ version: 1, pins: [], recent: [anchor.id], rows: [anchor],
    manualOrder: { recent: true } }) });
  f.catalog(rows.map(row => row.id), rows);
  const store = f.open('a'), project = store.saveProject({ name: 'Late receipt' });
  store.togglePin(automatic[1].id, automatic[1], rows);
  const pinned = f.open('a');
  pinned.view(rows); pinned.togglePin(automatic[1].id, automatic[1], rows);
  // Later delivery does not make a conversation with an intermediate creation date the newest.
  const between = { id: 'native-between', createdAt: at + 2500 }, all = [between, ...rows];
  f.catalog(all.map(row => row.id), all, 2);
  const reopened = f.open('a');
  assert.deepEqual(plain(reopened.view(all).recent).map(row => row.id),
    ['native-new', 'native-between', 'native-middle', 'native-old', 'native-manual']);
  assert.equal(reopened.view(all).hasPlacement(automatic[1].id), true, 'Pin is an explicit membership choice even when its date stays automatic');
  assert.equal(reopened.fileChat(automatic[1].id, project, automatic[1], { ifUnassigned: true }), true);
  assert.equal(f.open('a').get().projects.find(row => row.id === project).chatIds.includes(automatic[1].id), false);
});

for (const section of ['recent', 'pinned', 'project']) {
  test('mixed ' + section + ' drag order survives reopening without sharing account rows', () => {
    const f = fixture();
    const rows = [{ id: 'native-a', title: 'Local', createdAt: 20 },
      { id: 'remote-a', title: 'Private A', createdAt: 10 }];
    f.catalog(['native-a'], rows.slice(0, 1));
    const a = f.open('a');
    let target = section;
    if (section === 'pinned') rows.forEach(row => a.togglePin(row.id, row));
    if (section === 'project') {
      target = a.saveProject({ name: 'Mixed project' });
      rows.forEach(row => a.fileChat(row.id, target, row));
    }
    const ids = store => {
      const view = store.view(rows);
      return plain(section === 'project' ? view.projects.find(p => p.id === target).items : view[section]).map(row => row.id);
    };
    a.move(rows[1], target, rows[0].id, rows);
    assert.deepEqual(ids(a), ['remote-a', 'native-a']);
    assert.deepEqual(ids(f.open('a')), ['remote-a', 'native-a']);
    const b = f.open('b');
    assert.equal(b.get().rows.some(row => row.id === 'remote-a'), false);
    assert.doesNotMatch(f.values.get(localKey), /remote-a|Private A/);
    assert.deepEqual(ids(f.open('a')), ['remote-a', 'native-a']);
    if (section === 'project') {
      a.archiveProject(target); a.restoreProject(target);
      assert.deepEqual(ids(f.open('a')), ['remote-a', 'native-a']);
      assert.deepEqual(plain(a.getAccount().projects.find(p => p.id === target).chatIds), ['remote-a', 'native-a']);
    }
  });
}

test('private order anchors obey current device order and canonical aliases without reviving removed membership', () => {
  const f = fixture();
  let rows = [{ id: 'native-a', createdAt: 40 }, { id: 'native-b', createdAt: 30 },
    { id: 'remote-a', title: 'Private A', createdAt: 20 }, { id: 'remote-b', createdAt: 10 }];
  f.catalog(['native-a', 'native-b'], rows.slice(0, 2));
  const a = f.open('a');
  a.move(rows[2], 'recent', 'native-a', rows);
  a.move(rows[3], 'recent', 'native-b', rows);
  const ids = store => plain(store.view(rows).recent).map(row => row.id);
  assert.deepEqual(ids(a), ['remote-a', 'native-a', 'remote-b', 'native-b']);
  const b = f.open('b'); b.move(rows[1], 'recent', 'native-a', rows.slice(0, 2));
  assert.deepEqual(ids(f.open('a')).filter(id => id.startsWith('native')), ['native-b', 'native-a']);
  assert.deepEqual(ids(f.open('a')).filter(id => id.startsWith('remote')), ['remote-a', 'remote-b']);
  f.catalog([{ id: 'native-a', deleted: true }, { id: 'canonical-a', historyAliasIds: ['native-a'] }, 'native-b'],
    [{ ...rows[0], id: 'canonical-a' }, rows[1]], 2);
  rows = [{ ...rows[0], id: 'canonical-a' }, ...rows.slice(1)];
  const reopened = f.open('a');
  assert.equal(ids(reopened).includes('native-a'), false);
  assert.deepEqual(ids(reopened).filter(id => !id.startsWith('remote')), ['native-b', 'canonical-a']);
  reopened.togglePin('canonical-a', rows[0]);
  f.open('b').togglePin('canonical-a');
  assert.equal(f.open('a').get().pins.includes('canonical-a'), false, 'A stale private anchor cannot restore a removed device pin');
  assert.doesNotMatch(f.values.get(localKey), /remote-a|remote-b|Private A/);
});

test('all legacy account keys migrate only exact validated IDs and preserve archived membership', () => {
  const old = 'soduwork_sidebar_projects_v1:' + encodeURIComponent('soduwork_tasks_v5@' +
    [hub, 'previous-device', 'a'].map(encodeURIComponent).join('@'));
  const value = saved(); value.archivedProjects.push({ id: 'project-archived', name: 'Archived local', chatIds: ['archived-local', 'hidden-remote'] });
  value.rows.push({ id: 'archived-local', title: 'Archived' }, { id: 'hidden-remote', title: 'SECRET archived' });
  const before = JSON.stringify(value), f = fixture({ [old]: before });
  f.catalog(['native-a', { id: 'archived-local', archived: true }]);
  const state = f.open('b').get();
  assert.deepEqual(plain(state.archivedProjects[0].chatIds), ['archived-local']);
  assert.equal(state.rows.some(row => row.id === 'archived-local'), false);
  assert.equal(f.values.get(old), before);
  assert.doesNotMatch(f.values.get(localKey), /SECRET|hidden-remote|remote-a/);
});

test('a complete large catalog migrates pinned records outside the first fifty rows', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved({ local: 'native-1200' })) });
  const items = Array.from({ length: 2000 }, (_, i) => 'native-' + i);
  const rows = items.slice(0, 50).map(id => ({ id, title: id }));
  f.catalog(items, rows);
  const value = f.open('b');
  assert.equal(value.get().pins.includes('native-1200'), true);
  assert.equal(value.view(rows).pinned.find(row => row.id === 'native-1200').title, 'Saved native-1200');
  assert.equal(JSON.parse(f.values.get(localKey)).migratedIds.length, 2000);
  const bytes = f.values.get(localKey);
  for (let i = 0; i < 30; i++) value.view(rows);
  assert.equal(f.values.get(localKey), bytes, 'Read-only paints do not repeatedly rewrite or migrate the catalog');
});

test('account project synchronization exports only the original account bindings', async () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved()) });
  f.catalog(['native-a']);
  const a = f.open('a'), b = f.open('b');
  assert.equal(a.getAccount().projects.some(p => p.id === 'project-a'), true);
  assert.equal(b.getAccount().projects.some(p => p.id === 'project-a'), false);
  const writes = [];
  await f.api.projectSync({ store: b, storage: f.storage, key: key('b'), api: {
    conversationProjects: async () => ({ items: [] }),
    saveConversationProject: async (id, body) => { writes.push({ id, body }); return { revision: 1 }; },
  } }).run();
  assert.deepEqual(writes, []);
  b.saveProject({ id: 'project-a', name: 'Renamed locally' });
  assert.equal(f.open('a').get().projects[0].name, 'Renamed locally');
  assert.equal(f.open('b').getAccount().projects.length, 0);
});

test('cloud-only project synchronization retains native members through remote edits, deletion and restart', async () => {
  const f = fixture();
  f.catalog(['native-a']);
  const store = f.open('a'), id = store.saveProject({ name: 'Mixed', folders: ['/local/work'] });
  store.fileChat('native-a', id, { id: 'native-a', title: 'Private local title' });
  store.fileChat('cloud-live', id, { id: 'cloud-live', title: 'Cloud', cloud: true, taskId: 'shared-task' });
  let remote = [], writes = [];
  const sync = f.api.projectSync({ store, storage: f.storage, key: key('a'), error: error => { throw error; }, api: {
    conversationProjects: async () => ({ items: remote }),
    saveConversationProject: async (projectId, body) => {
      writes.push(plain(body));
      const row = { ...body, id: projectId, revision: body.revision + 1 }; remote = [row]; return row;
    },
  } });
  await sync.run();
  assert.deepEqual(writes[0].chatIds, ['cloud-task:shared-task']);
  assert.doesNotMatch(JSON.stringify(writes), /native-a|Private local title|local\/work/);
  remote = [{ ...remote[0], name: 'Shared rename', revision: 2 }];
  await sync.run();
  assert.deepEqual(plain(f.open('a').get().projects[0].chatIds), ['native-a', 'cloud-task:shared-task']);
  remote = [{ ...remote[0], deleted: true, chatIds: [], revision: 3 }];
  await sync.run(); await sync.run();
  const retained = f.open('a').get().projects.find(project => project.id === id);
  assert.deepEqual(plain(retained.chatIds), ['native-a']);
  assert.deepEqual(plain(retained.folders), ['/local/work']);
  assert.equal(writes.length, 1, 'A remote deletion cannot republish a device-only group');
});

test('local project names and legacy device references never leave the desktop', async () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved()) });
  f.catalog(['native-a']);
  const store = f.open('a'), writes = [];
  store.fileChat('account:foreign', 'project-a', { id: 'account:foreign' });
  store.fileChat('member:encoded-device', 'project-a', { id: 'member:encoded-device' });
  store.fileChat('cloud-sync-fake', 'project-a', { id: 'cloud-sync-fake', taskId: 'local-requirement' });
  store.fileChat('cached-cloud', 'project-a', { id: 'cached-cloud', cloud: true, cached: true, taskId: 'cache-task' });
  const before = plain(store.get().projects);
  f.storage.setItem(key('a') + ':sync', JSON.stringify({ 'project-a': {
    revision: 4, name: 'Local A', hash: JSON.stringify({ name: 'Local A', chatIds: before[0].chatIds, deleted: false }),
  } }));
  await f.api.projectSync({ store, storage: f.storage, key: key('a'), error: error => { throw error; }, api: {
    conversationProjects: async () => ({ items: [] }),
    saveConversationProject: async (id, body) => { writes.push({ id, body }); return { revision: 5 }; },
  } }).run();
  assert.deepEqual(writes, []);
  assert.deepEqual(plain(store.get().projects), before);
});

test('a new device imports cloud members without deleting unseen membership or importing native locators', async () => {
  const f = fixture(), store = f.open('a');
  f.catalog(['native-a']);
  const id = store.saveProject({ name: 'Local name' });
  store.fileChat('native-a', id, { id: 'native-a' });
  const writes = [];
  await f.api.projectSync({ store, storage: f.storage, key: key('a'), error: error => { throw error; }, api: {
    conversationProjects: async () => ({ items: [{ id, name: 'Shared name', revision: 6,
      chatIds: ['cloud-task:remote-task', 'account:foreign', 'member:foreign', 'foreign-native'] }] }),
    saveConversationProject: async (id, body) => { writes.push({ id, body }); return { revision: 7 }; },
  } }).run();
  assert.deepEqual(writes, []);
  assert.deepEqual(plain(store.get().projects.find(project => project.id === id).chatIds),
    ['native-a', 'cloud-task:remote-task']);
});

test('retired same-device requirement views stay out of recent, pins and projects even when old rows arrive again', () => {
  const ids = ['a', 'b', 'c'].map(c => 'rq-view-' + c.repeat(64));
  const rows = ids.map(id => ({id, title:'Other account requirement'}));
  const original = JSON.stringify({ version:1, pins:[ids[0]], recent:[ids[1]],
    projects:[{id:'project-old', name:'Old project', chatIds:[ids[2]]}], archivedProjects:[], rows });
  const f = fixture({[key('a')]:original}), store = f.open('a');
  const check = () => {
    const view = store.view(rows);
    assert.deepEqual(plain([...view.recent, ...view.pinned, ...view.projects.flatMap(p => p.items)]), []);
  };
  check();
  f.catalog(ids, rows, 1);
  check();
  f.catalog([], [], 2);
  check();
});

test('retired account snapshots never flash before discovery or return through pins and project caches', () => {
  const retired = [
    { id: 'acct-old-pinned', title: 'Private other PC pin', adapterId: 'account-sync' },
    { id: 'copy-old-project', title: 'Private other PC project', adapterId: 'account-sync' },
    { id: 'acct-old-recent', title: 'Private other PC recent' },
  ];
  const native = { id: 'native-offline', title: 'Native offline archive', adapterId: 'pi' };
  const cloud = { id: 'cloud-sync-retained', title: 'Cloud retained', cloud: true, taskId: 'cloud-task' };
  const original = JSON.stringify({ version: 1, pins: [retired[0].id, native.id, cloud.id],
    recent: [retired[2].id], projects: [{ id: 'project-retained', name: 'Local group', chatIds: [retired[1].id] }],
    archivedProjects: [], rows: [...retired, native, cloud] });
  const f = fixture({ [key('a')]: original });
  const visible = store => { const view = store.view([]); return plain([
    ...view.pinned, ...view.recent, ...view.projects.flatMap(project => project.items),
  ]).map(row => row.id); };
  const store = f.open('a');
  assert.deepEqual(visible(store), [native.id, cloud.id], 'Discovery has not started; account titles must stay hidden');
  f.catalog([], [], 1);
  assert.deepEqual(visible(store), [cloud.id], 'Pins and project snapshots cannot reintroduce an absent native ID');
  assert.deepEqual(visible(f.open('a')), [cloud.id], 'Reload cannot restore filtered snapshots');
  assert.equal(f.values.get(key('a')), original, 'Display filtering preserves all stored history metadata');
  const imported = { ...retired[1], title: 'Explicitly imported copy' };
  f.catalog([imported.id], [imported], 2);
  assert.ok(visible(store).includes(imported.id), 'An authorized explicit import remains available');
  f.api.clearLocalHistory();
  assert.equal(visible(store).some(id => retired.some(row => row.id === id)), false,
    'Account-scope reset hides old titles immediately, before the next index arrives');
  assert.equal(f.values.get(key('a')), original);
});

test('remote updates preserve device project order after the local catalog is loaded', () => {
  const initial = saved();
  initial.projects.push(...saved({ project: 'project-b', local: 'native-b', remote: 'remote-b' }).projects);
  const f = fixture({ [key('a')]: JSON.stringify(initial) });
  f.catalog(['native-a', 'native-b']);
  const store = f.open('a');
  const order = () => plain(f.open('a').get().projects.map(row => row.id));
  assert.deepEqual(order(), ['project-a', 'project-b']);
  store.applyRemoteProject({ id: 'project-a', name: 'Updated', chatIds: ['native-a', 'remote-c'] });
  assert.deepEqual(order(), ['project-a', 'project-b']);
  assert.equal(f.open('a').get().projects[0].name, 'Updated');
});

test('a matching project ID in another account cannot rename or empty the device group', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved()) }); f.catalog(['native-a']);
  const a = f.open('a'), b = f.open('b');
  b.applyRemoteProject({ id: 'project-a', name: 'B private remote name', chatIds: ['remote-b'] });
  assert.equal(a.get().projects[0].name, 'Local A');
  assert.deepEqual(plain(a.get().projects[0].chatIds), ['native-a', 'remote-a']);
  assert.equal(b.getAccount().projects[0].name, 'B private remote name');
  b.applyRemoteProject({ id: 'project-b', name: 'Other B remote group', chatIds: ['remote-b-two'] });
  assert.equal(a.get().projects[0].name, 'Local A');
  assert.deepEqual(plain(JSON.parse(f.values.get(localKey)).projectOwners['project-a']), [key('a')]);
  b.applyRemoteProject({ id: 'project-a', name: 'Deleted B project', deleted: true });
  assert.deepEqual(plain(a.get().projects[0].chatIds), ['native-a', 'remote-a']);
  assert.doesNotMatch(f.values.get(localKey), /B private|Other B remote|remote-b/);
});

test('cross-account archive and restore retain the original account application and business associations', () => {
  const value = saved(); Object.assign(value.projects[0], { appId: 'local:owned-app', lastChatId: 'native-a' });
  const f = fixture({ [key('a')]: JSON.stringify(value) }); f.catalog(['native-a']);
  const a = f.open('a'), b = f.open('b');
  b.archiveProject('project-a');
  assert.equal(a.get().archivedProjects[0].businessProjectId, 'private-business-remote-a');
  assert.equal(a.get().archivedProjects[0].appId, 'local:owned-app');
  b.restoreProject('project-a');
  assert.equal(a.get().projects[0].businessProjectId, 'private-business-remote-a');
  assert.equal(a.get().projects[0].appId, 'local:owned-app');
  assert.equal(b.get().projects[0].businessProjectId, '');
  assert.equal(b.get().projects[0].appId, undefined);
});

test('local organization remains writable without an authenticated account', () => {
  const f = fixture(); f.catalog(['native-a'], [{ id: 'native-a', title: 'Local offline' }]);
  const store = f.open(''); store.togglePin('native-a', { id: 'native-a', title: 'Local offline' });
  assert.deepEqual(plain(f.open('b').get().pins), ['native-a']);
  assert.equal(f.open('').getAccount().projects.length, 0);
});

test('catalog identity and alias validation cannot promote arbitrary renderer cache flags', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved()) });
  assert.equal(f.api.setLocalHistory({ workspace: 'profile-one', revision: 1 }), false);
  assert.deepEqual(plain(f.open('b').get().pins), []);
  f.catalog([{ id: 'one', historyAliasIds: ['ambiguous'] }, { id: 'two', historyAliasIds: ['ambiguous'] }]);
  assert.equal(f.api.setLocalHistory({ workspace: 'other-profile', revision: 1 }, [{ id: 'remote-a' }]), false);
  assert.deepEqual(plain(f.open('b').get().pins), []);
  assert.doesNotMatch(f.values.get(localKey), /SECRET|remote-a/);
});

test('an actual native join migrates retired-child pins and groups to the live public identity', t => {
  const os = require('node:os'), { create } = require('../main/conversation/replica-store.cjs');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-sidebar-join-'));
  const store = create(path.join(folder, 'history.sqlite'));
  t.after(() => { store.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  store.register([{ id: 'public-parent', title: 'Public local title', at: 2 }, { id: 'runtime-child', title: 'Child title', at: 1 }]);
  store.join('public-parent', ['runtime-child']);
  const catalog = store.catalog(), page = store.page();
  assert.equal(catalog.items.find(row => row.id === 'runtime-child').deleted, true);
  assert.ok(catalog.items.find(row => row.id === 'public-parent').historyAliasIds.includes('runtime-child'));
  const f = fixture({ [key('a')]: JSON.stringify(saved({ local: 'runtime-child' })) });
  assert.equal(f.api.setLocalHistory(catalog, page.chats), true);
  const state = f.open('b');
  assert.deepEqual(plain(state.get().pins), ['public-parent']);
  assert.deepEqual(plain(state.get().projects[0].chatIds), ['public-parent']);
  assert.equal(state.view([]).pinned[0].title, 'Public local title');
  assert.equal(f.api.localHistoryId('runtime-child'), 'public-parent');
  const origin = state.get().projects[0].id;
  const destination = state.saveProject({ name: 'Moved after joining' });
  const parent = page.chats.find(row => row.id === 'public-parent');
  state.move(parent, destination, '', page.chats);
  const reopened = f.open('b');
  assert.equal(reopened.view(page.chats).hasPlacement('runtime-child'), true);
  assert.equal(reopened.fileChat('runtime-child', origin, { id: 'runtime-child', title: 'First send' },
    { ifUnassigned: true }), true);
  assert.deepEqual(plain(reopened.get().projects.find(row => row.id === origin).chatIds), []);
  assert.deepEqual(plain(reopened.get().projects.find(row => row.id === destination).chatIds), ['public-parent']);
});

test('a later native join canonicalizes an already-saved device layout without reviving obsolete account pins', t => {
  const os = require('node:os'), { create } = require('../main/conversation/replica-store.cjs');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-sidebar-later-join-'));
  const store = create(path.join(folder, 'history.sqlite'));
  t.after(() => { store.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  store.register([{ id: 'public-parent', title: 'Public local title', at: 2 }, { id: 'runtime-child', title: 'Child title', at: 1 }]);
  const f = fixture({ [key('a')]: JSON.stringify(saved({ local: 'runtime-child' })) });
  f.api.setLocalHistory(store.catalog(), store.page().chats);
  const a = f.open('a'); assert.equal(a.get().pins.includes('runtime-child'), true);
  store.join('public-parent', ['runtime-child']);
  f.api.setLocalHistory(store.catalog(), store.page().chats);
  assert.deepEqual(plain(f.open('b').get().pins), ['public-parent']);
  assert.deepEqual(plain(a.get().projects[0].chatIds), ['public-parent', 'remote-a']);
  a.togglePin('public-parent');
  assert.equal(f.open('b').get().pins.includes('public-parent'), false);
});

test('late older catalogs cannot resurrect deleted local metadata across concurrent views', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved()) });
  assert.equal(f.catalog(['native-a'], [{ id: 'native-a', title: 'Local title' }], 0), true);
  const s = f.open('b'); assert.equal(s.view([]).pinned.length, 1);
  assert.equal(f.catalog([{ id: 'native-a', deleted: true }], [], 2), true);
  assert.equal(s.view([]).pinned.length, 0);
  assert.equal(f.catalog(['native-a'], [{ id: 'native-a', title: 'Obsolete title' }], 1), false);
  assert.equal(f.api.localHistoryRevision('profile-one'), 2);
  assert.equal(s.view([]).pinned.length, 0);
});

test('storage failure rolls back the account half and retains local organization', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved()) }); f.catalog(['native-a']);
  const store = f.open('a'), before = [...f.values.entries()];
  f.block(localKey);
  assert.throws(() => store.togglePin('native-a'), /quota/);
  assert.deepEqual([...f.values.entries()], before);
  f.block(''); assert.equal(f.open('b').get().pins.includes('native-a'), true);
});

test('merged project rebuild keeps the dragged order across accounts and restarts', () => {
  const f = fixture({ [key('a')]: JSON.stringify(saved({ remote: '' })) });
  const rows = [{ id: 'native-a', title: 'A', createdAt: 10 }];
  f.catalog(['native-a'], rows);
  const a = f.open('a'), b = f.open('b');
  const second = a.saveProject({ name: 'Second' });
  assert.deepEqual(plain(a.get().projects.map(p => p.id)), ['project-a', second]);
  a.reorderProjects([second, 'project-a']);
  assert.deepEqual(plain(a.get().projects.map(p => p.id)), [second, 'project-a']);
  assert.deepEqual(plain(f.open('a').get().projects.map(p => p.id)), [second, 'project-a']);
});

test('the device catalog recovers older pinned rows from its scoped sidebar on upgrade', () => {
  const f = fixture();
  const older = { id: 'old', title: 'Older device chat', createdAt: 1, taskId: 'private-task' };
  const latest = { id: 'new', title: 'First page', createdAt: 2 };
  const previous = 'profile-one:' + 'b'.repeat(64);
  const scopedKey = 'soduwork_sidebar_device_v1:' + encodeURIComponent(previous);
  f.catalog(['old', 'new'], [older, latest], 1, previous);
  f.open('a').togglePin('old', older, [older, latest]);
  const original = f.values.get(scopedKey);
  assert.ok(!JSON.parse(f.values.get(key('a'))).rows.length);
  const other = JSON.stringify({ version: 1, rows: [{ ...older, title: 'Wrong profile' }] });
  f.values.set('soduwork_sidebar_device_v1:' + encodeURIComponent('profile-two:' + 'a'.repeat(64)), other);
  f.values.set(localKey + encodeURIComponent(':invalid'), other);
  f.api.clearLocalHistory();
  f.catalog([{ id: 'old', deviceHistory: true }, { id: 'new', deviceHistory: true }], [latest]);
  const current = f.open('b');
  assert.deepEqual(plain(current.view([latest]).pinned).map(row => row.title), ['Older device chat']);
  assert.equal(f.values.get(scopedKey), original);
  assert.doesNotMatch(f.values.get(localKey), /private-task|Wrong profile/);
  current.togglePin('old');
  assert.deepEqual(plain(f.open('a').view([latest]).pinned), []);
});

test('old device rows cannot add membership or expose out-of-scope history', () => {
  const ids = ['app', 'copy', 'deleted', 'absent', 'removed'];
  const prior = { version: 1, pins: ids, rows: ids.map(id => ({ id, title: 'Stale ' + id })) };
  const f = fixture({ [localKey + encodeURIComponent(':signed-out')]: JSON.stringify(prior),
    [key('a')]: JSON.stringify({ version: 1, pins: ids.slice(0, 4), rows: [] }) });
  f.catalog([{ id: 'app', deviceHistory: false }, { id: 'copy' },
    { id: 'deleted', deviceHistory: true, deleted: true }, { id: 'removed', deviceHistory: true }]);
  assert.deepEqual(plain(f.open('a').view([]).pinned), []);
  assert.doesNotMatch(f.values.get(localKey), /Stale/);
});
