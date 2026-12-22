'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { size, frames, rows, directions, actions } = require('../scripts/companion-pixel/render.cjs');

function fixture(options = {}) {
  const timers = new Map(), events = new Map(), images = [], shapes = [], cells = [];
  let now = 0;
  function node(tag) {
    const el = {
      tag, dataset: {}, style: { setProperty(k, v) { this[k] = v; } }, children: [],
      append(child) { this.children.push(child); child.parentNode = this; },
      remove() {
        if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
      },
      setAttribute() {},
      addEventListener(k, fn) { events.set(k, fn); },
      removeEventListener(k, fn) { assert.equal(events.get(k), fn); events.delete(k); },
      getContext(type) {
        assert.equal(type, '2d');
        return {
          clearRect() {},
          drawImage(img, x, y, ...rest) {
            assert.equal(img, images[1]);
            assert.deepEqual(rest, [size, size, 0, 0, size, size]);
            cells.push([x / size, y / size]);
          }
        };
      }
    };
    if (tag === 'img') images.push(el);
    return el;
  }
  const document = Object.assign(node(), { createElement: node, baseURI: 'file:///test/desk.html' });
  const reduced = node();
  const context = {
    URL, document, performance: { now: () => now }, matchMedia: () => reduced,
    Companion3D: { mount() { assert.fail('pixel sprites must not mount a WebGL scene'); } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); }
  };
  for (const file of ['companion-registry.js', 'companion-renderer.js']) {
    vm.runInNewContext(readFileSync(path.join(__dirname, '../components/pet', file), 'utf8'), context);
  }
  const parent = node();
  const actor = context.CompanionRegistry.mount(parent, 'pixel-coder', {
    ...options, onSilhouette: (_, cell) => shapes.push(cell.row)
  });
  return {
    actor, events, shapes, timers, images, parent, root: parent.children[0],
    cell: () => cells.at(-1),
    load(valid = true) {
      Object.assign(images[1], { naturalWidth: valid ? frames * size : 1, naturalHeight: rows.length * size });
      images[1].onload();
    },
    tick(ms) {
      assert.equal(timers.size, 1);
      now += ms;
      timers.keys().next().value();
    },
    hide(value) { document.hidden = value; events.get('visibilitychange')(); },
    reduce(value) { reduced.matches = value; events.get('change')(); }
  };
}

test('pixel cards resolve their atlas relative to the app page and allocate no drawing loop', () => {
  const f = fixture({ thumbnail: true });
  assert.equal(f.images.length, 1);
  assert.match(f.images[0].parentNode.style['--pixel-atlas'], /^url\("file:\/\/\/test\/assets\/.+pixel-coder-atlas.png"\)$/);
  assert.equal(f.timers.size + f.events.size, 0);
  f.actor.dispose();
  assert.equal(f.parent.children.length, 0);
});

test('nearby gaze changes and speech reuse the idle clock and never resample the hit region', () => {
  const f = fixture();
  f.load();
  f.tick(350);
  directions.forEach(([x, y], i) => {
    f.actor.interact({ type: 'look', x, y: -y });
    assert.deepEqual(f.cell(), [2, actions.length + i]);
  });
  f.actor.interact({ type: 'look', x: 0, y: 0 });
  assert.deepEqual(f.cell(), [2, 0]);
  assert.ok(f.actor.interact({ type: 'speech', active: true, mouth: 1 }));
  assert.deepEqual(f.cell(), [2, rows.length - 1]);
  f.actor.interact({ type: 'speech', active: false });
  f.tick(200);
  assert.deepEqual(f.cell(), [3, 0]);
  assert.deepEqual(f.shapes, [0]);
  f.actor.dispose();
});

test('gestures yield to task states, drag has no silhouette readback and completion settles', () => {
  const f = fixture();
  f.load();
  const check = action => assert.equal(f.root.children[1].dataset.action, action);
  f.actor.interact({ type: 'tap' });
  check('tap');
  f.actor.interact({ type: 'tap', repeat: true });
  check('cheer');
  f.tick(900);
  check('ready');
  f.actor.interact({ type: 'drag', active: true });
  f.tick(300);
  check('drag');
  assert.deepEqual(f.shapes, [0]);
  f.actor.interact({ type: 'drag', active: false });
  check('ready');
  f.actor.setState('resting');
  check('resting');
  f.actor.interact({ type: 'sleep' });
  check('sleep');
  f.actor.setState('working');
  check('working');
  f.tick(190);
  assert.deepEqual(f.cell(), [2, actions.indexOf('working')]);
  f.actor.setState('complete');
  f.tick(2000);
  check('complete');
  assert.equal(f.timers.size, 0);
  f.actor.setState('ready');
  check('ready');
  f.actor.dispose();
});

test('unavailable atlas, reduced motion, hidden page and disposal leave no pixel animation running', () => {
  const f = fixture();
  f.load(false);
  f.actor.setState('working');
  assert.equal(f.images[0].style.left, '-200%');
  assert.equal(f.timers.size, 0);
  f.load();
  f.hide(true);
  assert.equal(f.timers.size, 0);
  f.hide(false);
  f.tick(100);
  f.reduce(true);
  f.actor.setState('resting');
  f.actor.interact({ type: 'sleep' });
  assert.equal(f.images[0].style.left, '-400%');
  assert.equal(f.root.children.length, 1);
  assert.equal(f.timers.size, 0);
  f.reduce(false);
  assert.equal(f.root.children[1].dataset.action, 'sleep');
  f.actor.dispose();
  f.actor.dispose();
  assert.equal(f.timers.size + f.events.size + f.parent.children.length, 0);
  assert.equal(f.images[1].onload, null);
});
