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

test('only the unread badge opens notifications from a pet and a row reads only one notice', () => {
  const pet = read('components', 'pet', 'pet-ui.js');
  const store = read('core', 'store.js');
  const notice = read('components', 'panels', 'panels-desk.js');
  const badge = pet.slice(pet.indexOf('function _onPetBadgeClick'), pet.indexOf('function syncPetAction'));
  assert.match(badge, /openNoticeEntry/);
  assert.doesNotMatch(badge, /openAdd\(/);
  assert.doesNotMatch(pet.replace(badge, ''), /openNoticeEntry|openNoticePanel/);
  assert.match(pet, /'contextmenu', _onPetContextMenu/);
  assert.doesNotMatch(pet, /'dblclick'/);
  assert.match(pet, /'petActionBadge'\).*'click', _onPetActionClick/);
  assert.match(pet, /'petUnreadBadge'\).*'click', _onPetBadgeClick/);
  assert.match(store, /function markNoticeRead\(ref\)/);
  assert.match(notice, /markNoticeRead\(row\.getAttribute\('data-nnotice'\)\)/);
  const open = notice.slice(notice.indexOf('function openNoticePanel'), notice.indexOf('function closeNoticePanel'));
  assert.doesNotMatch(open, /markNoticesRead\(/);
});
