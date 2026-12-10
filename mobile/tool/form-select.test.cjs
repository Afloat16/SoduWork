const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/form-select.js'), 'utf8');
function fixture() {
  const listeners = {}, events = [];
  let document;
  class Element {
    constructor(tag) {this.tagName = tag.toUpperCase(); this.children = []; this.style = {}; this.attrs = {}; this.listeners = {}; this.isConnected = true; this.offsetHeight = 170;}
    append(...nodes) {for (const node of nodes) {node.parentElement = this; this.children.push(node);}}
    remove() {this.isConnected = false; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(v => v !== this);}
    setAttribute(k, v) {this.attrs[k] = v;}
    getAttribute(k) {return this.attrs[k];}
    removeAttribute(k) {delete this.attrs[k];}
    addEventListener(k, fn) {this.listeners[k] = fn;}
    dispatchEvent(event) {events.push(event.type);}
    closest(selector) {return selector === 'label' ? null : this.owned ? this : null;}
    contains(node) {return node === this || this.children.some(v => v.contains(node));}
    querySelectorAll() {return this.children.filter(v => v.tagName === 'BUTTON' && !v.disabled);}
    querySelector() {return this.querySelectorAll()[0];}
    focus() {document.activeElement = this;}
    scrollIntoView() {}
    getBoundingClientRect() {return {top: 320, bottom: 370, right: 308};}
  }
  document = {body: new Element('body'), createElement: tag => new Element(tag), addEventListener: (type, fn) => {listeners[type] = fn;}};
  const window = {document, innerWidth: 320, innerHeight: 650, addEventListener: (type, fn) => {listeners[type] = fn;}};
  vm.runInNewContext(source, {window, Event: class {constructor(type) {this.type = type;}}});
  const select = new Element('select'); select.owned = true;
  select.value = 'pc';
  select.options = [
    {value: 'pc', textContent: '我的电脑', selected: true},
    {value: 'cloud', textContent: '云端'},
    {value: 'offline', textContent: '离线电脑', disabled: true},
  ];
  const fire = (type, target = select, extra = {}) => {
    const event = {type, target, pointerId: 1, clientX: 40, clientY: 100, detail: 1,
      prevented: false, preventDefault() {this.prevented = true;}, ...extra};
    listeners[type](event);
    return event;
  };
  const pointer = target => {fire('pointerdown', target); fire('pointerup', target); fire('click', target);};
  const key = name => listeners.keydown({target: document.activeElement, key: name, preventDefault() {}});
  return {select, document, events, pointer, key, listeners, fire};
}
test('settings menu preserves native change delivery and selected marker', () => {
  const f = fixture(); f.pointer(f.select);
  const panel = f.document.body.children[0];
  assert.equal(panel.attrs.role, 'listbox');
  assert.equal(panel.children[0].attrs['aria-selected'], 'true');
  assert.equal(panel.children[2].disabled, true);
  panel.children[1].listeners.click();
  assert.equal(f.select.value, 'cloud');
  assert.deepEqual(f.events, ['input', 'change']);
  assert.equal(f.document.body.children.length, 0);
});
test('dismissal and keyboard navigation never change the value before confirmation', () => {
  const f = fixture(); f.pointer(f.select);
  const panel = f.document.body.children[0];
  f.key('ArrowDown'); assert.equal(f.document.activeElement, panel.children[1]);
  f.key('ArrowDown'); assert.equal(f.document.activeElement, panel.children[0]);
  f.key('Escape'); assert.equal(f.select.value, 'pc'); assert.deepEqual(f.events, []);
});
test('stale or detached form cannot receive an old selection', () => {
  const f = fixture(); f.pointer(f.select);
  const option = f.document.body.children[0].children[1];
  f.select.options = [];
  option.listeners.click();
  assert.equal(f.select.value, 'pc'); assert.deepEqual(f.events, []);
});
test('disabled and unrelated native controls remain untouched', () => {
  const f = fixture(); f.select.disabled = true; f.pointer(f.select);
  assert.equal(f.document.body.children.length, 0);
  f.select.disabled = false; f.select.owned = false; f.pointer(f.select);
  assert.equal(f.document.body.children.length, 0);
});
test('menu stays within narrow viewport and closes when viewport changes', () => {
  const f = fixture(); f.pointer(f.select);
  const panel = f.document.body.children[0];
  assert.equal(panel.style.width, '296px'); assert.equal(panel.style.left, '12px');
  assert.ok(parseFloat(panel.style.top) >= 12);
  f.listeners.resize(); assert.equal(f.document.body.children.length, 0);
});

test('press and scrolling across a select never open or change it', () => {
  const f = fixture();
  assert.equal(f.fire('pointerdown').prevented, false);
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.fire('pointermove', f.select, {clientY: 130}).prevented, false);
  f.fire('pointerup');
  assert.equal(f.fire('click').prevented, true);
  assert.equal(f.document.body.children.length, 0);
  assert.deepEqual(f.events, []);
});

test('cancelled touch and scrolling cancel pending activation', () => {
  for (const type of ['pointercancel', 'scroll']) {
    const f = fixture(); f.fire('pointerdown'); f.fire(type); f.fire('pointerup'); f.fire('click');
    assert.equal(f.document.body.children.length, 0);
  }
});

test('tap opens only one menu and blocks compatibility native activation', () => {
  const f = fixture(); f.pointer(f.select);
  assert.equal(f.fire('touchend').prevented, true);
  assert.equal(f.fire('mousedown').prevented, true);
  assert.equal(f.fire('click').prevented, true);
  assert.equal(f.document.body.children.length, 1);
  f.fire('scroll', f.document.body);
  assert.equal(f.document.body.children.length, 0);
});

test('keyboard and assistive activation still open a select', () => {
  const f = fixture(); f.select.focus(); f.key('Enter');
  assert.equal(f.document.body.children.length, 1);
  f.key('Escape'); f.fire('click', f.select, {detail: 0});
  assert.equal(f.document.body.children.length, 1);
});
