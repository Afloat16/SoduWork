'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/workspace/workspace-sidebar-drag.js'), 'utf8');

class Element {
  constructor(classes = '', top = 0, bottom = top) {
    const names = new Set(classes.split(' ').filter(Boolean));
    this.classList = { add: (...values) => values.forEach(value => names.add(value)),
      remove: (...values) => values.forEach(value => names.delete(value)), contains: value => names.has(value) };
    this.children = []; this.dataset = {}; this.hidden = false;
    this.box = { top, bottom, height: bottom - top, left: 0, right: 300, width: 300 };
    this.listeners = new Map();
  }
  append(...children) {
    for (const child of children) { child.parentElement = this; this.children.push(child); }
    return this;
  }
  remove() {
    if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
    this.parentElement = null;
  }
  matches(selector) {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const attribute = /^\[data-([\w-]+)\]$/.exec(selector);
    return attribute ? Object.hasOwn(this.dataset, attribute[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())) : false;
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(element) { return element === this || this.children.some(child => child.contains(element)); }
  getBoundingClientRect() { return this.box; }
  get nextElementSibling() {
    return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] || null;
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
}

function row(id, top, bottom) {
  const element = new Element('ws-chat-row', top, bottom), button = new Element('ws-chat'), title = new Element('ws-chat-title');
  element.draggable = true; button.dataset.sidebarChatId = id; title.textContent = id;
  element.append(button.append(title));
  return element;
}

function section(id, top, bottom, rows = []) {
  const element = new Element('ws-chat-group', top, bottom), header = new Element('ws-section-heading', top, top + 30);
  const body = new Element('ws-list-body', top + 35, bottom);
  element.dataset.sidebarSection = id; element.append(header, body.append(...rows));
  return { element, header, body };
}

function fixture() {
  const root = new Element('', 0, 700), scroller = new Element('', 0, 700); scroller.id = 'wsSideScroll';
  const a = row('a', 100, 140), b = row('b', 160, 200), c = row('c', 220, 260), drag = row('drag', 360, 400);
  const recent = section('recent', 50, 290, [a, b, c]), pinned = section('pinned', 310, 430, [drag]);
  const projectRow = row('project-first', 500, 540), project = section('project-one', 450, 580, [projectRow]);
  root.append(scroller.append(recent.element, pinned.element, project.element));
  const moves = [], window = { addEventListener() {} };
  vm.runInNewContext(source, { window, requestAnimationFrame: () => 1, cancelAnimationFrame() {} });
  window.WorkspaceSidebarDrag.install({ root, find: id => [a, b, c, drag, projectRow].some(item =>
    item.querySelector('.ws-chat').dataset.sidebarChatId === id), move: (...args) => moves.push(args) });
  const transfer = { setData() {} };
  function fire(type, target, clientY) {
    const event = { target, clientY, clientX: 10, dataTransfer: transfer,
      preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
    root.listeners.get(type)(event);
  }
  const start = (element = drag) => fire('dragstart', element.querySelector('.ws-chat-title'), element.box.top + 5);
  const over = (element, y) => fire('dragover', element, y);
  const drop = (element, y) => fire('drop', element, y);
  return { root, recent, pinned, project, a, b, c, drag, start, over, drop, moves };
}

test('dropping onto a section header inserts before its first conversation', () => {
  const f = fixture(); f.start(); f.over(f.recent.header, 65); f.drop(f.recent.header, 65);
  assert.deepEqual(f.moves, [['drag', 'recent', 'a']]);
});

test('dropping onto the pinned header inserts before its first conversation', () => {
  const f = fixture(); f.start(f.c); f.over(f.pinned.header, 325); f.drop(f.pinned.header, 325);
  assert.deepEqual(f.moves, [['c', 'pinned', 'drag']]);
});

test('the project header retains its existing append behavior', () => {
  const f = fixture(); f.start(); f.over(f.project.header, 465); f.drop(f.project.header, 465);
  assert.deepEqual(f.moves, [['drag', 'project-one', '']]);
});

test('blank space at the top of a project body inserts before its first conversation', () => {
  const f = fixture(); f.start(); f.over(f.project.body, 490); f.drop(f.project.body, 490);
  assert.deepEqual(f.moves, [['drag', 'project-one', 'project-first']]);
});

test('a gap in a list resolves the row below the pointer by geometry', () => {
  const f = fixture(); f.start(); f.over(f.recent.body, 150); f.drop(f.recent.body, 150);
  assert.deepEqual(f.moves, [['drag', 'recent', 'b']]);
});

test('blank list space after the last conversation appends', () => {
  const f = fixture(); f.start(); f.over(f.recent.body, 280); f.drop(f.recent.body, 280);
  assert.deepEqual(f.moves, [['drag', 'recent', '']]);
});

test('a project preview tail inserts before the next undisplayed conversation', () => {
  const f = fixture(); f.project.body.dataset.sidebarNextChatId = 'project-hidden-next';
  f.start(); f.over(f.project.body, 560);
  assert.equal(f.project.body.children[0].classList.contains('is-drop-after'), true);
  f.drop(f.project.body, 560);
  assert.deepEqual(f.moves, [['drag', 'project-one', 'project-hidden-next']]);
});

test('a pointer over the dragged row resolves its neighbors instead of appending', () => {
  const f = fixture(); f.start(f.b); f.over(f.b.querySelector('.ws-chat-title'), 170);
  f.drop(f.b.querySelector('.ws-chat-title'), 170);
  assert.deepEqual(f.moves, [['b', 'recent', 'c']]);
});

test('drop coordinates replace an earlier dragover insertion point', () => {
  const f = fixture(); f.start(); f.over(f.a, 105); f.drop(f.recent.body, 280);
  assert.deepEqual(f.moves, [['drag', 'recent', '']]);
});

test('drop uses new row geometry after scrolling moves rows beneath the same pointer', () => {
  const f = fixture(); f.start(); f.over(f.recent.body, 150);
  for (const element of f.recent.body.children) element.box = {
    ...element.box, top: element.box.top - 60, bottom: element.box.bottom - 60,
  };
  f.drop(f.recent.body, 150);
  assert.deepEqual(f.moves, [['drag', 'recent', 'c']]);
});

test('duplicate displays of the source are excluded by logical sidebar identity with chat ID fallback', () => {
  for (const duplicateUsesSidebarId of [true, false]) {
    const f = fixture(), duplicate = row('drag', 470, 510), destination = f.project.body.children[0];
    const duplicateButton = duplicate.querySelector('.ws-chat'), destinationButton = destination.querySelector('.ws-chat');
    if (duplicateUsesSidebarId) duplicateButton.dataset.chatId = 'retired-native-source';
    else { delete duplicateButton.dataset.sidebarChatId; duplicateButton.dataset.chatId = 'drag'; }
    // A sidebar selection ID takes precedence over a different underlying runtime ID.
    destinationButton.dataset.chatId = 'drag';
    destination.box = { ...destination.box, top: 520, bottom: 560 };
    destination.remove(); f.project.body.append(duplicate, destination);
    f.start(); f.over(duplicate.querySelector('.ws-chat-title'), 480);
    f.drop(duplicate.querySelector('.ws-chat-title'), 480);
    assert.deepEqual(f.moves, [['drag', 'project-one', 'project-first']]);
  }
});

test('drop resolves the current section even when the last dragover was elsewhere', () => {
  const f = fixture(); f.start(); f.over(f.project.body.children[0], 505); f.drop(f.recent.header, 65);
  assert.deepEqual(f.moves, [['drag', 'recent', 'a']]);
});

test('drop does not reuse a row removed after dragover', () => {
  const f = fixture(); f.start(); f.over(f.a, 105); f.a.remove(); f.drop(f.recent.body, 105);
  assert.deepEqual(f.moves, [['drag', 'recent', 'b']]);
});

test('an empty group remains a valid append destination', () => {
  const f = fixture(); f.project.body.children.slice().forEach(element => element.remove());
  f.start(); f.over(f.project.header, 465); f.drop(f.project.header, 465);
  assert.deepEqual(f.moves, [['drag', 'project-one', '']]);
});

test('a collapsed recent header inserts before its first DOM row without relying on hidden geometry', () => {
  const f = fixture(); f.recent.body.hidden = true;
  for (const element of f.recent.body.children) element.box = { ...element.box, top: 0, bottom: 0, height: 0 };
  f.start(); f.over(f.recent.header, 65); f.drop(f.recent.header, 65);
  assert.deepEqual(f.moves, [['drag', 'recent', 'a']]);
});

test('a collapsed project header retains append behavior', () => {
  const f = fixture(); f.project.body.hidden = true;
  for (const element of f.project.body.children) element.box = { ...element.box, top: 0, bottom: 0, height: 0 };
  f.start(); f.over(f.project.header, 465); f.drop(f.project.header, 465);
  assert.deepEqual(f.moves, [['drag', 'project-one', '']]);
});

test('dropping outside every section makes no move even after a valid dragover', () => {
  const f = fixture(); f.start(); f.over(f.a, 105); f.drop(f.root, 650);
  assert.deepEqual(f.moves, []);
});
