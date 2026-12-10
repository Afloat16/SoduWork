'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../web/ios-keyboard.js'), 'utf8');
function fixture(userAgent = 'iPhone') {
  const events = () => ({listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; },
    fire(name, event = {}) { this.listeners[name]?.(event); }, dispatchEvent(event) { this.fire(event.type); }});
  const frames = new Map(), timers = new Map(), calls = [];
  let id = 0, now = 0;
  const window = Object.assign(events(), {
    navigator: {userAgent}, document: Object.assign(events(), {documentElement: {clientHeight: 740, clientWidth: 393}}), scrollY: 0,
    performance: {now: () => now}, Event: class {constructor(type) {this.type = type;}},
    visualViewport: Object.assign(events(), {height: 740, offsetTop: 0, scale: 1}),
    requestAnimationFrame(fn) {frames.set(++id, fn); return id;},
    setTimeout(fn, delay) {timers.set(++id, {fn, delay}); return id;},
    clearTimeout(key) {timers.delete(key);},
    scrollTo(x, y) {calls.push([x, y]);},
  });
  vm.runInNewContext(source, {window});
  const input = {tagName: 'TEXTAREA', classList: {contains: name => name === 'flt-text-editing'}};
  return {window, calls, focus: () => window.document.fire('focusin', {composedPath: () => [input]}),
    blur: () => window.document.fire('focusout', {target: input}),
    pendingFrames: () => frames.size,
    flush() {const batch = [...frames.values()]; frames.clear(); batch.forEach(fn => fn());},
    settle() {now += 800; this.flush();},
  };
}
test('Flutter focus corrects only Safari outer pan, not the keyboard viewport height', () => {
  const f = fixture(), v = f.window.visualViewport;
  f.focus(); f.flush(); assert.equal(f.calls.length, 0);
  v.height = 400; v.offsetTop = 260; f.window.scrollY = 260;
  v.fire('resize'); v.fire('scroll'); f.flush();
  assert.deepEqual(f.calls, [[0,0]]);
  assert.equal(v.height, 400);
  v.fire('scroll'); f.flush(); assert.equal(f.calls.length, 1, 'no feedback loop for unchanged pan');
  v.offsetTop = 0; f.window.scrollY = 0; v.fire('scroll'); f.flush();
  v.offsetTop = 120; v.fire('scroll'); f.flush(); assert.equal(f.calls.length, 2);
  f.blur(); f.settle(); f.flush();
  v.offsetTop = 180; v.fire('scroll'); f.flush(); assert.equal(f.calls.length, 2, 'no idle scroll lock');
});
test('unfocused pages, other fields, zoom gestures and non-iOS keep native behavior', () => {
  for (const ua of ['iPhone', 'Android', 'Windows']) {
    const f = fixture(ua), v = f.window.visualViewport;
    v.offsetTop = 200; v.fire('scroll'); f.flush(); assert.equal(f.calls.length, 0);
    f.focus(); v.scale = 1.5; v.fire('resize'); f.flush(); assert.equal(f.calls.length, 0);
    f.window.document.fire('focusin', {target: {tagName:'INPUT'}});
    v.scale = 1; v.fire('scroll'); f.flush(); assert.equal(f.calls.length, 0);
    if (ua !== 'iPhone') { f.focus(); v.fire('scroll'); f.flush(); assert.equal(f.calls.length, 0); }
  }
});
test('keyboard opening coalesces real events without idle polling or repeated scrolls as the keyboard grows', () => {
  const f = fixture(), v = f.window.visualViewport;
  f.focus(); f.flush();
  assert.equal(f.pendingFrames(), 0);
  v.offsetLeft = 16; f.window.scrollX = 16; v.height = 590;
  v.fire('scroll'); v.fire('resize'); v.fire('scroll');
  assert.equal(f.pendingFrames(), 1);
  f.flush(); assert.deepEqual(f.calls, [[0,0]], 'correct sideways pan even when the page is at the top');
  v.height = 400; v.fire('resize'); f.flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.pendingFrames(), 0);
});
test('standalone mobile shell loads the keyboard repair before Flutter starts', () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  assert.ok(html.indexOf('src="ios-keyboard.js"') < html.indexOf('src="flutter_bootstrap.js"'));
});

test('keyboard dismissal delivers measured bounds even before Safari emits resize', () => {
  const f = fixture(), v = f.window.visualViewport;
  let delivered = 0;
  const dispatch = v.dispatchEvent.bind(v);
  v.dispatchEvent = event => {delivered++; dispatch(event);};
  f.focus(); f.flush();
  v.height = 400; v.fire('resize'); f.flush();
  assert.equal(delivered, 0, 'native event already reports the new geometry');
  f.blur();
  v.height = 610; f.flush();
  assert.equal(delivered, 1);
  v.height = 740; f.flush();
  assert.equal(delivered, 2, 'final bounds are delivered without the late native event');
  assert.equal(v.height, 740, 'does not fake keyboard height');
  f.flush(); assert.equal(delivered, 2, 'no synthetic resize feedback loop');
  f.settle(); v.height = 720; f.flush();
  assert.equal(delivered, 2, 'no perpetual polling after dismissal');
});
test('focus transfer keeps the next Flutter input managed during dismissal', () => {
  const f = fixture(), v = f.window.visualViewport;
  f.focus(); f.blur(); f.focus(); f.settle();
  v.offsetTop = 90; v.fire('scroll'); f.flush();
  assert.deepEqual(f.calls, [[0,0]]);
});

test('a closed text connection clears the stale inset before viewport height recovers', () => {
  const f = fixture(), v = f.window.visualViewport;
  let isEditing = true, inset = 340, delivered = 0;
  const dispatch = v.dispatchEvent.bind(v);
  v.dispatchEvent = event => {
    delivered++;
    // The cached iOS Flutter engine uses document height when editing has ended.
    inset = isEditing ? 740 - v.height : 0;
    dispatch(event);
  };
  f.focus(); v.height = 400; v.fire('resize'); f.flush();
  isEditing = false; f.blur(); f.flush();
  assert.equal(v.height, 400, 'Safari still reports the old visual height');
  assert.equal(inset, 0, 'notify the engine of the ended connection without waiting for resize');
  assert.equal(delivered, 1);
  f.flush(); assert.equal(delivered, 1, 'one notification per dismissal');
});
test('switching between managed inputs cancels pending dismissal notification', () => {
  const f = fixture(), v = f.window.visualViewport;
  let delivered = 0;
  const dispatch = v.dispatchEvent.bind(v);
  v.dispatchEvent = event => {delivered++; dispatch(event);};
  f.focus(); v.height = 400; v.fire('resize'); f.flush();
  f.blur(); f.focus(); f.flush();
  assert.equal(delivered, 0);
  assert.equal(v.height, 400);
});

test('Flutter focus transfer to its view root still repairs late bounds and sideways pan on dismissal', () => {
  const f = fixture(), v = f.window.visualViewport;
  let delivered = 0;
  const dispatch = v.dispatchEvent.bind(v);
  v.dispatchEvent = event => {delivered++; dispatch(event);};
  f.focus(); v.height = 400; v.fire('resize'); f.flush();
  f.blur();
  const root = {tagName: 'FLUTTER-VIEW'};
  f.window.document.activeElement = root;
  f.window.document.fire('focusin', {target: root});
  f.flush(); assert.equal(delivered, 1);
  v.height = 740; f.window.scrollX = 12; v.fire('scroll'); f.flush();
  assert.equal(delivered, 2, 'emit the final bounds following the Flutter root focus');
  assert.deepEqual(f.calls, [[0,0]], 'restore both axes after the editor is gone');
});

test('focus leaving Flutter still notifies dismissal, without panning another input', () => {
  const f = fixture(), v = f.window.visualViewport;
  let delivered = 0;
  const dispatch = v.dispatchEvent.bind(v);
  v.dispatchEvent = event => {delivered++; dispatch(event);};
  f.focus(); v.height = 400; v.fire('resize'); f.flush();
  f.blur();
  const other = {tagName: 'INPUT'};
  f.window.document.activeElement = other;
  f.window.document.fire('focusin', {target: other});
  v.offsetTop = 100;
  f.flush();
  assert.equal(delivered, 1);
  assert.equal(f.calls.length, 0);
});
