'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function fixture(config = {}, initialDisplays) {
  const events = new Map(), documentEvents = new Map(), timers = new Map(), frames = new Map();
  let timerId = 0, frameId = 0, saves = 0;
  const state = { scale: 1 };
  const style = () => ({ setProperty(key, value) { this[key] = value; }, getPropertyValue(key) { return this[key] || ''; } });
  function node(kind) {
    const classes = new Set(), listeners = new Map();
    const result = { kind, style: style(), dataset: {}, children: [], isConnected: true, _text: '',
      classList: { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name), toggle(name, active) { if (active) classes.add(name); else classes.delete(name); } },
      addEventListener(name, handler) { const list = listeners.get(name) || []; list.push(handler); listeners.set(name, list); },
      removeEventListener(name, handler) { listeners.set(name, (listeners.get(name) || []).filter(item => item !== handler)); },
      querySelector: selector => selector === '.pet-bubble-text' ? result.children[0] || null : null,
      querySelectorAll: () => [], replaceChildren(...children) { this.children = children; this._text = ''; }, listeners };
    Object.defineProperty(result, 'textContent', { get() { return this.children.length ? this.children.map(child => child.textContent).join('') : this._text; },
      set(value) { this.children = []; this._text = String(value); } });
    return result;
  }
  const pet = node('pet'), bubble = node('bubble');
  const hidden = () => pet.style.display === 'none';
  Object.defineProperties(pet, {
    offsetWidth: { get: () => hidden() ? 0 : parseFloat(pet.style.width) || 72 },
    offsetHeight: { get: () => hidden() ? 0 : parseFloat(pet.style.height) || 72 },
    offsetLeft: { get: () => parseFloat(pet.style.left) || 0 }, offsetTop: { get: () => parseFloat(pet.style.top) || 0 } });
  pet.getBoundingClientRect = () => {
    if (hidden()) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const width = pet.offsetWidth * state.scale, height = pet.offsetHeight * state.scale;
    const [dx = 0, dy = 0] = pet.style.translate ? pet.style.translate.split(' ').map(parseFloat) : [];
    const left = pet.offsetLeft + dx + (pet.offsetWidth - width) / 2, top = pet.offsetTop + dy + (pet.offsetHeight - height) / 2;
    return { left, top, right: left + width, bottom: top + height, width, height };
  };
  const bubbleWidth = () => Math.min(220, parseFloat(bubble.style.maxWidth) || Infinity,
    Math.max(28, bubble.textContent.length * 7 + 28));
  const bubbleHeight = () => {
    const textWidth = Math.max(1, bubbleWidth() - 28);
    const lines = Math.max(1, ...bubble.textContent.split('\n').map(line => Math.ceil(line.length * 7 / textWidth)));
    const textLimit = parseFloat(bubble.children[0]?.style.maxHeight);
    return Math.min(lines * 21, Number.isFinite(textLimit) ? textLimit : Infinity) + 20;
  };
  Object.defineProperties(bubble, { offsetWidth: { get: bubbleWidth }, offsetHeight: { get: bubbleHeight } });
  bubble.getBoundingClientRect = () => ({ left: parseFloat(bubble.style.left), top: parseFloat(bubble.style.top),
    right: parseFloat(bubble.style.left) + bubbleWidth(), bottom: parseFloat(bubble.style.top) + bubbleHeight(),
    width: bubbleWidth(), height: bubbleHeight() });
  const add = map => (name, handler) => { const list = map.get(name) || []; list.push(handler); map.set(name, list); };
  const remove = map => (name, handler) => map.set(name, (map.get(name) || []).filter(item => item !== handler));
  const root = { style: style() };
  const context = { cfg: { petVisible: true, ...config }, pet, console, Math, Date,
    document: { readyState: 'loading', documentElement: root,
      getElementById: id => id === 'pet' ? pet : id === 'petBubble' ? bubble : null,
      createElement: () => node('text'), querySelectorAll: () => [], addEventListener: add(documentEvents), removeEventListener: remove(documentEvents) },
    innerWidth: 2200, innerHeight: 1000,
    addEventListener: add(events), removeEventListener: remove(events), dispatchEvent: event => (events.get(event.type) || []).forEach(handler => handler(event)),
    CustomEvent: class { constructor(type) { this.type = type; } },
    getComputedStyle: element => element === root ? { getPropertyValue: () => String(state.scale) }
      : { width: '72px', height: '72px', display: 'block', visibility: 'visible', opacity: '1', maxWidth: '220px',
        paddingTop: '10px', paddingBottom: '10px', borderTopWidth: '0px', borderBottomWidth: '0px', ...element.style },
    saveCfg: () => saves++,
    expandForOverlay() {}, shrinkFromOverlay() {},
    requestAnimationFrame: callback => { const id = ++frameId; frames.set(id, callback); return id; },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: (callback, duration) => { const id = ++timerId; timers.set(id, { callback, duration }); return id; },
    clearTimeout: id => timers.delete(id),
  };
  context.window = context;
  vm.createContext(context);
  const geometry = read('core/electron.js');
  vm.runInContext(geometry.slice(0, geometry.indexOf("if(HAS_NATIVE_SHAPE&&typeof window.soduWorkAPI.getOverlayShape")), context);
  vm.runInContext(read('components/pet/pet-ui.js'), context);
  const displays = values => context.rememberOverlayDisplays({ displays: values });
  if (initialDisplays) displays(initialDisplays);
  return { context, pet, bubble, state, timers, frames, events, documentEvents, config: context.cfg, saves: () => saves, displays,
    flushFrames() { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); },
    restore: () => context.restorePetPos(), move: (x, y) => context.setPetPos(x, y),
    show: text => context.showPetNotice(text, 5000), rect: () => pet.getBoundingClientRect(), bubbleRect: () => bubble.getBoundingClientRect() };
}

const primary = (extra = {}) => ({ id: 1, primary: true, x: 0, y: 0, width: 800, height: 600,
  workArea: { x: 0, y: 20, width: 800, height: 550 }, scaleX: 1, scaleY: 1, ...extra });
const secondary = () => ({ id: 2, primary: false, x: 1000, y: 300, width: 800, height: 600,
  workArea: { x: 1000, y: 320, width: 800, height: 550 }, scaleX: 1, scaleY: 1 });
function inside(rect, area) {
  assert.ok(rect.left >= area.x - 0.51 && rect.top >= area.y - 0.51 &&
    rect.right <= area.x + area.width + 0.51 && rect.bottom <= area.y + area.height + 0.51,
  JSON.stringify({ rect, area }));
}

test('first position uses the primary work area rather than the spanning viewport corner', () => {
  const screen = primary({ x: 1000, width: 1200, height: 800, workArea: { x: 1000, y: 30, width: 1200, height: 730 } });
  const f = fixture({}, [secondary(), screen]);
  assert.equal(f.config.hubX, 2104); assert.equal(f.config.hubY, 664);
  assert.equal(f.config.petAnchor.displayId, 1);
  inside(f.rect(), screen.workArea);
});

test('hidden startup initializes a real position and enabling the pet preserves it', () => {
  const f = fixture({ petVisible: false }); f.pet.style.display = 'none'; f.displays([primary()]);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  assert.equal(f.pet.style.display, 'none');
  f.config.petVisible = true; f.pet.style.display = ''; f.restore();
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  inside(f.rect(), primary().workArea);
});

test('native primary coverage chooses the primary default even when secondary metadata arrives first', () => {
  const f = fixture();
  f.context.innerWidth = 800; f.context.innerHeight = 600;
  f.displays([secondary(), primary()]);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  assert.equal(f.config.petAnchor.displayId, 1);
  inside(f.rect(), primary().workArea);
});

test('temporary primary viewport clipping keeps pet and bubble visible without replacing saved coordinates', () => {
  const f = fixture({ hubX: 650, hubY: 400 }, [primary(), secondary()]);
  const anchor = JSON.parse(JSON.stringify(f.config.petAnchor));
  f.context.innerWidth = 400; f.context.innerHeight = 300;
  f.context.dispatchEvent(new f.context.CustomEvent('resize'));
  inside(f.rect(), { x: 0, y: 20, width: 400, height: 280 });
  f.show('A message constrained by the real primary viewport');
  inside(f.bubbleRect(), { x: 0, y: 20, width: 400, height: 280 });
  assert.equal(f.config.hubX, 650); assert.equal(f.config.hubY, 400);
  assert.deepEqual(JSON.parse(JSON.stringify(f.config.petAnchor)), anchor);
  f.context.innerWidth = 800; f.context.innerHeight = 600;
  f.restore();
  assert.equal(f.pet.style.left, '650px'); assert.equal(f.pet.style.top, '400px');
});

test('a delayed native primary resize never paints a saved primary pet on the visible secondary screen', () => {
  const screen = primary({ x: 1000, workArea: { x: 1000, y: 20, width: 800, height: 550 } });
  const saved = { hubX: 1200, hubY: 200, petAnchor: { displayId: 1, offsetX: 200, offsetY: 180,
    displayX: 1000, displayY: 0, scaleX: 1, scaleY: 1, savedX: 1200, savedY: 200 } };
  const f = fixture(JSON.parse(JSON.stringify(saved)));
  f.context.innerWidth = 800; f.context.innerHeight = 600;
  f.displays([{ ...primary(), id: 2, primary: false }, screen]);
  inside(f.rect(), screen.workArea);
  assert.equal(f.show('This must not appear on the secondary screen'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(f.config)), { petVisible: true, ...saved });
  f.context.innerWidth = 1800;
  f.restore();
  assert.equal(f.pet.style.left, '1200px'); assert.equal(f.pet.style.top, '200px');
});

test('saved secondary coordinates and anchors migrate to the primary default and never jump back', () => {
  const f = fixture({ hubX: 1200, hubY: 400, petAnchor: { displayId: 2, offsetX: 200, offsetY: 80,
    displayX: 1000, displayY: 300, scaleX: 1, scaleY: 1, savedX: 1200, savedY: 400 } }, [primary(), secondary()]);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  assert.equal(f.config.petAnchor.displayId, 1);
  f.displays([primary()]); f.displays([primary(), secondary()]);
  inside(f.rect(), primary().workArea);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  assert.equal(f.saves(), 0);
});

test('a secondary anchor cannot claim an overlapping primary point after the native origin changes', () => {
  const f = fixture({ hubX: 300, hubY: 200, petAnchor: { displayId: 2, offsetX: 300, offsetY: 180,
    displayX: 0, displayY: 0, savedX: 300, savedY: 200 } }, [primary(), secondary()]);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  assert.equal(f.config.petAnchor.displayId, 1);
});

test('missing or invalid saved coordinates always start on primary even with a valid secondary anchor', () => {
  const anchor = { displayId: 2, offsetX: 200, offsetY: 80, displayX: 1000, displayY: 300, scaleX: 1, scaleY: 1 };
  for (const coordinates of [{}, { hubX: NaN, hubY: 400 }, { hubX: null, hubY: 400 }, { hubX: 1200, hubY: Infinity }]) {
    const f = fixture({ ...coordinates, petAnchor: anchor }, [primary(), secondary()]);
    assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
    assert.equal(f.config.petAnchor.displayId, 1);
  }
});

test('viewport-only startup does not persist a false initial screen before metadata arrives', () => {
  const f = fixture(); f.restore();
  assert.equal(f.config.hubX, undefined); assert.equal(f.config.petAnchor, undefined);
  assert.equal(f.saves(), 0);
  f.displays([primary()]);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
});

test('valid legacy positions stay unchanged and routine restores do not rewrite preferences', () => {
  const f = fixture({ hubX: 200, hubY: 200 }, [primary()]);
  const saved = f.saves(); f.restore(); f.context.dispatchEvent(new f.context.CustomEvent('resize'));
  assert.equal(f.config.hubX, 200); assert.equal(f.config.hubY, 200);
  assert.equal(f.saves(), saved);
});

test('restore defaults and every requested drag point stay in the primary work area', () => {
  const screens = [primary(), secondary()], f = fixture({ hubX: 7999, hubY: 7999 }, screens);
  inside(f.rect(), screens[0].workArea);
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  f.move(850, 100); inside(f.rect(), screens[0].workArea);
  f.move(400, 590); inside(f.rect(), screens[0].workArea);
  assert.equal(f.config.hubY, 498);
  f.move(1200, 400); assert.equal(f.config.petAnchor.displayId, 1);
  assert.equal(f.config.hubX, 728); inside(f.rect(), screens[0].workArea);
  f.displays([primary()]); inside(f.rect(), primary().workArea);
  assert.equal(f.config.petAnchor.displayId, 1);
});

test('scaled pointer drag frames and a release before the final frame remain inside the primary work area', () => {
  const f = fixture({}, [primary(), secondary()]); f.state.scale = 1.22; f.move(300, 200);
  const pointer = (x, y) => ({ button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y,
    target: { closest: () => false }, preventDefault() {} });
  f.context._onPetPointerDown(pointer(320, 220));
  f.context._onPetPointerMove(pointer(1400, 1000));
  f.flushFrames(); inside(f.rect(), primary().workArea);
  assert.equal(f.config.petAnchor.displayId, 1);
  assert.ok(Math.abs(f.rect().right - 800) < .51 && Math.abs(f.rect().bottom - 570) < .51);
  f.context._onPetPointerMove(pointer(-500, -500));
  f.context._onPetPointerUp(pointer(-500, -500));
  inside(f.rect(), primary().workArea);
  assert.ok(Math.abs(f.rect().left) < .51 && Math.abs(f.rect().top - 20) < .51);
  assert.equal(f.frames.size, 0);
});

test('display identity preserves a primary work-area offset after the overlay origin moves', () => {
  const f = fixture({}, [primary(), secondary()]); f.move(300, 200);
  const screen = primary({ x: 200, y: 100, workArea: { x: 200, y: 120, width: 800, height: 550 } });
  f.displays([screen]);
  assert.equal(f.config.hubX, 500); assert.equal(f.config.hubY, 300);
  inside(f.rect(), screen.workArea);
});

test('changing the primary display uses its lower-right default instead of the old screen anchor', () => {
  const f = fixture({}, [primary(), secondary()]); f.move(300, 200);
  const screen = { ...secondary(), primary: true };
  f.displays([{ ...primary(), primary: false }, screen]);
  assert.equal(f.config.hubX, 1704); assert.equal(f.config.hubY, 774);
  assert.equal(f.config.petAnchor.displayId, 2); inside(f.rect(), screen.workArea);
});

test('coordinate-scale changes convert the anchor while a work-area resize preserves valid positions', () => {
  const f = fixture({}, [primary()]); f.move(300, 200);
  f.displays([primary({ width: 400, height: 300, workArea: { x: 0, y: 10, width: 400, height: 275 }, scaleX: .5, scaleY: .5 })]);
  assert.equal(f.config.hubX, 150); assert.equal(f.config.hubY, 100);
  const g = fixture({ hubX: 300, hubY: 200 }, [primary()]);
  g.displays([primary({ workArea: { x: 30, y: 60, width: 740, height: 480 } })]);
  assert.equal(g.config.hubX, 300); assert.equal(g.config.hubY, 200);
});

test('work-area and UI-scale changes use the lower-right default when the saved body no longer fits', () => {
  const f = fixture({ petVisible: false, hubX: 710, hubY: 490 }, [primary()]);
  f.pet.style.display = 'none';
  const screen = primary({ workArea: { x: 50, y: 40, width: 600, height: 400 } });
  f.displays([screen]);
  assert.equal(f.config.hubX, 554); assert.equal(f.config.hubY, 344);
  f.config.petVisible = true; f.pet.style.display = ''; f.restore();
  inside(f.rect(), screen.workArea);
  f.move(578, 368); f.state.scale = 1.22; f.restore();
  inside(f.rect(), screen.workArea);
  assert.ok(Math.abs(screen.workArea.x + screen.workArea.width - f.rect().right - 24) < .51);
  assert.ok(Math.abs(screen.workArea.y + screen.workArea.height - f.rect().bottom - 24) < .51);
});

test('UI scale uses full rendered body size, including hidden elements', () => {
  const f = fixture(); f.state.scale = 1.22; f.pet.style.display = 'none'; f.displays([primary()]);
  f.pet.style.display = ''; const rect = f.rect(); inside(rect, primary().workArea);
  assert.ok(Math.abs(primary().workArea.width - rect.right - 24) < .51);
  assert.ok(Math.abs(primary().workArea.y + primary().workArea.height - rect.bottom - 24) < .51);
});

test('bubble chooses above or below, keeps its tail aligned, and never installs navigation', () => {
  const f = fixture({}, [primary()]); f.move(0, 20);
  assert.equal(f.show('Incoming coworker message'), true);
  assert.equal(f.bubble.dataset.placement, 'below'); inside(f.bubbleRect(), primary().workArea);
  assert.ok(parseFloat(f.bubble.style.getPropertyValue('--pet-bubble-tail-left')) < f.bubbleRect().width / 2);
  assert.equal(f.bubble.listeners.size, 0);
  const timer = [...f.timers.keys()];
  f.move(650, 450);
  assert.equal(f.bubble.dataset.placement, 'above'); inside(f.bubbleRect(), primary().workArea);
  assert.deepEqual([...f.timers.keys()], timer, 'movement reuses the original expiry timer');
});

test('shown bubble follows pet moves and display changes without recurring timers or animation frames', () => {
  const f = fixture({}, [primary(), secondary()]); f.move(300, 300); f.show('Ready to review');
  const before = f.bubbleRect(), originalTimers = [...f.timers.keys()];
  f.move(1200, 400);
  assert.notEqual(f.bubbleRect().left, before.left); inside(f.bubbleRect(), primary().workArea);
  f.displays([{ ...primary(), id: 2 }]); inside(f.bubbleRect(), primary().workArea);
  assert.deepEqual([...f.timers.keys()], originalTimers);
  const [id, timer] = f.timers.entries().next().value; f.timers.delete(id); timer.callback();
  f.move(250, 200);
  assert.equal(f.bubble.classList.contains('show'), false); assert.equal(f.timers.size, 0);
});

test('very long unbroken text is constrained to the owning work area including padding', () => {
  const screen = primary({ x: 1000, y: 0, width: 260, height: 240, workArea: { x: 1000, y: 30, width: 260, height: 180 } });
  const f = fixture({}, [screen]); f.move(1090, 100); f.show('x'.repeat(10000));
  inside(f.bubbleRect(), screen.workArea);
  assert.ok(f.bubbleRect().height < 180);
  assert.equal(f.bubble.children[0].textContent.length, 10000, 'the display constraint does not rewrite the message');
  assert.equal(f.timers.size, 1);
});

test('invalid anchor metadata never discards valid primary coordinates', () => {
  const anchor = { displayId: 1, offsetX: 1200, offsetY: 380, displayX: 0, displayY: 0, scaleX: 1, scaleY: 1 };
  const invalid = ['bad', Infinity, -1, 0, null];
  const anchors = invalid.flatMap(value => [{ ...anchor, scaleX: value }, { ...anchor, scaleY: value }]);
  anchors.push({ ...anchor, offsetX: NaN }, { ...anchor, offsetY: '100' }, { ...anchor, displayX: undefined },
    { ...anchor, displayId: '' }, []);
  for (const petAnchor of anchors) {
    const f = fixture({ hubX: 300, hubY: 200, petAnchor }, [primary(), secondary()]);
    assert.equal(f.config.hubX, 300); assert.equal(f.config.hubY, 200);
    assert.equal(f.config.petAnchor.displayId, 1, 'invalid anchors are rebuilt from the valid primary location');
    assert.equal(f.config.petAnchor.scaleX, 1);
    assert.equal(f.config.petAnchor.scaleY, 1);
  }
});

test('legacy anchor scales default to one without moving a valid point when only work-area insets change', () => {
  const petAnchor = { displayId: 1, offsetX: 300, offsetY: 180, displayX: 0, displayY: 0 };
  const f = fixture({ hubX: 300, hubY: 200, petAnchor },
    [primary({ workArea: { x: 30, y: 60, width: 740, height: 480 } })]);
  assert.equal(f.config.hubX, 300); assert.equal(f.config.hubY, 200);
  assert.equal(f.config.petAnchor.scaleX, 1); assert.equal(f.config.petAnchor.scaleY, 1);
});

test('legacy anchors without a point snapshot are ignored when their unchanged frame describes another point', () => {
  const petAnchor = { displayId: 1, offsetX: 200, offsetY: 180, displayX: 0, displayY: 0, scaleX: 1, scaleY: 1 };
  const f = fixture({ hubX: 300, hubY: 200, petAnchor }, [primary(), secondary()]);
  assert.equal(f.config.hubX, 300); assert.equal(f.config.hubY, 200);
  assert.equal(f.config.petAnchor.displayId, 1);
  assert.equal(f.config.petAnchor.savedX, 300); assert.equal(f.config.petAnchor.savedY, 200);
});

test('unpaired snapshot anchors cannot override saved coordinates even when display metadata changes', () => {
  const f = fixture({}, [primary(), secondary()]);
  assert.equal(f.config.petAnchor.savedX, 704);
  f.config.hubX = 300; f.config.hubY = 200;
  f.displays([primary({ x: 200, workArea: { x: 200, y: 20, width: 800, height: 550 } }), secondary()]);
  assert.equal(f.config.hubX, 300); assert.equal(f.config.hubY, 200);
  assert.equal(f.config.petAnchor.displayId, 1);
});

test('automatic placement merges only position fields into the newest mirror and safely tolerates unavailable storage', () => {
  const key = 'soduwork_work_cfg_v5';
  const f = fixture({ theme: 'stale-in-memory', docked: true });
  let value = JSON.stringify({ theme: 'newest-on-disk', locale: 'ja-JP', unrelated: { keep: true }, docked: true });
  f.context.localStorage = { getItem: () => value, setItem: (target, next) => { assert.equal(target, key); value = next; } };
  f.displays([primary()]);
  const saved = JSON.parse(value);
  assert.equal(saved.theme, 'newest-on-disk'); assert.equal(saved.locale, 'ja-JP');
  assert.equal(saved.unrelated.keep, true); assert.equal(saved.docked, false);
  assert.equal(saved.hubX, 704); assert.equal(saved.hubY, 474);
  assert.equal(f.saves(), 0, 'automatic changes must not call the user configuration save path');
  f.context.localStorage = { getItem: () => '{broken', setItem: () => { throw Error('must not replace a corrupt mirror'); } };
  assert.doesNotThrow(() => f.displays([primary({ workArea: { x: 0, y: 40, width: 600, height: 400 } })]));
  inside(f.rect(), { x: 0, y: 40, width: 600, height: 400 });
  f.context.localStorage = { getItem: () => { throw Error('storage denied'); } };
  assert.doesNotThrow(() => f.restore());
  delete f.context.localStorage;
  assert.doesNotThrow(() => f.restore());
});

function lifecycleFixture(config = {}) {
  const f = fixture(config), values = new Map(), syncs = [];
  let finishConfig, broadcasts = 0;
  const remoteConfig = new Promise(resolve => { finishConfig = resolve; });
  f.context.localStorage = { getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
  f.context.SoduWorkAPI = { taskStorageKey: () => 'same-account-scope', getConfig: () => remoteConfig,
    syncConfig: async value => { syncs.push(JSON.parse(JSON.stringify(value))); return true; } };
  f.context.WinSync = { pushCfg: () => broadcasts++ };
  vm.runInContext(read('core/store-lifecycle.js'), f.context);
  const store = { _cfg: f.config, _tasks: [] };
  f.context.SoduWorkStoreLifecycle.install(store, { render() {}, configEffects() {}, syncBindings() {} });
  f.context.Store = store;
  f.context.saveCfg = () => store.saveCfg();
  // Run the actual hydrated repaint listener without starting production boot.
  f.context.updatePet = () => {};
  f.context._syncSidebar = () => {};
  const app = read('app/app.js');
  vm.runInContext(app.slice(0, app.indexOf('/* Initialize the desktop-pet window. */')) + '\n_initialPaintDone=true;', f.context);
  return { ...f, values, syncs, store, finishConfig, broadcasts: () => broadcasts };
}

test('automatic startup geometry leaves a pending real Store config GET free to hydrate remote preferences and position', async () => {
  const f = lifecycleFixture({ theme: 'stale-memory', locale: 'en-US', docked: true });
  const key = 'soduwork_work_cfg_v5';
  f.values.set(key, JSON.stringify({ theme: 'newest-mirror', locale: 'en-US', independent: 'keep' }));
  f.store._loadConfig(f.store._cfgRevision);
  const pending = f.store._configPromise;
  await Promise.resolve();
  f.displays([primary()]);
  assert.equal(f.store._cfgRevision, 0);
  assert.equal(f.values.has(key + '_sync_pending'), false);
  assert.equal(f.broadcasts(), 0); assert.equal(f.syncs.length, 0);
  assert.equal(JSON.parse(f.values.get(key)).theme, 'newest-mirror', 'automatic save cannot serialize the older in-memory theme');
  // This response is deliberately released after startup geometry and its local
  // writes. The real app's hydrated listener must now place the late Hub point.
  f.finishConfig({ theme: 'remote-theme', locale: 'ja-JP', hubX: 160, hubY: 180 });
  await pending; await Promise.resolve();
  assert.equal(f.config.theme, 'remote-theme'); assert.equal(f.config.locale, 'ja-JP');
  assert.equal(f.pet.style.left, '160px'); assert.equal(f.pet.style.top, '180px');
  assert.equal(f.store._cfgRevision, 0);
  assert.equal(f.values.has(key + '_sync_pending'), false);
  assert.equal(f.syncs.length, 0); assert.equal(f.broadcasts(), 0);
});

test('late Hub secondary coordinates use the primary default without publishing unrelated config', async () => {
  const f = lifecycleFixture(), key = 'soduwork_work_cfg_v5';
  f.store._loadConfig(f.store._cfgRevision);
  const pending = f.store._configPromise; await Promise.resolve();
  f.displays([primary(), secondary()]);
  assert.equal(f.config.petAnchor.displayId, 1); assert.equal(f.config.petAnchor.savedX, 704);
  f.finishConfig({ hubX: 1200, hubY: 400, theme: 'remote-secondary-theme' });
  await pending; await Promise.resolve();
  assert.equal(f.config.hubX, 704); assert.equal(f.config.hubY, 474);
  assert.equal(f.pet.style.left, '704px'); assert.equal(f.pet.style.top, '474px');
  assert.equal(f.config.petAnchor.displayId, 1);
  assert.equal(f.config.petAnchor.savedX, 704); assert.equal(f.config.petAnchor.savedY, 474);
  assert.equal(f.config.theme, 'remote-secondary-theme');
  assert.equal(f.store._cfgRevision, 0); assert.equal(f.values.has(key + '_sync_pending'), false);
  assert.equal(f.syncs.length, 0); assert.equal(f.broadcasts(), 0);
});

test('an actual user move retains the real Store save and protects its coordinates from an older config GET', async () => {
  const f = lifecycleFixture({ theme: 'local-user-theme' }), key = 'soduwork_work_cfg_v5';
  f.store._loadConfig(f.store._cfgRevision);
  const pending = f.store._configPromise; await Promise.resolve();
  f.displays([primary()]); f.move(250, 230);
  assert.equal(f.store._cfgRevision, 1);
  assert.equal(f.values.get(key + '_sync_pending'), '1');
  assert.equal(f.broadcasts(), 1);
  f.finishConfig({ theme: 'older-remote-theme', hubX: 10, hubY: 20 });
  await pending; await Promise.resolve();
  assert.equal(f.config.hubX, 250); assert.equal(f.config.hubY, 230);
  assert.equal(f.config.theme, 'local-user-theme');
  assert.equal(f.syncs.length, 1);
  assert.equal(f.syncs[0].hubX, 250); assert.equal(f.syncs[0].hubY, 230);
});

test('portrait drag paints without layout reads or Store writes until one final release', async () => {
  const f = lifecycleFixture({ hubX: 200, hubY: 200 }), key = 'soduwork_work_cfg_v5';
  f.pet.dataset.companionId = 'tianqing';
  Object.assign(f.pet.style, { width: '96px', height: '152px' });
  f.state.scale = 1.25;
  f.displays([primary(), secondary()]);
  const pointer = (x, y) => ({ button: 0, buttons: 1, pointerId: 5, pointerType: 'mouse',
    clientX: x, clientY: y, target: f.pet, preventDefault() {} });
  const before = JSON.stringify(f.config);
  let reads = 0, writes = 0;
  const getStyle = f.context.getComputedStyle, store = f.context.localStorage.setItem;
  f.context.getComputedStyle = el => { reads++; return getStyle(el); };
  f.context.localStorage.setItem = (k, value) => { writes++; store(k, value); };
  f.context._onPetPointerDown(pointer(220, 220));
  const baseline = reads;
  for (let i = 1; i <= 60; i++) {
    f.context._onPetPointerMove(pointer(220 + i * 3, 220 + i));
    f.flushFrames();
    inside(f.rect(), primary().workArea);
  }
  assert.equal(reads, baseline, 'steady drag frames reuse measured dimensions');
  assert.equal(f.pet.style.left, '188px');
  assert.equal(f.pet.style.top, '110px');
  assert.equal(f.pet.style.translate, '180px 60px');
  assert.equal(f.rect().left, 356);
  assert.equal(f.rect().top, 151);
  assert.equal(JSON.stringify(f.config), before);
  assert.equal(writes, 0);
  assert.equal(f.store._cfgRevision, 0);
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.syncs.length, 0);
  f.context._onPetPointerMove(pointer(620, 410));
  f.context._onPetPointerUp(pointer(620, 410));
  f.context._onPetPointerBlur();
  f.flushFrames();
  assert.equal(f.pet.style.translate, '');
  assert.equal(f.pet.style.left, '588px');
  assert.equal(f.pet.style.top, '300px');
  assert.equal(f.store._cfgRevision, 1);
  assert.equal(f.broadcasts(), 1);
  assert.equal(f.config.hubX, 600);
  assert.equal(f.config.hubY, 390);
  assert.equal(f.config.petAnchor.displayId, 1);
  assert.equal(JSON.parse(f.values.get(key)).petAnchor.savedX, 600);
  const pending = [...f.timers.values()].filter(timer => timer.duration === 400);
  assert.equal(pending.length, 1);
  pending[0].callback();
  await Promise.resolve();
  assert.equal(f.syncs.length, 1);
  assert.equal(f.syncs[0].hubY, 390);
});

test('a display or scale change during drag keeps the live point and re-clamps without a local repair', () => {
  const f = fixture({ hubX: 200, hubY: 200 }, [primary()]);
  f.pet.dataset.companionId = 'soduwork-logo';
  const pointer = x => ({ pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: 225, preventDefault() {} });
  const before = JSON.stringify(f.config);
  let writes = 0;
  f.context.localStorage = { getItem: () => null, setItem: () => writes++ };
  f.context._onPetPointerDown(pointer(225));
  f.context._onPetPointerMove(pointer(725));
  f.flushFrames();
  f.restore();
  assert.equal(f.rect().left, 700);
  assert.equal(f.pet.style.left, '200px');
  const screen = primary({ workArea: { x: 0, y: 20, width: 600, height: 450 } });
  f.state.scale = 1.25;
  f.displays([screen]);
  inside(f.rect(), screen.workArea);
  assert.equal(f.rect().right, 600);
  assert.equal(JSON.stringify(f.config), before);
  assert.equal(writes, 0);
  f.documentEvents.get('dragend')[0]();
  f.context._onPetPointerBlur();
  assert.equal(f.saves(), 1);
  assert.equal(f.config.hubX, 519);
  assert.equal(f.config.petAnchor.savedX, 519);
  assert.equal(f.config.petAnchor.displayId, 1);
});

test('an open notice measures once per frame while the pet tracks every move and release', () => {
  const f = fixture({ hubX: 200, hubY: 200 }, [primary()]);
  const pointer = (x, y, type) => ({ pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: y, type, preventDefault() {} });
  f.pet.dataset.companionId = 'soduwork-logo';
  f.show('Ready to review');
  const before = f.bubbleRect();
  f.context._onPetPointerDown(pointer(225, 225));
  for (const x of [240, 270, 300]) {
    f.context._onPetPointerMove(pointer(x, 225));
    assert.equal(f.rect().left, x - 25);
    assert.equal(f.frames.size, 1);
    assert.deepEqual(f.bubbleRect(), before);
  }
  f.flushFrames();
  assert.equal(f.bubbleRect().left, before.left + 75);
  f.context._onPetPointerMove(pointer(380, 225));
  assert.equal(f.frames.size, 1);
  f.context._onPetPointerUp(pointer(410, 225, 'pointerup'));
  assert.equal(f.frames.size, 0);
  assert.equal(f.pet.style.translate, '');
  assert.equal(f.rect().left, 385);
  assert.equal(f.bubbleRect().left, before.left + 185);
  assert.equal(f.config.hubX, 385);
  assert.equal(f.saves(), 1);
});
