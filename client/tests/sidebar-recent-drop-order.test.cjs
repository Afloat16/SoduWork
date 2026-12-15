'use strict';
// Menu moves default to recent first; explicit drops and pin returns retain their position.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/workspace/workspace-sidebar-state.js'), 'utf8');
function fixture() {
  const window = { SoduWorkPluginIcon: require('../core/plugin-icon') }, values = new Map();
  vm.runInNewContext(source, { window });
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
  return window.WorkspaceSidebarState.create({ storage, key: 'one' });
}
const ids = rows => Array.from(rows, row => row.id);
// Newest first by time: c0 is the newest, c5 the oldest.
const rows = Array.from({ length: 6 }, (_, i) => ({ id: 'c' + i, title: 'chat ' + i, at: 1000 - i }));
const row = id => rows.find(item => item.id === id);
function setup() {
  const s = fixture();
  const project = s.saveProject({ name: 'P', folders: [] });
  // A manual reorder switches recent to its stored order, as a real drag does.
  s.move(row('c3'), 'recent', 'c0', rows);
  s.move(row('c1'), project, '', rows);
  s.move(row('c4'), project, '', rows);
  return { s, project };
}

test('a menu move to recent without a drop position puts the conversation first', () => {
  const { s, project } = setup();
  assert.deepEqual(ids(s.view(rows).projects.find(p => p.id === project).items), ['c1', 'c4']);
  s.move(row('c4'), 'recent', undefined, rows);
  assert.deepEqual(ids(s.view(rows).recent), ['c4', 'c3', 'c0', 'c2', 'c5']);
});

test('a recent drop with an explicit empty position appends after older history', () => {
  const { s } = setup();
  s.move(row('c4'), 'recent', '', rows);
  assert.deepEqual(ids(s.view(rows).recent), ['c3', 'c0', 'c2', 'c5', 'c4']);
});

test('a recent drop on a row keeps the row position', () => {
  const { s } = setup();
  s.move(row('c4'), 'recent', 'c2', rows);
  assert.deepEqual(ids(s.view(rows).recent), ['c3', 'c0', 'c4', 'c2', 'c5']);
});

test('a menu move also goes above conversations created after the last reorder', () => {
  const { s, project } = setup();
  const fresh = [{ id: 'new', title: 'new', at: 5000 }, ...rows];
  assert.equal(ids(s.view(fresh).recent)[0], 'new', 'a newer conversation starts on top');
  s.move(row('c1'), 'recent', undefined, fresh);
  assert.deepEqual(ids(s.view(fresh).recent), ['c1', 'new', 'c3', 'c0', 'c2', 'c5']);
  assert.ok(!ids(s.view(fresh).projects.find(p => p.id === project).items).includes('c1'));
});

test('menu moves to projects and pinned keep appending without a drop position', () => {
  const { s, project } = setup();
  s.move(row('c0'), project, undefined, rows);
  assert.deepEqual(ids(s.view(rows).projects.find(p => p.id === project).items), ['c1', 'c4', 'c0']);
  s.move(row('c2'), 'pinned', undefined, rows);
  s.move(row('c5'), 'pinned', undefined, rows);
  assert.deepEqual(ids(s.view(rows).pinned), ['c2', 'c5']);
});

test('unpinning restores the prior relative position without reordering other recent chats', () => {
  const { s } = setup();
  const before = ids(s.view(rows).recent);
  s.togglePin('c5', row('c5'));
  assert.deepEqual(ids(s.view(rows).pinned), ['c5']);
  assert.deepEqual(ids(s.view(rows).recent), before.filter(id => id !== 'c5'));
  s.togglePin('c5', row('c5'));
  assert.deepEqual(ids(s.view(rows).recent), before);
});

test('dropping a conversation on itself changes nothing', () => {
  const { s } = setup();
  const before = JSON.stringify(s.get());
  s.move(row('c0'), 'recent', 'c0', rows);
  assert.equal(JSON.stringify(s.get()), before);
});
