'use strict';

/*
 * Simulate real overlay drag code with representative geometry. Assert complete element
 * coverage, no full-window region, bounded IPC updates, and precise shape restoration on
 * release.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const VIEW_W = 2560, VIEW_H = 1440;

function makeEl(id, x, y, w, h) {
  return {
    id,
    _x: x, _y: y, _w: w, _h: h,
    _style: {},
    classList: { contains: () => false },
    getBoundingClientRect() {
      return { left: this._x, top: this._y, right: this._x + this._w, bottom: this._y + this._h,
               width: this._w, height: this._h, x: this._x, y: this._y };
    },
  };
}

function boot(bridge = {}) {
  const shapeCalls = [];               // Record each applied region snapshot.
  const visualCalls = [];
  const priorityCalls = [];
  let clock = 0, sequence = 0;
  const frames = new Map(), timers = new Map();
  let observer;
  const sandbox = {
    console,
    Date: class extends Date { static now() { return clock; } }, Math, Number, Array, Set, Map, JSON, String, Object, Promise,
    setTimeout: (cb, delay) => { const id = ++sequence; timers.set(id, { cb, due: clock + delay }); return id; },
    clearTimeout: id => timers.delete(id),
    requestAnimationFrame: cb => { const id = ++sequence; frames.set(id, cb); return id; },
    cancelAnimationFrame: id => frames.delete(id),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Map(); observer = this; }
      observe(target, options) { this.targets.set(target, options); }
      disconnect() { this.targets.clear(); }
    },
    CustomEvent: class {},
    getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...el._style }),
  };
  const dock = makeEl('edgeDock', VIEW_W - 40, 400, 36, 500);
  const pet = makeEl('pet', VIEW_W - 100, VIEW_H - 100, 72, 72);
  sandbox.document = {
    body: {},
    readyState: 'complete',
    getElementById: (id) => (id === 'pet' ? pet : null),
    querySelector: (sel) => (sel === '.edge-dock.show' ? dock : null),
    querySelectorAll: (sel) => (sel === '.edge-dock' ? [dock] : []),
    addEventListener: () => {},
  };
  sandbox.soduWorkAPI = {
    setOverlayShape: (rects, visualRects, petPriorityRects) => {
      shapeCalls.push(rects.map((r) => ({ ...r })));
      visualCalls.push(visualRects?.map((r) => ({ ...r })));
      priorityCalls.push(Array.from(petPriorityRects || [], r => ({ ...r })));
    },
    setIgnoreMouseEvents: () => {},
    setAlwaysOnTop: () => {},
    ...bridge,
  };
  sandbox.window = sandbox;
  sandbox.innerWidth = VIEW_W;
  sandbox.innerHeight = VIEW_H;
  sandbox.addEventListener = () => {};
  sandbox.dispatchEvent = () => {};
  vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'electron.js'), 'utf8');
  vm.runInContext(src, sandbox, { filename: 'core/electron.js' });
  const frame = () => { const q = [...frames.values()]; frames.clear(); for (const cb of q) cb(); };
  const advance = ms => {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.due <= clock) { timers.delete(id); timer.cb(); }
    }
  };
  return { sandbox, shapeCalls, visualCalls, priorityCalls, frame, advance, frames, timers, dock, pet, observer };
}

const contains = (rects, el) => rects.some((r) =>
  el._x >= r.x && el._y >= r.y &&
  el._x + el._w <= r.x + r.width && el._y + el._h <= r.y + r.height);
const fullWindow = (r) => r.width >= VIEW_W && r.height >= VIEW_H;

test('the pet, rail and their drag tiles never enter the keyboard map, even beside a menu', () => {
  const maps = [];
  const { sandbox, frame, pet, dock } = boot({
    setOverlayShape: (_input, _visual, _priority, keyboard) => maps.push(Array.from(keyboard)),
  });
  frame();
  assert.deepEqual(maps.at(-1), []);
  sandbox.beginOverlayDrag(); frame();
  assert.deepEqual(maps.at(-1), []);
  sandbox.endOverlayDrag(); frame();
  const panel = makeEl('menu', 40, 50, 100, 80);
  const original = sandbox.document.querySelector;
  let type = 'ctx-menu';
  panel.matches = selector => selector.split(',').includes('.' + type);
  sandbox.document.querySelector = selector => selector === '.' + type + '.show' ? panel : original(selector);
  sandbox.requestOverlayShapeSync(0); frame();
  const keyboard = maps.at(-1);
  assert.equal(keyboard.length, 1);
  assert.ok(contains(keyboard, panel));
  assert.ok(!contains(keyboard, pet) && !contains(keyboard, dock));
  // Identical input and painting geometry, but the replacement is pointer-only.
  type = 'pet-bubble.show.undoable';
  sandbox.document.querySelector = selector => selector === '.pet-bubble.show.undoable' ? panel : original(selector);
  sandbox.requestOverlayShapeSync(0); frame();
  assert.deepEqual(maps.at(-1), []);
});

test('a hidden renderer reports geometry when animation frames stop, then stops idle scheduling', () => {
  const { sandbox, shapeCalls, frame, advance, frames, timers, pet, dock } = boot();
  pet._w = pet._h = dock._w = dock._h = 0;
  sandbox.document.visibilityState = 'visible'; // backgroundThrottling:false does not prove frames are running.
  const stalledFrame = [...frames.values()][0];
  advance(100);
  assert.equal(shapeCalls.length, 1, 'the timer reports the empty initial shape without a paint frame');
  assert.equal(shapeCalls[0].length, 0);
  stalledFrame();
  assert.equal(shapeCalls.length, 1, 'a late frame from the same race cannot report twice');
  for (let i = 0; i < 6; i++) advance(100);
  assert.equal(timers.size, 0, 'settled geometry does not leave a background polling timer');
  assert.equal(frames.size, 0, 'the unused frame is canceled after the tracking interval');

  pet._w = pet._h = 72;
  sandbox.requestOverlayShapeSync(0, true);
  advance(100);
  assert.equal(shapeCalls.length, 2);
  assert.ok(contains(shapeCalls.at(-1), pet), 'new visible content wakes the native window without rAF');
  assert.equal(timers.size, 0);
  assert.equal(frames.size, 0);

  sandbox.requestOverlayShapeSync(0, true);
  frame();
  assert.equal(shapeCalls.length, 3, 'normal frames still report immediately');
  assert.equal(timers.size, 0, 'a delivered frame cancels its fallback timer');
  advance(100);
  assert.equal(shapeCalls.length, 3);
});

for (const surface of [{ id: 'petBubble', css: 'pet-bubble', action: 'undoable' },
  { id: 'deskToast', css: 'desk-toast', action: 'actionable' }]) {
test(surface.id + ' without a pet or dock remains visible and does not capture pointer input', () => {
  const { sandbox, shapeCalls, visualCalls, frame, dock, pet } = boot();
  pet._w = pet._h = dock._w = dock._h = 0;
  const bubble = makeEl(surface.id, 8, 12, 200, 60);
  let shown = false, clickable = false;
  const original = sandbox.document.querySelector;
  sandbox.document.querySelector = selector => {
    if (selector === '.' + surface.css + '.show') return shown ? bubble : null;
    if (selector === '.' + surface.css + '.show.' + surface.action) return shown && clickable ? bubble : null;
    return original(selector);
  };
  const originalAll = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = selector => selector === '.pet-bubble.show,.desk-toast.show'
    ? shown ? [bubble] : [] : originalAll(selector);
  frame();
  assert.equal(shapeCalls.at(-1).length, 0);
  assert.equal(visualCalls.at(-1).length, 0, 'an idle overlay has no visual region');

  shown = true;
  sandbox.requestOverlayShapeSync(0); frame();
  assert.equal(shapeCalls.at(-1).length, 0, 'ordinary feedback must remain pointer-transparent');
  assert.ok(contains(visualCalls.at(-1), bubble), 'the bubble can wake an otherwise empty overlay');
  const count = visualCalls.length;
  sandbox.requestOverlayShapeSync(0); frame();
  assert.equal(visualCalls.length, count, 'unchanged visual geometry is deduplicated');

  clickable = true;
  sandbox.requestOverlayShapeSync(0); frame();
  assert.ok(contains(shapeCalls.at(-1), bubble), 'an undo action still receives input');
  assert.equal(visualCalls.at(-1).length, 1, 'clickable bubbles are not duplicated in the native shape');

  shown = false;
  sandbox.requestOverlayShapeSync(0); frame();
  assert.equal(shapeCalls.at(-1).length, 0);
  assert.equal(visualCalls.at(-1).length, 0, 'expiry removes the last visual region');
});
}

test('capture starts on press and preserves the original button target through fast moves', () => {
  const transitions = [], listeners = new Map();
  const { sandbox } = boot({ setOverlayDragging: flag => transitions.push(flag) });
  const captures = [], releases = [];
  const button = {
    setPointerCapture: id => captures.push(id), releasePointerCapture: id => releases.push(id),
    addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key),
  };
  let lost = 0;
  const release = sandbox.captureOverlayPointer({ pointerId: 4, target: button }, () => lost++);
  assert.deepEqual(captures, [4]);
  assert.deepEqual(transitions, [true], 'hold input before movement or a renderer frame');
  listeners.get('lostpointercapture')({ pointerId: 8 });
  assert.equal(lost, 0);
  listeners.get('lostpointercapture')({ pointerId: 4 });
  assert.equal(lost, 1);
  release(); release();
  assert.deepEqual(releases, [4]);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(listeners.size, 0);
});

test('released widgets cannot remain in a gap between uneven displays', () => {
  const { sandbox } = boot();
  sandbox.rememberOverlayDisplays({ displays: [
    { x: 0, y: 0, width: 1000, height: 1000 }, { x: 1000, y: 300, width: 800, height: 600 },
  ] });
  assert.deepEqual({ ...sandbox.clampOverlayPosition(1200, 50, 80, 80) }, { x: 1200, y: 300 });
  assert.deepEqual({ ...sandbox.clampOverlayPosition(1500, 400, 80, 80) }, { x: 1500, y: 400 });
});

test('拖动全程：不裁切、不整窗、IPC 个位数，松手恢复精确形状', () => {
  const { sandbox, shapeCalls, frame, dock } = boot();
  frame();                                       // Flush the initial queued shape update.
  assert.ok(shapeCalls.length >= 1, '启动要报一次初始形状');
  assert.ok(contains(shapeCalls.at(-1), dock), '初始形状要含竖条');

  sandbox.window.beginOverlayDrag();
  frame();                                       // Create the first padded drag region.
  const dragStartCalls = shapeCalls.length;
  assert.ok(contains(shapeCalls.at(-1), dock), '方块必须含竖条');

  // Simulate a 600px diagonal drag at 8px per frame and 60fps.
  for (let i = 0; i < 75; i++) {
    dock._x -= 8; dock._y += 2;
    sandbox.window.requestOverlayShapeSync(0);   // Invoke the path normally triggered by MutationObserver.
    frame();
    const applied = shapeCalls.at(-1);
    assert.ok(contains(applied, dock), `第${i}帧竖条被裁出形状（②那条线回来了）`);
    for (const r of applied) assert.ok(!fullWindow(r), `第${i}帧出现整窗矩形（③整屏闪回来了）`);
  }
  const ipcDuringDrag = shapeCalls.length - dragStartCalls;
  assert.ok(ipcDuringDrag >= 1, '拖了 600px 至少要跳一次方块');
  assert.ok(ipcDuringDrag <= 10, `75 帧里 IPC 了 ${ipcDuringDrag} 次，回到①每帧重算了`);

  sandbox.window.endOverlayDrag();
  frame();
  const finalRects = shapeCalls.at(-1);
  assert.ok(contains(finalRects, dock), '松手后形状要含竖条');
  const dockRect = finalRects.find((r) => r.width < 36 + 40 && r.x <= dock._x && r.x + r.width >= dock._x + dock._w);
  assert.ok(dockRect, '松手后必须回到精确形状（小 pad），不能留着大方块');
});

test('静止时不产生多余 IPC；新元素在拖动中出现也会进形状', () => {
  const { sandbox, shapeCalls, frame } = boot();
  frame();
  const base = shapeCalls.length;
  for (let i = 0; i < 20; i++) { sandbox.window.requestOverlayShapeSync(0); frame(); }
  assert.equal(shapeCalls.length, base, '什么都没动，一次 IPC 都不该发');

  sandbox.window.beginOverlayDrag();
  frame();
  // Show a notification bubble during dragging.
  const bubble = makeEl('bubble', 900, 900, 200, 60);
  const origQS = sandbox.document.querySelector;
  sandbox.document.querySelector = (sel) => (sel === '.pet-bubble.show.undoable' ? bubble : origQS(sel));
  sandbox.window.requestOverlayShapeSync(0);
  frame();
  assert.ok(contains(shapeCalls.at(-1), bubble), '拖动中新出现的元素也要有形状（否则隐形）');
  sandbox.window.endOverlayDrag();
});

test('CSS 缩放和小数坐标抖动只更新精确命中，不逐帧改变原生区域，停止后恢复精确边界', () => {
  const { sandbox, shapeCalls, visualCalls, priorityCalls, frame, pet } = boot();
  frame();
  const start = shapeCalls.length;
  for (let i = 0; i < 60; i++) {
    pet._x = VIEW_W - 100 + Math.sin(i) * .8;
    pet._w = 72 + Math.sin(i / 5) * 5;
    sandbox.window.requestOverlayShapeSync(500);
    frame();
    assert.ok(contains(shapeCalls.at(-1), pet), '动画每一帧都必须留在原生可见区域内');
    assert.ok(shapeCalls.at(-1).every(r => !fullWindow(r)), '不能把整张透明合成面暴露出来');
    assert.deepEqual(priorityCalls.at(-1), [{ x: pet._x, y: pet._y, width: pet._w, height: pet._h }],
      '前台重叠命中必须跟随实际实体边界，不能复用原生绘制envelope');
  }
  const distinctShapes = new Set(shapeCalls.slice(start).map((rects, index) => JSON.stringify([rects, visualCalls[start + index]])));
  assert.ok(distinctShapes.size <= 3, '60 帧小幅动画最多调整三次原生绘制区域，实际 ' + distinctShapes.size);
  sandbox._syncOverlayShape(true);
  const r = shapeCalls.at(-1).find(rect => rect.x < pet._x && rect.width < 120);
  assert.equal(r.x, Math.floor(pet._x - 6));
  assert.equal(r.width, Math.ceil(pet._x + pet._w + 6) - r.x);
  const settled = shapeCalls.length;
  for (let i = 0; i < 20; i++) sandbox._syncOverlayShape(true);
  assert.equal(shapeCalls.length, settled);
  sandbox.window.requestOverlayShapeSync(0, true); frame();
  assert.equal(shapeCalls.length, settled + 1, '失焦停放后的强制上报不能被去重吞掉');
});

test('removed overlay panels release both mutation and resize observation targets', () => {
  const { sandbox } = boot();
  const mutations = new Set(), sizes = new Set(); let ephemeral = null;
  sandbox._mo = { observe: el => mutations.add(el), disconnect: () => mutations.clear() };
  sandbox._shapeRO = { observe: el => sizes.add(el), unobserve: el => sizes.delete(el) };
  sandbox._observedInteractive = new Set();
  const original = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = selector => selector === '.panel' ? (ephemeral ? [ephemeral] : []) : original(selector);
  sandbox._observeInteractive();
  const baseline = { mutations: mutations.size, sizes: sizes.size };
  for (let i = 0; i < 1000; i++) {
    ephemeral = { id: 'removed-panel-' + i }; sandbox._observeInteractive();
    assert.equal(sizes.size, baseline.sizes + 1);
    ephemeral = null; sandbox._observeInteractive();
    assert.equal(sizes.size, baseline.sizes); assert.equal(mutations.size, baseline.mutations);
  }
});

test('rail controls created after startup are observed and release priority on visibility changes or replacement', () => {
  const { sandbox, observer, frame, pet, dock, priorityCalls } = boot();
  pet._style.display = 'none';
  let controls = [];
  const originalAll = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = selector =>
    ['.edge-dock .ed-grip', '.edge-dock .ed-view', '.edge-dock.show .ed-grip,.edge-dock.show .ed-view'].includes(selector)
      ? controls : originalAll(selector);
  assert.equal(observer.targets.get(dock).childList, true, 'paintDock creates controls after the observer binds');
  const control = makeEl('action', dock._x + 4, dock._y + 25, 28, 28);
  control.parentElement = dock;
  controls = [control];
  observer.callback([{ type: 'childList', target: dock }]); frame();
  assert.equal(priorityCalls.at(-1).length, 1);
  const options = observer.targets.get(control);
  assert.equal(options.attributes, true);
  assert.ok(options.attributeFilter.includes('hidden'));
  control._style.display = 'none';
  observer.callback([{ type: 'attributes', target: control, attributeName: 'hidden' }]); frame();
  assert.equal(priorityCalls.at(-1).length, 0, 'visibility changes remove an old target without a parent resize');
  control._style.display = 'block';
  observer.callback([{ type: 'attributes', target: control, attributeName: 'style' }]); frame();
  assert.equal(priorityCalls.at(-1).length, 1);
  controls = [];
  observer.callback([{ type: 'childList', target: dock }]); frame();
  assert.equal(observer.targets.has(control), false, 'removed controls cannot retain observation or hit priority');
  assert.equal(priorityCalls.at(-1).length, 0);
});

test('late startup revision query resends unchanged geometry for the current navigation', async () => {
  let resolveQuery;
  const { shapeCalls, frame } = boot({ getOverlayShape: () => new Promise(resolve => { resolveQuery = resolve; }) });
  frame();
  const initial = shapeCalls.at(-1);
  const count = shapeCalls.length;
  resolveQuery({ supported: true, revision: 5, awaitingShape: true });
  await Promise.resolve();
  frame();
  assert.equal(shapeCalls.length, count + 1, 'geometry dedup must not suppress the new revision acknowledgement');
  assert.deepEqual(shapeCalls.at(-1), initial, 'a new revision must not enlarge visible native regions');
});

test('closed pet ring cannot intercept the chat editor beneath its invisible buttons', () => {
  const { sandbox, frame, shapeCalls, pet } = boot();
  const ring = makeEl('ring-action', 600, 600, 36, 36);
  let opened = false;
  pet.classList.contains = name => name === 'ring-open' && opened;
  const query = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = selector => selector === '.ring-btn' ? [ring]
    : ['.pet.ring-open .ring-btn', '#pet.ring-open .ring-btn'].includes(selector) ? (opened ? [ring] : []) : query(selector);
  const refresh = () => { sandbox.requestOverlayShapeSync(0, true); frame(); };
  refresh();
  assert.equal(contains(shapeCalls.at(-1), ring), false, 'closed ring geometry must be excluded from native hit regions');
  assert.equal(sandbox.isPointInteractive(615, 615), false);
  opened = true; refresh();
  assert.equal(contains(shapeCalls.at(-1), ring), true, 'open ring actions remain usable');
  assert.equal(sandbox.isPointInteractive(615, 615), true);
  opened = false; refresh();
  assert.equal(contains(shapeCalls.at(-1), ring), false, 'closing restores passthrough without moving the pet');
  assert.equal(sandbox.isPointInteractive(615, 615), false);
});

test('a transparent companion keeps the ring bridge only while open and the silhouette keeps priority', () => {
  const { sandbox, frame, pet, shapeCalls, visualCalls, priorityCalls } = boot();
  let hovered = false, enabled = false;
  const lookup = sandbox.document.getElementById;
  sandbox.document.getElementById = id => id === 'petRing'
    ? { getClientRects: () => enabled ? [{}] : [] } : lookup(id);
  pet.classList.contains = name => name === 'ring-open' && hovered;
  const center = { x: pet._x + 21, y: pet._y + 18, width: 30, height: 36 };
  sandbox.CompanionHost = { hitRects: () => [center] };
  for ([hovered, enabled] of [[false, false], [true, false], [true, true], [false, true]]) {
    const opened = hovered && enabled;
    sandbox.requestOverlayShapeSync(0, true);
    frame();
    assert.equal(sandbox.isPointInteractive(pet._x + 2, pet._y + 3), opened);
    assert.equal(sandbox.isPointInteractive(pet._x - 22, pet._y + 36), opened);
    assert.equal(sandbox.isPointInteractive(pet._x + 36, pet._y + 36), true);
    assert.equal(contains(shapeCalls.at(-1), pet), opened);
    assert.equal(contains(visualCalls.at(-1), pet), true);
    assert.deepEqual(priorityCalls.at(-1), [center]);
  }
});

function addUnreadBadge({ sandbox, pet, observer }) {
  const badge = makeEl('petUnreadBadge', pet._x + pet._w - 18.5, pet._y - 4.5, 22.5, 22.5);
  badge.parentElement = pet;
  const lookup = sandbox.document.getElementById, query = sandbox.document.querySelectorAll;
  sandbox.document.getElementById = id => id === badge.id ? badge : lookup(id);
  sandbox.document.querySelectorAll = selector => selector === '#petUnreadBadge' ? [badge] : query(selector);
  observer.callback([{ type: 'childList', target: sandbox.document.body }]);
  return badge;
}

test('the unread button has independent exact input and overlap priority outside the silhouette', () => {
  const h = boot();
  const { sandbox, frame, pet, observer, shapeCalls, visualCalls, priorityCalls } = h;
  const badge = addUnreadBadge(h);
  const body = { x: pet._x + 24, y: pet._y + 18, width: 20, height: 34 };
  sandbox.CompanionHost = { hitRects: () => [body] };
  const show = visible => {
    badge.hidden = !visible;
    observer.callback([{ type: 'attributes', target: badge, attributeName: 'hidden' }]);
    frame();
  };
  assert.ok(observer.targets.get(badge).attributeFilter.includes('hidden'));
  show(false);
  assert.deepEqual(priorityCalls.at(-1), [body]);
  assert.equal(visualCalls.at(-1).length, 2, 'no separate painting region while the count is hidden');
  assert.equal(sandbox.isPointInteractive(badge._x + 10, badge._y + 10), false);
  show(true);
  const exact = { x: badge._x, y: badge._y, width: badge._w, height: badge._h };
  assert.equal(visualCalls.at(-1).length, 3);
  assert.ok(contains(visualCalls.at(-1), badge));
  assert.deepEqual(shapeCalls.at(-1).find(r => r.x === exact.x), exact);
  assert.deepEqual(priorityCalls.at(-1), [exact, body]);
  assert.equal(sandbox.isPointInteractive(badge._x + 10, badge._y + 10), true);
  assert.equal(sandbox.isPointInteractive(badge._x - 1, badge._y + 10), false, 'the margin passes clicks through');
  badge._x -= 12; badge._w += 12;
  sandbox.requestOverlayShapeSync(0); frame();
  assert.ok(contains(priorityCalls.at(-1), badge), 'a wider count remains fully clickable');
  show(false);
  assert.deepEqual(priorityCalls.at(-1), [body]);
  assert.equal(contains(shapeCalls.at(-1), badge), false);
  assert.equal(sandbox.isPointInteractive(badge._x + 10, badge._y + 10), false);
});

test('decisions and their menu stay clickable over the workspace without claiming the pet rectangle', () => {
  const h = boot();
  const { sandbox, frame, pet, observer, shapeCalls, priorityCalls } = h;
  const count = addUnreadBadge(h);
  const question = makeEl('petActionBadge', pet._x + 2, pet._y + 2, 24, 24);
  question.parentElement = pet;
  const menu = makeEl('ctxMenu', pet._x - 155, pet._y, 160, 82);
  const body = { x: pet._x + 30, y: pet._y + 27, width: 18, height: 28 };
  sandbox.CompanionHost = { hitRects: () => [body] };
  const doc = sandbox.document, lookup = doc.getElementById, all = doc.querySelectorAll, query = doc.querySelector;
  doc.getElementById = id => id === question.id ? question : lookup(id);
  doc.querySelectorAll = selector => selector === '#petActionBadge' ? [question] : all(selector);
  let showing = false;
  doc.querySelector = selector => showing && ['.ctx-menu.show', '.ctx-menu.show.companion-context'].includes(selector) ? menu : query(selector);
  observer.callback([{ type: 'childList', target: doc.body }]); frame();
  assert.ok(observer.targets.get(question).attributeFilter.includes('hidden'));
  for (const badge of [question, count]) {
    assert.ok(contains(priorityCalls.at(-1), badge));
    assert.ok(contains(shapeCalls.at(-1), badge));
  }
  assert.equal(sandbox.isPointInteractive(question._x + 9, question._y + 9), true);
  assert.equal(sandbox.isPointInteractive(question._x + 25, question._y + 9), false);
  showing = true; sandbox.requestOverlayShapeSync(0); frame();
  assert.ok(contains(priorityCalls.at(-1), menu));
  assert.ok(contains(shapeCalls.at(-1), menu));
  showing = false; question.hidden = true;
  observer.callback([{ type: 'attributes', target: question, attributeName: 'hidden' }]); frame();
  assert.equal(contains(priorityCalls.at(-1), menu), false);
  assert.equal(contains(priorityCalls.at(-1), question), false);
  assert.equal(sandbox.isPointInteractive(question._x + 9, question._y + 9), false);
  assert.ok(contains(priorityCalls.at(-1), count));
});

test('overlap priority uses exact targets rather than padded ring, native envelope or whole dock bounds', () => {
  const { sandbox, frame, pet, dock, shapeCalls, priorityCalls } = boot();
  pet.classList.contains = name => name === 'ring-open';
  frame();
  assert.deepEqual(priorityCalls.at(-1), [{ x: pet._x, y: pet._y, width: pet._w, height: pet._h }]);
  assert.ok(shapeCalls.at(-1).some(rect => rect.width > pet._w + 100), 'native painting still reserves the existing ring envelope');
  assert.equal(contains(priorityCalls.at(-1), dock), false, 'the whole rail rectangle must not replace precise control targets');
  sandbox.beginOverlayDrag(); sandbox.requestOverlayShapeSync(0, true); frame();
  const tile = shapeCalls.at(-1).find(rect => contains([rect], pet));
  assert.ok(tile.width >= pet._w + 280, 'drag keeps its existing padded painting tile');
  assert.equal(priorityCalls.at(-1)[0].width, pet._w, 'drag tiles never become overlap-priority targets');
});

test('rail grip and buttons retain exact overlap priority with a hidden or absent pet', () => {
  for (const petState of ['shown', 'hidden', 'absent']) {
    const { sandbox, frame, pet, dock, priorityCalls, shapeCalls } = boot();
    const grip = makeEl('grip', dock._x + 1.25, dock._y + 1.5, 33.5, 16.25);
    const button = makeEl('action', dock._x + 4, dock._y + 25, 28, 28);
    grip.parentElement = button.parentElement = dock;
    const originalAll = sandbox.document.querySelectorAll;
    sandbox.document.querySelectorAll = selector => selector === '.edge-dock.show .ed-grip,.edge-dock.show .ed-view'
      ? [grip, button] : originalAll(selector);
    if (petState === 'hidden') pet._style.display = 'none';
    if (petState === 'absent') sandbox.document.getElementById = () => null;
    frame();
    const priority = priorityCalls.at(-1);
    assert.ok(contains(shapeCalls.at(-1), dock), 'rail keeps its existing native input and paint region');
    assert.deepEqual(priority.slice(petState === 'shown' ? 1 : 0), [
      { x: grip._x, y: grip._y, width: grip._w, height: grip._h },
      { x: button._x, y: button._y, width: button._w, height: button._h },
    ], petState);
    assert.equal(contains(priority, dock), false, 'rail padding and gaps never gain work-window priority');
    button._x -= 80;
    sandbox.requestOverlayShapeSync(0, true); frame();
    assert.equal(priorityCalls.at(-1).at(-1).x, button._x, 'priority follows moved controls before the next press');
  }
});

test('hidden, passive and malformed rail controls clear their previous overlap priority', () => {
  for (const mutate of [
    (dock, control) => { control._style.display = 'none'; },
    (dock, control) => { control._style.visibility = 'hidden'; },
    (dock, control) => { control._style.pointerEvents = 'none'; },
    (dock, control) => { control._w = 0; },
    (dock, control) => { control._x = NaN; },
    (dock, control) => { control._h = Infinity; },
    dock => { dock._style.display = 'none'; },
    dock => { dock._style.opacity = '0'; },
  ]) {
    const { sandbox, frame, pet, dock, priorityCalls } = boot();
    pet._style.display = 'none';
    const control = makeEl('action', dock._x + 4, dock._y + 25, 28, 28);
    control.parentElement = dock;
    const originalAll = sandbox.document.querySelectorAll;
    sandbox.document.querySelectorAll = selector => selector === '.edge-dock.show .ed-grip,.edge-dock.show .ed-view'
      ? [control] : originalAll(selector);
    frame();
    assert.equal(priorityCalls.at(-1).length, 1);
    mutate(dock, control); sandbox.requestOverlayShapeSync(0, true); frame();
    assert.equal(priorityCalls.at(-1).length, 0, 'hidden controls must release their old hit region');
  }
});

test('only actually visible ring buttons join the exact pet overlap targets', () => {
  const { sandbox, frame, pet, priorityCalls } = boot();
  const ring = { _style: { opacity: '1' }, parentElement: pet };
  const shown = makeEl('shown-action', 600.25, 500.5, 36.5, 35.75);
  const hidden = makeEl('hidden-action', 700, 500, 36, 36);
  shown.parentElement = hidden.parentElement = ring;
  hidden._style.display = 'none';
  pet.classList.contains = name => name === 'ring-open';
  const original = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = selector => ['#pet.ring-open .ring-btn', '.pet.ring-open .ring-btn'].includes(selector)
    ? [shown, hidden] : original(selector);
  sandbox.requestOverlayShapeSync(0, true); frame();
  assert.deepEqual(priorityCalls.at(-1), [
    { x: pet._x, y: pet._y, width: pet._w, height: pet._h },
    { x: shown._x, y: shown._y, width: shown._w, height: shown._h },
  ], 'priority preserves exact fractional bounds without ring padding');
  ring._style.opacity = '0';
  sandbox.requestOverlayShapeSync(0); frame();
  assert.equal(priorityCalls.at(-1).length, 1, 'a transparent ring ancestor makes its buttons unavailable');
  ring._style.opacity = '1'; shown._style.pointerEvents = 'none';
  sandbox.requestOverlayShapeSync(0); frame();
  assert.equal(priorityCalls.at(-1).length, 1, 'non-interactive buttons are not priority targets');
});

test('hidden, transparent and malformed pet geometry clears overlap priority', () => {
  for (const mutate of [
    pet => { pet._style.display = 'none'; }, pet => { pet._style.visibility = 'hidden'; },
    pet => { pet._style.opacity = '0'; }, pet => { pet._w = 0; },
    pet => { pet._x = NaN; }, pet => { pet._h = Infinity; },
  ]) {
    const { sandbox, frame, pet, priorityCalls } = boot(); frame();
    assert.equal(priorityCalls.at(-1).length, 1);
    mutate(pet); sandbox.requestOverlayShapeSync(0); frame();
    assert.equal(priorityCalls.at(-1).length, 0);
  }
});

test('exact priority changes are reported even while painting envelopes remain unchanged', () => {
  const { sandbox, frame, pet, shapeCalls, visualCalls, priorityCalls } = boot(); frame();
  pet._x += .2; sandbox.requestOverlayShapeSync(500); frame();
  const input = shapeCalls.at(-1), visual = visualCalls.at(-1), calls = shapeCalls.length;
  pet._x += .1; sandbox.requestOverlayShapeSync(500); frame();
  assert.equal(shapeCalls.length, calls + 1, 'a priority-only geometry change cannot be swallowed by native shape dedup');
  assert.deepEqual(shapeCalls.at(-1), input);
  assert.deepEqual(visualCalls.at(-1), visual);
  assert.equal(priorityCalls.at(-1)[0].x, pet._x);
});

test('passive bubbles and existing undo toasts never inherit pet overlap priority', () => {
  const { sandbox, frame, pet, dock, shapeCalls, visualCalls, priorityCalls } = boot();
  pet._w = pet._h = dock._w = dock._h = 0;
  const passive = makeEl('petBubble', 300, 300, 200, 60), undo = makeEl('deskToast', 600, 600, 220, 60);
  const original = sandbox.document.querySelector;
  sandbox.document.querySelector = selector => selector === '.desk-toast.show.actionable' ? undo : original(selector);
  const originalAll = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = selector => selector === '.pet-bubble.show,.desk-toast.show' ? [passive, undo] : originalAll(selector);
  sandbox.requestOverlayShapeSync(0, true); frame();
  assert.ok(contains(shapeCalls.at(-1), undo), 'existing undo remains an ordinary input region');
  assert.ok(contains(visualCalls.at(-1), passive), 'passive feedback retains its visual region');
  assert.equal(priorityCalls.at(-1).length, 0, 'neither surface may override a work-window control');
});

function capturedGesture(owner) {
  const consumers = [], flags = [], documentHandlers = new Map(), windowHandlers = new Map();
  const h = boot({ onOverlayWindowBlur: callback => consumers.push(callback), setOverlayDragging: flag => flags.push(flag) });
  const { sandbox, pet, dock } = h, releases = [], captures = [], targetHandlers = new Map();
  const target = owner === 'pet' ? pet : dock;
  target.style = {};
  target.offsetWidth = target._w; target.offsetHeight = target._h;
  const classes = new Set();
  target.classList = { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) };
  for (const [property, axis] of [['left', '_x'], ['top', '_y']]) Object.defineProperty(target.style, property, {
    get: () => target[axis] + 'px', set: value => { if (Number.isFinite(parseFloat(value))) target[axis] = parseFloat(value); },
  });
  target.setPointerCapture = id => captures.push(id);
  target.releasePointerCapture = id => releases.push(id);
  target.addEventListener = (name, callback) => targetHandlers.set(name, callback);
  target.removeEventListener = (name, callback) => { if (targetHandlers.get(name) === callback) targetHandlers.delete(name); };
  target.closest = () => null;
  sandbox.cfg = { dockX: dock._x, dockY: dock._y };
  sandbox.pet = pet;
  sandbox.saveCfg = sandbox.armGrabCursor = sandbox.disarmGrabCursor = () => {};
  sandbox.setPetPos = (x, y) => { pet._x = x; pet._y = y; };
  sandbox.document.addEventListener = (name, callback) => documentHandlers.set(name, callback);
  sandbox.document.removeEventListener = (name, callback) => { if (documentHandlers.get(name) === callback) documentHandlers.delete(name); };
  sandbox.addEventListener = (name, callback) => windowHandlers.set(name, callback);
  sandbox.removeEventListener = (name, callback) => { if (windowHandlers.get(name) === callback) windowHandlers.delete(name); };
  const get = sandbox.document.getElementById;
  sandbox.document.getElementById = id => id === 'edgeDock' ? dock : get(id);
  let start;
  if (owner === 'pet') {
    const code = fs.readFileSync(path.join(__dirname, '../components/pet/pet-ui.js'), 'utf8');
    vm.runInContext(code.slice(code.indexOf('/* Dragging. */'), code.indexOf('/* Update pet state. */')), sandbox);
    start = event => sandbox._onPetPointerDown(event);
  } else {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/pet/pet-dock.js'), 'utf8'), sandbox);
    start = event => targetHandlers.get('pointerdown')(event);
  }
  const event = (dx, dy) => ({ target, pointerId: 9, button: 0, buttons: 1, pointerType: 'mouse',
    clientX: target._x + dx, clientY: target._y + dy, preventDefault() {} });
  return { ...h, consumers, flags, releases, captures, targetHandlers, documentHandlers, windowHandlers, target, event, start };
}

test('captured portrait movement only sends changed tiles and restores the silhouette before releasing input', () => {
  const h = capturedGesture('pet');
  const { pet, sandbox, frame, shapeCalls, priorityCalls, visualCalls } = h;
  pet._x = 1100; pet._y = 300; pet._w = 96; pet._h = 152;
  const bands = () => [
    { x: pet._x + 22, y: pet._y, width: 52, height: 80 },
    { x: pet._x + 30, y: pet._y + 80, width: 36, height: 72 }
  ];
  let samples = 0, selectorScans = 0;
  const query = sandbox.document.querySelector;
  sandbox.document.querySelector = name => {
    if (name === '.edge-dock.show') selectorScans++;
    return query(name);
  };
  sandbox.CompanionHost = { cancelClick() {}, drag() {}, hitRects() { samples++; return bands(); } };
  frame();
  h.start(h.event(1, 1));
  h.documentHandlers.get('pointermove')(h.event(-9, 1)); frame();
  assert.equal(h.flags.at(-1), true);
  const before = shapeCalls.length, reads = samples, scans = selectorScans;
  const move = h.documentHandlers.get('pointermove'), startX = pet._x;
  for (let i = 0; i < 75; i++) {
    move(h.event(-7, 3));
    h.observer.callback([{ type: 'attributes', attributeName: 'style', target: pet }]);
    frame();
    assert.ok(contains(visualCalls.at(-1), pet), 'the drawing tile must cover the full portrait');
  }
  assert.equal(startX - pet._x, 600);
  const reports = shapeCalls.length - before;
  assert.ok(reports >= 1 && reports <= 6, '600px of movement should cross only a few tiles: ' + reports);
  assert.equal(samples - reads, reports, 'unchanged tiles skip projecting the silhouette');
  assert.equal(selectorScans, scans, 'position changes retain the interactive element list');
  const beforeForce = shapeCalls.length;
  sandbox.requestOverlayShapeSync(0, true); frame();
  assert.equal(shapeCalls.length, beforeForce + 1);
  assert.deepEqual(priorityCalls.at(-1), bands());
  const bubble = makeEl('petBubble', 250, 200, 140, 64);
  sandbox.document.querySelector = key => key === '.pet-bubble.show.undoable' ? bubble : query(key);
  h.observer.callback([{ type: 'attributes', attributeName: 'class', target: bubble }]); frame();
  assert.ok(contains(shapeCalls.at(-1), bubble), 'a newly visible control still changes the tiles');
  move(h.event(-19, 1)); frame();
  move(h.event(-4, 1)); // Release before the next animation frame.
  const releases = [];
  sandbox.soduWorkAPI.setOverlayDragging = flag => {
    if (!flag) releases.push({ priorities: priorityCalls.at(-1), input: shapeCalls.at(-1) });
  };
  const finalBands = bands();
  h.documentHandlers.get('pointerup')(h.event(0, 0));
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0].priorities, finalBands, 'native hit testing resumes at the displayed position');
  assert.deepEqual(Array.from(releases[0].input.slice(0, 2)), finalBands);
  frame();
  assert.equal(startX - pet._x, 625);
  assert.deepEqual(priorityCalls.at(-1), bands(), 'the final committed position is rechecked');
});

test('a visible unread button reuses the captured drag tile and returns to its final position on release', () => {
  const h = capturedGesture('pet');
  const badge = addUnreadBadge(h);
  const { pet, sandbox, frame, shapeCalls, priorityCalls, visualCalls } = h;
  sandbox.CompanionHost = { cancelClick() {}, drag() {}, hitRects: () => [
    { x: pet._x + 20, y: pet._y + 20, width: 30, height: 32 }
  ] };
  frame();
  h.start(h.event(30, 30));
  const move = h.documentHandlers.get('pointermove');
  const before = shapeCalls.length;
  for (let i = 0; i < 75; i++) {
    move(h.event(22, 30));
    badge._x -= 8;
    h.observer.callback([{ type: 'attributes', attributeName: 'style', target: pet }]);
    frame();
    assert.ok(contains(visualCalls.at(-1), badge), 'the moving badge stays painted');
  }
  assert.ok(shapeCalls.length - before <= 7, 'badge motion must not cause a per-frame geometry report');
  h.documentHandlers.get('pointerup')(h.event(30, 30));
  frame();
  assert.ok(contains(priorityCalls.at(-1), badge));
  assert.ok(contains(shapeCalls.at(-1), badge));
  assert.equal(sandbox.isPointInteractive(badge._x + 10, badge._y + 10), true);
});

test('uncaptured moves and a captured press below threshold retain exact priority updates', () => {
  for (const captured of [false, true]) {
    const h = capturedGesture('pet');
    h.frame();
    if (captured) h.start(h.event(1, 1));
    else h.sandbox.beginOverlayDrag();
    h.frame();
    const before = h.shapeCalls.length;
    h.pet._x += 1;
    h.sandbox.requestOverlayShapeSync(0); h.frame();
    assert.equal(h.shapeCalls.length, before + 1);
    assert.equal(h.priorityCalls.at(-1)[0].x, h.pet._x);
  }
});

for (const owner of ['pet', 'dock']) {
  test('native geometry blur cancels a captured ' + owner + ' gesture before later shape consumers without a window blur', () => {
    const h = capturedGesture(owner);
    h.frame(); h.start(h.event(1, 1));
    const move = h.documentHandlers.get('pointermove'); move(h.event(30, 25)); h.frame();
    assert.equal(h.sandbox._dragMode, true);
    assert.equal(h.flags.at(-1), true);
    let acknowledged = 0;
    h.consumers.push(() => {
      assert.equal(h.sandbox._dragMode, false, 'the widget consumer sees an already canceled drag');
      assert.equal(h.flags.at(-1), false);
      assert.equal(h.documentHandlers.has('pointermove'), false);
      acknowledged++;
      h.sandbox.requestOverlayShapeSync(0, true);
    });
    for (const callback of h.consumers) callback();
    h.frame();
    assert.equal(acknowledged, 1);
    assert.deepEqual(h.captures, [9]); assert.deepEqual(h.releases, [9]);
    assert.equal(h.windowHandlers.has('blur'), false, 'the owner unregisters its ordinary blur listener');
    assert.equal(h.targetHandlers.has('lostpointercapture'), false);
    assert.ok(h.shapeCalls.at(-1).every(rect => rect.width < 200 && rect.height < 600), 'old drag tiles cannot be republished');
    const transitions = h.flags.length;
    move(h.event(100, 100));
    for (const callback of h.consumers) callback(); h.frame();
    assert.equal(h.flags.length, transitions, 'a queued move or repeated cancellation cannot reactivate native dragging');
    assert.deepEqual(h.releases, [9]);
  });

  test('a normally released ' + owner + ' click is not canceled or released again on native geometry blur', () => {
    const h = capturedGesture(owner); h.start(h.event(1, 1));
    h.documentHandlers.get('pointerup')(h.event(1, 1));
    assert.equal(h.sandbox._dragMode, false);
    const transitions = h.flags.slice();
    for (const callback of h.consumers) callback(); h.frame();
    assert.deepEqual(h.flags, transitions);
    assert.deepEqual(h.captures, [9]); assert.deepEqual(h.releases, [9]);
    assert.equal(h.documentHandlers.has('pointermove'), false);
  });

  test('a normally completed ' + owner + ' drag keeps its existing release lifecycle', () => {
    const h = capturedGesture(owner); h.start(h.event(1, 1));
    h.documentHandlers.get('pointermove')(h.event(30, 25)); h.frame();
    h.documentHandlers.get('pointerup')(h.event(30, 25)); h.frame();
    assert.equal(h.sandbox._dragMode, false); assert.equal(h.flags.at(-1), false);
    assert.deepEqual(h.releases, [9]);
    const transitions = h.flags.slice();
    for (const callback of h.consumers) callback(); h.frame();
    assert.deepEqual(h.flags, transitions);
    assert.equal(h.documentHandlers.has('pointermove'), false);
  });
}

test('one failing capture cancellation still releases every owner and discards renderer drag mode', () => {
  const callbacks = [], flags = [], releases = [], h = boot({ onOverlayWindowBlur: callback => callbacks.push(callback),
    setOverlayDragging: value => flags.push(value) });
  for (let id = 1; id <= 2; id++) h.sandbox.captureOverlayPointer({ pointerId: id, target: {
    setPointerCapture() {}, releasePointerCapture: value => releases.push(value), addEventListener() {}, removeEventListener() {},
  } }, () => { if (id === 1) throw Error('owner failed'); });
  h.sandbox.beginOverlayDrag();
  assert.doesNotThrow(() => callbacks.forEach(callback => callback()));
  assert.deepEqual(releases, [1, 2]);
  assert.equal(h.sandbox._dragMode, false); assert.equal(flags.at(-1), false);
});

test('an early native blur is acknowledged even before widget consumers bind', () => {
  let early = true;
  const h = boot({ onOverlayWindowBlur(callback) { if (early) { early = false; callback(); } } });
  h.frame();
  assert.equal(h.shapeCalls.length, 1);
  assert.ok(contains(h.shapeCalls[0], h.pet), 'the early consumer still queues current geometry');
});
