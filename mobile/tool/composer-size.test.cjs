'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function fixture() {
  const window = new EventTarget(), input = new EventTarget();
  const frames = new Map(); let id = 0, reads = 0, resize;
  Object.assign(input, {clientWidth: 320, value: '', selectionEnd: 0, scrollTop: 0, style: {}});
  Object.defineProperty(input, 'scrollHeight', {get() {
    reads++;
    const lines = input.value.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / (input.clientWidth / 8))), 0);
    return Math.max(lines * 24 + 20, parseFloat(input.style.height) || 0);
  }});
  Object.assign(window, {innerHeight: 800, visualViewport: Object.assign(new EventTarget(), {height: 800}),
    getComputedStyle: () => ({lineHeight: '24px', paddingTop: '10px', paddingBottom: '10px'}),
    requestAnimationFrame: cb => { frames.set(++id, cb); return id; },
    cancelAnimationFrame: key => frames.delete(key)});
  const host = {clientHeight: 800};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared-conversation/composer-size.js'), 'utf8'), {
    window, document: {activeElement: input}, AbortController,
    ResizeObserver: class {constructor(cb) {resize = cb;} observe() {} disconnect() {resize = null;}}
  });
  const control = window.SoduWorkMobileComposerSize.mount(input, host);
  const flush = () => {const pending = [...frames.values()]; frames.clear(); pending.forEach(cb => cb());};
  const type = text => {input.value = text; input.selectionEnd = text.length; input.style.height = 'auto'; input.dispatchEvent(new Event('input'));};
  return {input, host, window, control, flush, type, resize: () => resize?.(), reads: () => reads, pending: () => frames.size};
}

test('long text grows through eight lines, then scrolls, and deletion shrinks again', () => {
  const f = fixture(); f.flush(); assert.equal(f.input.style.height, '44px');
  f.type('text\n'.repeat(3) + 'text'); f.flush();
  assert.equal(f.input.style.height, '116px'); assert.equal(f.input.style.overflowY, 'hidden');
  f.type('text\n'.repeat(7) + 'text'); f.flush();
  assert.equal(f.input.style.height, '212px'); assert.equal(f.input.style.overflowY, 'hidden');
  f.type('text\n'.repeat(10)); f.flush();
  assert.equal(f.input.style.height, '212px'); assert.equal(f.input.style.overflowY, 'auto');
  assert.ok(f.input.scrollTop > 212);
  f.type('short'); f.flush(); assert.equal(f.input.style.height, '44px'); assert.equal(f.input.scrollTop, 0);
});

test('soft-wrapped restored draft grows on mount and reflows on width changes', () => {
  const f = fixture(); f.input.value = 'a'.repeat(120); f.flush();
  assert.equal(f.input.style.height, '92px');
  f.input.clientWidth = 160; f.resize(); f.flush(); assert.equal(f.input.style.height, '164px');
  f.input.clientWidth = 320; f.resize(); f.flush(); assert.equal(f.input.style.height, '92px');
});

test('keyboard viewport reserves history space and restores normal cap after dismissal', () => {
  const f = fixture(); f.type('line\n'.repeat(30)); f.flush();
  f.window.visualViewport.height = 300;
  f.window.visualViewport.dispatchEvent(new Event('resize')); f.flush();
  assert.equal(f.input.style.height, '116px');
  f.window.visualViewport.height = 800;
  f.window.visualViewport.dispatchEvent(new Event('resize')); f.flush();
  assert.equal(f.input.style.height, '212px');
});

test('rapid input coalesces to one measurement, height observation never loops, teardown cancels work', () => {
  const f = fixture(); f.flush(); const reads = f.reads();
  for (let i = 0; i < 50; i++) f.type('a'.repeat(i));
  assert.equal(f.pending(), 1); f.flush(); assert.equal(f.reads(), reads + 1);
  f.resize(); f.flush(); f.resize(); assert.equal(f.pending(), 0);
  f.type('queued'); f.control.destroy(); f.flush();
  const stopped = f.reads(); f.type('after teardown'); f.resize(); f.flush();
  assert.equal(f.reads(), stopped);
});

test('hidden panels defer measuring until visible and keep mid-text selection untouched', () => {
  const f = fixture(); f.input.clientWidth = 0; f.flush(); assert.equal(f.reads(), 0);
  f.input.clientWidth = 320; f.type('line\n'.repeat(30));
  f.input.selectionEnd = 2; f.input.scrollTop = 32; f.resize(); f.flush();
  assert.equal(f.input.selectionEnd, 2); assert.equal(f.input.scrollTop, 32);
});
