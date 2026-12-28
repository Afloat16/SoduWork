'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getEventListeners } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../components/pet/companion-menu.js'), 'utf8');

function fixture() {
  const document = new EventTarget(), window = new EventTarget(), calls = [];
  class Element extends EventTarget {
    dataset = {};
    style = {};
    children = [];
    classes = new Set();
    classList = {
      contains: name => this.classes.has(name),
      add: (...names) => names.forEach(name => this.classes.add(name)),
      remove: (...names) => names.forEach(name => this.classes.delete(name)),
    };
    setAttribute(key, value) { this[key] = value; }
    removeAttribute(key) { delete this[key]; }
    replaceChildren(...children) { this.children = children; }
    append(...nodes) { this.children.push(...nodes); }
    get firstElementChild() { return this.children[0]; }
    contains(node) { return this.children.includes(node); }
    focus() { document.activeElement = this; }
    click() { this.dispatchEvent(new Event('click')); }
    getBoundingClientRect() {
      return { width: Math.min(175, parseFloat(this.style.maxWidth)), height: Math.min(88, parseFloat(this.style.maxHeight)) };
    }
  }
  const menu = new Element();
  const cfg = { petVisible: true, petStyleId: 'red-panda', dockVisible: true, trayVisible: false, tasksOn: true };
  document.createElement = document.createElementNS = () => new Element();
  document.getElementById = id => id === 'ctxMenu' ? menu : null;
  const area = { x: 400, y: 60, width: 500, height: 420 };
  window.getOverlayVisibleDisplay = () => ({ workArea: area });
  window.requestOverlayShapeSync = () => calls.push(menu.classList.contains('show') ? 'show' : 'close');
  window.WinSync = { routeToWorkWindow(view) { calls.push(view); return true; } };
  window.openSettingsEntry = () => calls.push('general');
  vm.runInNewContext(source, {
    cfg, window, document, AbortController,
    saveCfg: (...fields) => calls.push(fields),
    applyPetVisible: () => calls.push(cfg.petVisible),
  });
  const open = (clientX = 460, clientY = 160) => window.CompanionMenu.open({ clientX, clientY });
  const key = name => document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: name }));
  return { document, window, menu, cfg, calls, open, key, area };
}

test('the companion menu routes settings to the companion page and only saves visibility on Hide', () => {
  const { menu, cfg, calls, open } = fixture();
  const expected = { ...cfg };
  open();
  assert.ok(menu.classList.contains('companion-context') && menu.classList.contains('show'));
  assert.equal(menu.role, 'menu');
  assert.deepEqual(menu.children.map(button => button.dataset.companionAction), ['settings', 'hide']);
  assert.deepEqual(menu.children.map(button => button.children[1]), ['设置', '隐藏桌面伙伴']);
  menu.children[0].click();
  assert.deepEqual(calls, ['show', 'close', 'companions']);
  assert.deepEqual(cfg, expected);
  open();
  menu.children[1].click();
  assert.deepEqual(calls.slice(3), ['show', 'close', ['petVisible'], false]);
  assert.deepEqual(cfg, { ...expected, petVisible: false });
  open();
  assert.equal(menu.children.length, 0);
  assert.equal(menu.classes.size, 0);
});

test('reopening retires stale actions and releases keyboard and pointer listeners on dismissal', () => {
  const { document, window, menu, calls, key, open } = fixture();
  open();
  const stale = menu.children[1];
  open();
  stale.click();
  assert.deepEqual(calls, ['show', 'close', 'show']);
  assert.equal(getEventListeners(document, 'keydown').length, 1);
  key('ArrowDown');
  assert.equal(document.activeElement, menu.children[0]);
  key('ArrowUp');
  assert.equal(document.activeElement, menu.children[1]);
  assert.equal(key('Escape'), false);
  assert.equal(getEventListeners(document, 'keydown').length, 0);
  for (const [target, name] of [[document, 'pointerdown'], [window, 'blur'], [window, 'resize'], [window, 'overlay-displays-changed']]) {
    open();
    target.dispatchEvent(new Event(name));
    assert.equal(menu.classList.contains('show'), false, name);
    assert.equal(getEventListeners(target, name).length, 0, name);
  }
  assert.equal(calls.filter(call => call !== 'show' && call !== 'close').length, 0);
});

test('the measured menu flips and clamps to the visible work area, including a small secondary display', () => {
  const { menu, area, open } = fixture();
  open(890, 470);
  assert.equal(menu.style.left, '718px');
  assert.equal(menu.style.top, '385px');
  open(401, 61);
  assert.equal(menu.style.left, '406px');
  assert.equal(menu.style.top, '66px');
  area.width = 140;
  area.height = 82;
  open(510, 111);
  const { width, height } = menu.getBoundingClientRect();
  assert.ok(parseFloat(menu.style.left) + width <= area.x + area.width);
  assert.ok(parseFloat(menu.style.top) + height <= area.y + area.height);
});
