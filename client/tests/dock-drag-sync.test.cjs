'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the real dock event handlers with synthetic primary work areas and visual sizes.
// Chromium layout and native window regions have separate isolated Electron coverage.
function boot(initial = {}, options = {}) {
  const dockListeners = new Map(), documentListeners = new Map(), windowListeners = new Map();
  const classes = new Set(), frames = new Map(), timers = new Map();
  const calls = { begin: 0, end: 0, depth: 0, save: 0, disarm: 0, writes: 0, hiddenMeasures: 0 };
  let sequence = 0;
  const add = (listeners, type, callback) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(callback);
  };
  const dock = {
    dataset: {}, style: {}, firstElementChild: null,
    classList: {
      add: name => classes.add(name), remove: name => classes.delete(name),
      contains: name => classes.has(name),
    },
    addEventListener: (type, callback) => add(dockListeners, type, callback),
    set innerHTML(value) { calls.writes++; this.firstElementChild = { value }; },
    getBoundingClientRect() {
      if (!classes.has('show')) calls.hiddenMeasures++;
      const width = 36 * (options.scale || 1), height = 150 * (options.scale || 1);
      const left = !this.style.left || this.style.left === 'auto' ? 1000 - width : parseInt(this.style.left);
      const top = parseInt(this.style.top) || 0;
      return { left, top, width, height, right: left + width, bottom: top + height };
    },
  };
  const sandbox = {
    cfg: { dockVisible: true, tasksOn: true, dockX: null, dockY: 120, ...initial },
    innerWidth: 1000, innerHeight: 800,
    document: {
      readyState: 'complete', getElementById: id => id === 'edgeDock' ? dock : null,
      addEventListener: (type, callback) => add(documentListeners, type, callback),
      removeEventListener: (type, callback) => documentListeners.get(type)?.delete(callback),
    },
    requestAnimationFrame(callback) { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout(callback) { const id = ++sequence; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    saveCfg() { calls.save++; },
    expandForOverlay() { calls.depth++; }, shrinkFromOverlay() { calls.depth--; },
    beginOverlayDrag() { calls.begin++; }, endOverlayDrag() { calls.end++; },
    armGrabCursor() {}, disarmGrabCursor() { calls.disarm++; },
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (type, callback) => add(windowListeners, type, callback);
  sandbox.removeEventListener = (type, callback) => windowListeners.get(type)?.delete(callback);
  if (options.area) sandbox.getOverlayWorkArea = (_x, _y, _width, _height, primary) => {
    assert.equal(primary, true, 'the rail must always select the primary display');
    return options.area;
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/pet/pet-dock.js'), 'utf8'), sandbox);
  sandbox._syncSidebar();
  const fire = (type, x, y, pointerId = 1) => {
    const listeners = type === 'pointerdown' ? dockListeners : documentListeners;
    for (const callback of [...(listeners.get(type) || [])]) {
      callback({ type, button: 0, pointerId, clientX: x, clientY: y, target: { closest: () => null } });
    }
  };
  const frame = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback()); };
  const snapshot = () => ({ ...dock.style, floating: classes.has('floating') });
  const start = () => {
    const { left, top } = dock.getBoundingClientRect();
    fire('pointerdown', left + 8, top + 8);
    return { x: left + 8, y: top + 8 };
  };
  return { sandbox, dock, calls, frames, documentListeners, windowListeners, fire, frame, snapshot, start };
}

test('a panel drag without desktop metadata preserves the saved desktop position', () => {
  const h = boot({ dockX: 840, dockY: 520 });
  h.sandbox.hasOverlayDisplayInfo = () => false;
  h.sandbox.innerWidth = 360;
  h.sandbox.innerHeight = 440;
  h.sandbox._syncSidebar();
  const point = h.start();
  h.fire('pointermove', point.x - 150, point.y - 65);
  h.frame();
  const moved = h.snapshot();
  assert.equal(moved.left, '174px');
  assert.equal(moved.top, '80px');
  h.fire('pointerup', point.x - 150, point.y - 65);
  assert.deepEqual(h.snapshot(), moved);
  h.sandbox._syncSidebar();
  for (const cb of h.windowListeners.get('overlay-displays-changed')) cb();
  assert.deepEqual(h.snapshot(), moved);
  assert.equal(h.calls.save, 0);
  assert.equal(h.calls.depth, 0);
  assert.equal(h.sandbox.cfg.dockX, 840);
  assert.equal(h.sandbox.cfg.dockY, 520);
  h.sandbox.hasOverlayDisplayInfo = () => true;
  h.sandbox.innerWidth = 1000;
  h.sandbox.innerHeight = 800;
  h.sandbox._syncSidebar();
  assert.equal(h.snapshot().left, '840px');
  assert.equal(h.snapshot().top, '520px');
  h.start();
  h.fire('pointermove', point.x - 200, point.y - 160);
  h.fire('pointerup', point.x - 200, point.y - 160);
  assert.equal(h.calls.save, 1);
});

test('blur releases a pending or moving dock capture and keeps the gesture reusable', () => {
  const h = boot({ dockVisible: true }); let released = 0;
  h.sandbox.captureOverlayPointer = () => () => released++;
  const point = h.start();
  h.fire('pointermove', point.x - 200, point.y + 50);
  for (const cb of [...h.windowListeners.get('blur')]) cb();
  assert.equal(released, 1);
  assert.equal(h.calls.depth, 0);
  assert.equal(h.frames.size, 0);
  h.start(); h.fire('pointerup', 0, 0);
  assert.equal(released, 2);
});

test('a missing dock preference stays hidden until explicitly enabled', () => {
  const h = boot({ dockVisible: undefined });
  assert.equal(h.dock.classList.contains('show'), false);
  assert.equal(h.dock.firstElementChild, null);
  assert.equal(h.calls.save, 0);
  h.sandbox.cfg.dockVisible = true;
  h.sandbox._syncSidebar();
  assert.equal(h.dock.classList.contains('show'), true);
  assert.ok(h.dock.firstElementChild);
  assert.equal(h.calls.save, 0, 'visibility refresh must not rewrite the explicit preference');
});

test('a saved dock outside the primary viewport is displayed without rewriting preferences', () => {
  const initial = { dockX: 2500, dockY: 900, petVisible: true, theme: 'dark' };
  const expected = { dockVisible: true, tasksOn: true, dockX: null, dockY: 120, ...initial };
  const h = boot(initial);
  assert.deepEqual(h.sandbox.cfg, expected);
  assert.equal(h.calls.save, 0, 'primary-screen fallback must not publish the full configuration');
  assert.equal(h.dock.getBoundingClientRect().left, 964);
  assert.equal(h.dock.getBoundingClientRect().top, 325);
  for (let i = 0; i < 3; i++) {
    h.sandbox._syncSidebar();
    for (const cb of h.windowListeners.get('overlay-displays-changed')) cb();
  }
  assert.deepEqual(h.sandbox.cfg, expected);
  assert.equal(h.calls.save, 0);

  h.sandbox.innerWidth = 3200;
  h.sandbox.innerHeight = 1400;
  h.sandbox._syncSidebar();
  assert.equal(h.dock.getBoundingClientRect().left, 2500);
  assert.equal(h.dock.getBoundingClientRect().top, 900);
  assert.deepEqual(h.sandbox.cfg, expected, 'the original floating position remains available');
  assert.equal(h.calls.save, 0);
});

test('a valid saved dock position near the current right edge snaps without publishing settings', () => {
  const h = boot({ dockX: 950 });
  assert.equal(h.sandbox.cfg.dockX, 950);
  assert.equal(h.dock.getBoundingClientRect().left, 964);
  assert.equal(h.calls.save, 0);
  h.sandbox._syncSidebar();
  assert.equal(h.calls.save, 0);
});

test('dragging a dock after primary-screen fallback saves the new user position', () => {
  const h = boot({ dockX: 2500, dockY: 900, theme: 'dark' });
  assert.equal(h.calls.save, 0);
  const origin = h.start();
  h.fire('pointermove', origin.x - 120, origin.y - 30);
  h.frame();
  assert.equal(h.sandbox.cfg.dockX, 2500, 'drawing the drag must not replace the saved position');
  h.fire('pointerup', origin.x - 120, origin.y - 30);
  assert.equal(h.sandbox.cfg.dockX, 844);
  assert.equal(h.sandbox.cfg.dockY, 295);
  assert.equal(h.sandbox.cfg.theme, 'dark');
  assert.equal(h.calls.save, 1);
  assert.equal(h.calls.depth, 0);
});

test('default rail centers on the primary work area clear of menu bars and taskbars at each UI scale', () => {
  for (const scale of [0.8, 1, 1.25]) {
    const area = { x: 48, y: 28, width: 852, height: 712 };
    const h = boot({ dockX: null, dockY: null }, { area, scale });
    const rect = h.dock.getBoundingClientRect();
    assert.ok(rect.right <= area.x + area.width && area.x + area.width - rect.right < 1);
    assert.ok(Math.abs((rect.top + rect.bottom) / 2 - (area.y + area.height / 2)) <= 0.5);
    assert.ok(rect.left >= area.x && rect.top >= area.y && rect.bottom <= area.y + area.height);
    assert.equal(h.dock.style.transformOrigin, 'top left');
    assert.equal(h.calls.save, 0);
  }
});

test('secondary-screen and taskbar-overlapping saved positions fall back without changing any preferences', () => {
  const area = { x: 0, y: 30, width: 900, height: 700 };
  for (const saved of [{ dockX: 2500, dockY: 400 }, { dockX: -20, dockY: 400 },
    { dockX: 600, dockY: 650 }, { dockX: NaN, dockY: 400 }, { dockX: null, dockY: 4 }]) {
    const h = boot({ ...saved, theme: 'dark', petVisible: true }, { area });
    const before = { ...h.sandbox.cfg };
    assert.equal(h.dock.getBoundingClientRect().left, 864);
    assert.equal(h.dock.getBoundingClientRect().top, 305);
    for (const cb of h.windowListeners.get('overlay-displays-changed')) cb();
    assert.deepEqual(h.sandbox.cfg, before);
    assert.equal(h.calls.save, 0);
  }
});

test('the primary work area is intersected with the real native viewport', () => {
  const h = boot({ dockX: null, dockY: null }, {
    area: { x: -20, y: -30, width: 1800, height: 1500 }, scale: 1.25,
  });
  const rect = h.dock.getBoundingClientRect();
  assert.equal(rect.right, 1000);
  assert.ok(rect.left >= 0 && rect.top >= 0 && rect.bottom <= 800);
  assert.ok(Math.abs((rect.top + rect.bottom) / 2 - 400) <= 0.5);
  assert.equal(h.calls.save, 0);
});

test('a larger viewport never restores a saved secondary position while primary metadata remains unchanged', () => {
  const h = boot({ dockX: 2500, dockY: 400 }, { area: { x: 0, y: 30, width: 1000, height: 700 } });
  h.sandbox.innerWidth = 3200;
  for (const cb of h.windowListeners.get('resize')) cb();
  assert.equal(h.dock.getBoundingClientRect().left, 964);
  assert.equal(h.sandbox.cfg.dockX, 2500);
  assert.equal(h.calls.save, 0);
});

test('dragging is constrained to the primary work area and saves only the explicit release', () => {
  const area = { x: 50, y: 30, width: 850, height: 700 };
  const h = boot({ dockX: null, dockY: null }, { area, scale: 1.25 });
  const point = h.start();
  h.fire('pointermove', point.x + 3000, point.y + 3000); h.frame();
  assert.equal(h.dock.getBoundingClientRect().right, 900);
  assert.ok(h.dock.getBoundingClientRect().bottom <= 730);
  assert.equal(h.calls.save, 0);
  h.fire('pointerup', point.x + 3000, point.y + 3000);
  assert.equal(h.sandbox.cfg.dockX, null);
  assert.equal(h.sandbox.cfg.dockY, 542);
  assert.equal(h.calls.save, 1);
  const again = h.start();
  h.fire('pointermove', again.x - 3000, again.y - 3000); h.frame();
  assert.equal(h.dock.getBoundingClientRect().left, 50);
  assert.equal(h.dock.getBoundingClientRect().top, 30);
  h.fire('pointerup', again.x - 3000, again.y - 3000);
  assert.equal(h.sandbox.cfg.dockX, 50);
  assert.equal(h.sandbox.cfg.dockY, 30);
  assert.equal(h.calls.save, 2);
});

test('hidden refreshes do not measure the rail and showing again retains a valid primary position', () => {
  const h = boot({ dockX: 200, dockY: 300 }, { area: { x: 40, y: 30, width: 900, height: 700 } });
  const before = h.snapshot();
  h.sandbox.cfg.dockVisible = false; h.sandbox._syncSidebar();
  for (const name of ['resize', 'overlay-displays-changed']) {
    for (const cb of h.windowListeners.get(name)) cb();
  }
  assert.equal(h.calls.hiddenMeasures, 0);
  assert.equal(h.calls.save, 0);
  h.sandbox.cfg.dockVisible = true; h.sandbox._syncSidebar();
  assert.deepEqual(h.snapshot(), before);
  assert.equal(h.calls.hiddenMeasures, 0);
});

test('task/config sidebar refresh preserves the in-flight drag position and floating shape', () => {
  for (const dockX of [null, 500]) {
    const h = boot({ dockX });
    const origin = h.start();
    h.fire('pointermove', origin.x - 120, origin.y + 30);
    h.frame();
    const during = h.snapshot();
    const button = h.dock.firstElementChild;
    for (let i = 0; i < 30; i++) {
      h.sandbox._syncSidebar();
      h.sandbox.updateNoticeBadge();
    }
    assert.deepEqual(h.snapshot(), during, 'a background refresh must not restore saved coordinates');
    assert.equal(h.dock.firstElementChild, button, 'refresh must preserve button nodes');
    assert.equal(h.calls.writes, 1);
    h.fire('pointerup', origin.x - 120, origin.y + 30);
    h.sandbox._syncSidebar();
    assert.deepEqual(h.snapshot(), during, 'release persists the current drag position');
    assert.equal(h.calls.depth, 0);
  }
});

test('hiding the dock during a drag immediately hides it and closes the gesture', () => {
  for (const preference of ['dockVisible', 'tasksOn']) {
    const h = boot();
    const origin = h.start();
    h.fire('pointermove', origin.x - 100, origin.y + 20);
    // Hide before the queued drawing frame: no stale frame may move a hidden dock.
    h.sandbox.cfg[preference] = false;
    h.sandbox._syncSidebar();
    assert.equal(h.dock.classList.contains('show'), false);
    assert.equal(h.calls.depth, 0, 'hidden dock must release overlay interaction');
    assert.equal(h.calls.begin, h.calls.end, 'drag shape mode must be balanced');
    assert.equal(h.frames.size, 0);
    for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
      assert.equal(h.documentListeners.get(type)?.size || 0, 0, type + ' listener must be removed');
    }
    assert.ok(h.calls.disarm > 0, 'hiding without pointerup must restore the cursor');
    const hidden = h.snapshot();
    h.fire('pointermove', origin.x - 200, origin.y + 80);
    h.fire('pointerup', origin.x - 200, origin.y + 80);
    h.frame();
    assert.deepEqual(h.snapshot(), hidden);

    h.sandbox.cfg[preference] = true;
    h.sandbox._syncSidebar();
    assert.equal(h.dock.classList.contains('show'), true);
    const again = h.start();
    h.fire('pointermove', again.x - 40, again.y + 10);
    h.fire('pointercancel', again.x - 40, again.y + 10);
    assert.equal(h.calls.depth, 0);
    assert.equal(h.calls.begin, 2);
    assert.equal(h.calls.end, 2);
    assert.equal(h.frames.size, 0);
  }
});

test('pointer cancellation saves the pending frame and the next drag starts cleanly', () => {
  const h = boot();
  const origin = h.start();
  h.fire('pointermove', origin.x - 100, origin.y + 20);
  h.fire('pointercancel', origin.x - 100, origin.y + 20);
  assert.equal(h.sandbox.cfg.dockX, 864);
  assert.equal(h.sandbox.cfg.dockY, 140);
  assert.equal(h.frames.size, 0);
  assert.equal(h.calls.depth, 0);
  const again = h.start();
  h.fire('pointermove', again.x - 80, again.y + 30);
  h.frame();
  h.sandbox._syncSidebar();
  assert.equal(h.dock.getBoundingClientRect().left, 784);
  h.fire('pointerup', again.x - 80, again.y + 30);
  assert.equal(h.sandbox.cfg.dockX, 784);
  assert.equal(h.sandbox.cfg.dockY, 170);
  assert.equal(h.calls.save, 2);
  assert.equal(h.calls.begin, 2);
  assert.equal(h.calls.end, 2);
  assert.equal(h.calls.depth, 0);
});

test('another pointer cannot replace or end the active drag', () => {
  const h = boot();
  const origin = h.start();
  h.fire('pointerdown', origin.x - 300, origin.y + 50, 2);
  h.fire('pointermove', origin.x - 300, origin.y + 50, 2);
  h.fire('pointerup', origin.x - 300, origin.y + 50, 2);
  assert.equal(h.calls.begin, 0);
  h.fire('pointermove', origin.x - 100, origin.y + 20);
  h.frame();
  const position = h.snapshot();
  h.fire('pointercancel', origin.x - 300, origin.y + 50, 2);
  h.sandbox._syncSidebar();
  assert.deepEqual(h.snapshot(), position);
  assert.equal(h.calls.depth, 1);
  h.fire('pointerup', origin.x - 100, origin.y + 20);
  assert.equal(h.sandbox.cfg.dockX, 864);
  assert.equal(h.calls.depth, 0);
  assert.equal(h.calls.begin, 1);
  assert.equal(h.calls.end, 1);
});

test('hiding before the drag threshold releases listeners without opening drag mode', () => {
  const h = boot();
  h.start();
  h.sandbox.cfg.dockVisible = false;
  h.sandbox._syncSidebar();
  assert.equal(h.dock.classList.contains('show'), false);
  assert.equal(h.calls.begin, 0);
  assert.equal(h.calls.end, 0);
  assert.equal(h.calls.depth, 0);
  assert.equal(h.calls.save, 0);
  assert.equal(h.documentListeners.get('pointermove').size, 0);
  assert.ok(h.calls.disarm > 0);
});
