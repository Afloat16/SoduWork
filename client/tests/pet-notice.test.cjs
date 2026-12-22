'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('pet unread badge reuses the notice store without rebuilding the dock', () => {
  const html = read('index.html');
  const dock = read('components', 'pet', 'pet-dock.js');
  assert.match(html, /<button type="button"[^>]*id="petUnreadBadge"[^>]*aria-label="通知"[^>]*title="通知"[^>]*hidden/);
  assert.match(dock, /function paintPetUnread\(\)/);
  assert.match(dock, /typeof noticeUnread === 'function'/);
  assert.match(dock, /setNoticeCount/);
  const paint = dock.slice(dock.indexOf('function paintDock()'));
  assert.ok(paint.indexOf('paintPetUnread()') < paint.indexOf('dock.dataset.sig === sig'));
});

test('badge, right click and static orb double click use the same notification route and a row reads only one notice', () => {
  const pet = read('components', 'pet', 'pet-ui.js');
  const store = read('core', 'store.js');
  const notice = read('components', 'panels', 'panels-desk.js');
  const actions = pet.slice(pet.indexOf('function _openPetNotices'), pet.indexOf('function updatePet'));
  assert.match(actions, /openNoticeEntry/);
  assert.doesNotMatch(actions, /openAdd\(/);
  assert.match(pet, /'contextmenu', _onPetContextMenu/);
  assert.match(pet, /'dblclick', _onPetDblClick/);
  assert.match(pet, /'petUnreadBadge'\).*'click', _onPetBadgeClick/);
  assert.match(store, /function markNoticeRead\(ref\)/);
  assert.match(notice, /markNoticeRead\(row\.getAttribute\('data-nnotice'\)\)/);
  const open = notice.slice(notice.indexOf('function openNoticePanel'), notice.indexOf('function closeNoticePanel'));
  assert.doesNotMatch(open, /markNoticesRead\(/);
});
