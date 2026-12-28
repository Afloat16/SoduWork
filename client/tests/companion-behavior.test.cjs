'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture({ id = 'tianqing', preview = false, prefs = {}, reduced = false } = {}) {
  const events = [], sleep = [], handlers = new Map(), timers = new Map();
  let now = 10000, key = 0, reads = 0, motionChanged;
  const media = { matches: reduced,
    addEventListener(name, fn) { motionChanged = fn; },
    removeEventListener() { motionChanged = null; } };
  const bounds = { left: 10, top: 25, width: 100, height: 150 };
  const node = {
    getBoundingClientRect: () => bounds,
    addEventListener(name, fn) { handlers.set(name, fn); },
    removeEventListener(name) { handlers.delete(name); }
  };
  const cfg = { petBehavior: { ...prefs } };
  const actor = { state: 'ready', accepts: true,
    setState(value) { this.state = value; },
    interact(event) { events.push({ ...event }); return this.accepts; } };
  const source = { input: { x: 1000, y: 100, idleSeconds: 0 } };
  const host = {
    Date: { now: () => now },
    matchMedia: () => media,
    soduWorkAPI: { getCompanionInput() { reads++; return source.input; } },
    setTimeout(fn, ms) { timers.set(++key, { fn, ms }); return key; },
    clearTimeout(k) { timers.delete(k); }
  };
  vm.createContext(host);
  for (const name of ['companion-registry', 'companion-behavior']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/pet', name + '.js'), 'utf8'), host);
  }
  const item = host.CompanionRegistry.get(id);
  const behavior = host.CompanionBehavior[preview ? 'preview' : 'desktop'](node, actor, item, cfg, v => sleep.push(v));
  const delays = () => Array.from(timers.values(), timer => timer.ms);
  const fire = ms => {
    const entry = Array.from(timers).find(([, timer]) => timer.ms === ms);
    assert.ok(entry, 'expected timer ' + ms + ', found ' + delays());
    timers.delete(entry[0]);
    now += ms;
    return entry[1].fn();
  };
  return {
    item, behavior, events, handlers, actor, sleep, source, bounds, delays, fire, reads: () => reads,
    advance(ms) { now += ms; },
    taps: () => events.filter(e => e.type === 'tap'),
    edit(update) { Object.assign(cfg.petBehavior, update); behavior.refresh(); },
    reduce() { media.matches = true; motionChanged(); },
    emit(name, event) { handlers.get(name)(event); }
  };
}

test('all animated companions turn as far on desktop as in a larger preview, without oversteering', async () => {
  const ids = ['soduwork-signature', 'red-panda', 'basketball-chick', 'office-hamster',
    'tianqing', 'yaochuan', 'silver-boy', 'silver-girl',
    'pixel-courier', 'pixel-coder', 'pixel-bot', 'pixel-fox'];
  for (const id of ids) {
    const desk = fixture({ id });
    const preview = fixture({ id, preview: true });
    const { width, height } = desk.item;
    Object.assign(desk.bounds, { width, height });
    Object.assign(preview.bounds, { width: 2 * width, height: 2 * height });
    await desk.fire(0);
    for (const [dx, dy, x, y] of [
      [0.21, 0, 0.5, 0], [-0.21, 0, -0.5, 0], [0.48, 0, 1, 0],
      [0, -0.48, 0, -1], [0, 0.48, 0, 1], [-0.45, 0.45], [0, 0, 0, 0]
    ]) {
      desk.source.input = { x: 10 + (0.5 + dx) * width, y: 25 + (0.5 - dy) * height, idleSeconds: 0 };
      await desk.fire(65);
      preview.emit('pointermove', {
        clientX: 10 + (0.5 + dx) * 2 * width, clientY: 25 + (0.5 - dy) * 2 * height
      });
      const turn = desk.events.at(-1);
      assert.deepEqual(turn, preview.events.at(-1), id);
      if (x !== undefined) assert.deepEqual(turn, { type: 'look', x, y }, id);
      else {
        assert.ok(turn.x < -0.6 && turn.y > 0.6, id);
        assert.ok(Math.abs(Math.hypot(turn.x, turn.y) - 1) < 0.02, id);
      }
    }
    assert.equal(preview.reads(), 0);
  }
});

test('desktop gaze ignores distant motion, fades near the boundary and recenters once on exit', async () => {
  const f = fixture();
  await f.fire(0);
  assert.deepEqual(f.events, [], 'a distant pointer at startup must leave the eyes centered');
  const move = async (x, y) => {
    f.source.input = { x, y, idleSeconds: 0 };
    await f.fire(65);
    return f.events.at(-1);
  };
  assert.equal(await move(60, -900), undefined);
  for (const x of [109, 110, 111, 135]) {
    assert.deepEqual(await move(x, 100), { type: 'look', x: 1, y: 0 });
  }
  assert.deepEqual(await move(160, 100), { type: 'look', x: 0.5, y: 0 });
  assert.deepEqual(await move(185, 100), { type: 'look', x: 0, y: 0 });
  await move(1000, 100);
  await move(-1200, -500);
  assert.equal(f.events.length, 3);
  assert.ok((await move(10, 25)).x < 0);
  assert.deepEqual(await move(-45, -30), { type: 'look', x: 0, y: 0 }, 'measure diagonal distance at the corner');
});

test('gaze follows the current bounds after scaling or dragging and clears stale input', async () => {
  const f = fixture({ id: 'red-panda' });
  f.source.input = { x: 200, y: 100, idleSeconds: 0 };
  await f.fire(0);
  assert.deepEqual(f.events, []);
  Object.assign(f.bounds, { width: 200, height: 300 });
  await f.fire(65);
  assert.ok(f.events.at(-1).x > 0 && f.events.at(-1).y > 0);
  f.bounds.left = -500;
  await f.fire(65);
  assert.deepEqual(f.events.at(-1), { type: 'look', x: 0, y: 0 });
  f.source.input.x = -480;
  await f.fire(65);
  assert.ok(f.events.at(-1).x < 0);
  f.source.input.x = NaN;
  await f.fire(65);
  assert.deepEqual(f.events.at(-1), { type: 'look', x: 0, y: 0 });
});

test('nearby gaze falls back to center, sleeps on system idle and wakes without a mouse move', async () => {
  const f = fixture();
  f.source.input = { x: 111, y: 100, idleSeconds: 0 };
  await f.fire(0);
  assert.deepEqual(f.events.at(-1), { type: 'look', x: 1, y: 0 });
  f.source.input = { x: 60, y: 5, idleSeconds: 0 };
  await f.fire(65);
  assert.deepEqual(f.events.at(-1), { type: 'look', x: 0, y: 1 });
  f.source.input.idleSeconds = 3;
  await f.fire(65);
  assert.deepEqual(f.events.at(-1), { type: 'look', x: 0, y: 0 });
  f.source.input.idleSeconds = 299;
  f.advance(299000);
  await f.fire(220);
  assert.equal(f.events.length, 3);
  assert.equal(f.actor.state, 'ready');
  f.source.input.idleSeconds = 300;
  f.advance(1000);
  await f.fire(220);
  assert.equal(f.actor.state, 'resting');
  assert.equal(f.events.length, 3);
  f.source.input.idleSeconds = 309;
  f.advance(9000);
  await f.fire(350);
  assert.equal(f.events.length, 3);
  f.source.input.idleSeconds = 310;
  f.advance(1000);
  await f.fire(350);
  await f.fire(350);
  assert.deepEqual(f.events.slice(3), [{ type: 'sleep' }]);
  f.source.input.idleSeconds = 0;
  await f.fire(350);
  assert.equal(f.actor.state, 'ready');
  assert.deepEqual(f.events.slice(-2).map(e => e.type), ['wake', 'look']);
  f.source.input = null;
  await f.fire(65);
  assert.equal(f.events.at(-1).y, 0);
  assert.deepEqual(f.delays(), [1000]);
});

test('fixed gaze polls only for rest, while reduced motion permits sleep and skips taps', async () => {
  const f = fixture({ id: 'office-hamster', prefs: { follow: 'fixed', idleMinutes: 1 } });
  await f.fire(0);
  assert.deepEqual(f.delays(), [1000]);
  f.source.input.idleSeconds = 70;
  f.advance(69000);
  await f.fire(1000);
  assert.deepEqual(f.events, [{ type: 'sleep' }]);
  f.emit('pointerenter');
  assert.equal(f.events.at(-1).type, 'wake');
  assert.equal(f.actor.state, 'ready');
  f.edit({ idle: false });
  assert.deepEqual(f.delays(), []);
  f.edit({ idle: true, follow: 'gaze' });
  f.reduce();
  f.behavior.click();
  assert.deepEqual(f.delays(), [0]);
  await f.fire(0);
  assert.equal(f.actor.state, 'ready');
  f.advance(70000);
  await f.fire(1000);
  assert.equal(f.events.at(-1).type, 'sleep');
  assert.equal(f.events.some(e => e.type === 'look'), false);
});

test('desktop taps respond immediately, upgrade on a quick repeat and never queue a notification delay', () => {
  const f = fixture({ id: 'red-panda', prefs: { follow: 'fixed', idle: false } });
  f.behavior.click();
  assert.deepEqual(f.taps().map(e => e.repeat), [false]);
  assert.deepEqual(f.delays(), []);
  f.advance(90);
  f.behavior.click();
  assert.deepEqual(f.taps().map(e => e.repeat), [false, true]);
  for (let i = 0; i < 6; i++) {
    f.advance(90);
    f.behavior.click();
  }
  assert.equal(f.taps().length, 2, 'a burst should let the cheer finish');
  f.advance(400);
  f.behavior.click();
  assert.equal(f.taps().at(-1).repeat, true);
  f.advance(701);
  f.behavior.click();
  assert.deepEqual(f.taps().map(e => e.repeat), [false, true, true, false]);
  assert.deepEqual(f.delays(), []);
});

test('navigation, drag, disabled clicks and work break a click sequence', () => {
  const f = fixture({ id: 'red-panda', prefs: { follow: 'fixed', idle: false } });
  f.behavior.click();
  f.behavior.resetClicks();
  f.behavior.click();
  f.behavior.drag(true);
  f.behavior.click();
  assert.deepEqual(f.delays(), []);
  f.behavior.drag(false);
  assert.deepEqual(f.events.slice(-2), [{ type: 'drag', active: true }, { type: 'drag', active: false }]);
  f.behavior.click();
  f.edit({ click: false });
  f.behavior.click();
  assert.deepEqual(f.delays(), []);
  assert.equal(f.taps().length, 3);
  f.edit({ click: true });
  f.behavior.click();
  f.behavior.setState('working');
  f.behavior.setState('resting');
  f.behavior.click();
  assert.deepEqual(f.taps().map(e => e.repeat), [false, false, false, false, false]);
});

test('work and completion have priority, a pending task precludes naps, and sampling resumes at rest', async () => {
  const f = fixture();
  f.source.input.idleSeconds = 700;
  f.behavior.setState('ready');
  f.advance(700000);
  await f.fire(0);
  assert.equal(f.events.some(e => e.type === 'sleep'), false);
  f.behavior.click();
  for (const state of ['working', 'complete']) {
    f.behavior.setState(state);
    const count = f.events.length;
    f.behavior.click(); f.behavior.drag(true);
    assert.equal(f.behavior.speech(true, 0.8), false);
    assert.equal(f.events.length, count);
    assert.deepEqual(f.delays(), []);
  }
  f.behavior.setState('resting');
  await f.fire(0);
  assert.equal(f.actor.state, 'ready');
  assert.equal(f.events.some(e => e.type === 'sleep'), false);
  f.advance(310000);
  await f.fire(220);
  assert.equal(f.events.at(-1).type, 'sleep');
});

test('old OS idle readings cannot force a new companion, greeting, drag or speech straight back to sleep', async () => {
  const f = fixture({ prefs: { idleMinutes: 1, follow: 'fixed' } });
  f.source.input.idleSeconds = 900;
  await f.fire(0);
  assert.equal(f.actor.state, 'ready');
  for (const action of ['click', 'drag', 'speech']) {
    f.advance(70000);
    await f.fire(1000);
    assert.equal(f.events.at(-1).type, 'sleep');
    let delay = 350;
    if (action === 'drag' || action === 'speech') {
      f.behavior[action](true);
      f.advance(120000);
      f.behavior[action](false);
      delay = 0;
    } else {
      f.behavior.click();
    }
    assert.equal(f.actor.state, 'ready');
    if (action === 'click') assert.equal(f.events.at(-1).type, 'tap');
    f.advance(59999 - delay);
    await f.fire(delay);
    assert.equal(f.actor.state, 'ready', action);
  }
});

test('turning off greetings still permits wake and cancelling a preview cannot leave a sleep timer', async () => {
  const f = fixture({ prefs: { idleMinutes: 1, click: false } });
  f.advance(80000);
  f.source.input.idleSeconds = 80;
  await f.fire(0);
  assert.equal(f.events.at(-1).type, 'sleep');
  f.behavior.click();
  assert.equal(f.events.at(-1).type, 'wake');
  assert.equal(f.actor.state, 'ready');
  assert.equal(f.taps().length, 0);
  for (const action of ['cancel', 'disable', 'dispose']) {
    const demo = fixture({ preview: true });
    assert.equal(demo.behavior.toggleSleep(), true);
    assert.equal(demo.actor.state, 'resting');
    if (action === 'cancel') assert.equal(demo.behavior.toggleSleep(), false);
    if (action === 'disable') demo.edit({ idle: false });
    if (action === 'dispose') demo.behavior.dispose();
    assert.deepEqual(demo.delays(), []);
    if (action !== 'dispose') assert.equal(demo.actor.state, 'ready');
  }
});

test('a stale input reply after a local click, repeated syncs and a keypress while seated respect the full wait', async () => {
  const f = fixture({ prefs: { idleMinutes: 1 } });
  let resolve;
  f.source.input = new Promise(done => { resolve = done; });
  f.advance(100000);
  const pending = f.fire(0);
  f.behavior.click();
  resolve({idleSeconds: 500});
  await pending;
  assert.equal(f.actor.state, 'ready');
  f.source.input = { idleSeconds: 500 };
  f.advance(59780);
  f.behavior.setState('resting');
  f.behavior.refresh();
  await f.fire(220);
  assert.equal(f.actor.state, 'resting');
  f.source.input.idleSeconds = 0;
  await f.fire(350);
  assert.equal(f.actor.state, 'ready');
  assert.equal(f.events.some(e => e.type === 'sleep'), false);
});

test('static, disabled and disposed companions never read input and stale replies cannot restart sampling', async () => {
  const still = fixture({ id: 'mint-mailbox' });
  still.behavior.click();
  assert.equal(still.handlers.size, 0);
  assert.deepEqual(still.delays(), []);
  for (const action of ['disable', 'dispose', 'drag', 'work']) {
    const f = fixture();
    let resolve;
    f.source.input = new Promise(done => { resolve = done; });
    const pending = f.fire(0);
    if (action === 'disable') f.edit({ enabled: false });
    if (action === 'dispose') f.behavior.dispose();
    if (action === 'drag') f.behavior.drag(true);
    if (action === 'work') f.behavior.setState('working');
    const count = f.events.length;
    resolve({ x: 300, y: 0, idleSeconds: 600 });
    await pending;
    assert.equal(f.events.length, count);
    assert.deepEqual(f.delays(), []);
    assert.equal(f.reads(), 1);
    f.behavior.dispose();
    assert.equal(f.handlers.size, 0);
  }
});

test('preview responds to local pointer, click and sleep only, without a desktop sampler', () => {
  const f = fixture({ preview: true, id: 'silver-girl' });
  assert.equal(f.behavior.toggleSleep(), true);
  assert.equal(f.actor.state, 'resting');
  assert.deepEqual(f.delays(), [1200]);
  f.emit('pointermove', { clientX: 0, clientY: 100 });
  assert.deepEqual(f.sleep, [true, false]);
  assert.equal(f.actor.state, 'ready');
  assert.deepEqual(f.delays(), []);
  assert.equal(f.events.at(-1).x, -1);
  f.emit('pointerleave');
  assert.equal(f.events.at(-1).x, 0);
  f.behavior.toggleSleep();
  f.fire(1200);
  assert.equal(f.events.at(-1).type, 'sleep');
  f.emit('click'); f.emit('click');
  assert.equal(f.actor.state, 'ready');
  assert.deepEqual(f.taps().map(e => e.repeat), [false, true]);
  f.actor.state = 'working';
  assert.equal(f.behavior.toggleSleep(), false);
  f.emit('click');
  assert.equal(f.taps().length, 2);
  assert.equal(f.reads(), 0);
  assert.deepEqual(f.delays(), []);
});

test('reserved mouth input is clamped, stops on drag and cannot pin a failed or unsupported renderer', () => {
  const f = fixture({ id: 'silver-boy' });
  assert.equal(f.behavior.speech(true, 8), true);
  assert.equal(f.events.at(-1).mouth, 1);
  f.behavior.speech(true, NaN);
  assert.equal(f.events.at(-1).mouth, 0);
  f.behavior.click();
  assert.deepEqual(f.delays(), []);
  f.behavior.drag(true);
  assert.deepEqual(f.events.at(-2), { type: 'speech', active: false, mouth: 0 });
  f.behavior.drag(false);
  assert.deepEqual(f.delays(), [0]);
  f.actor.accepts = false;
  assert.equal(f.behavior.speech(true, 0.2), false);
  assert.deepEqual(f.delays(), [0]);
  assert.equal(fixture({ id: 'moonlight-box' }).behavior.speech(true, 1), false);
});
