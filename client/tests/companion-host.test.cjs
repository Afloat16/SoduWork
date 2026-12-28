'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = name => fs.readFileSync(path.join(__dirname, '../components/pet', name + '.js'), 'utf8');

function overlay() {
  const listeners = {}, timers = new Map(), actors = [], classes = new Set();
  const pet = {
    dataset: {}, style: {}, offsetWidth: 72, offsetHeight: 72, toggleAttribute() {},
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
  };
  const ctx = {
    cfg: { petStyleId: 'office-hamster', petVisible: true },
    soduWorkAPI: { onCompanionVisibility(fn) {
      listeners.nativeVisibility = fn;
      return () => { delete listeners.nativeVisibility; };
    } },
    addEventListener(name, fn) { listeners[name] = fn; },
    document: { getElementById: () => pet, hidden: false,
      addEventListener(name, fn) { listeners[name] = fn; } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    CompanionRenderer: { mount(container, item, options) {
      assert.equal(container, pet);
      const actor = { id: item.id, poses: [], disposed: false, silhouette: options.onSilhouette,
        setState(state) { assert.equal(this.disposed, false); this.poses.push(state); },
        dispose() { assert.equal(this.disposed, false); this.disposed = true; } };
      actors.push(actor);
      return actor;
    } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const name of ['companion-registry', 'companion-host', 'pet-refresh']) vm.runInContext(source(name), ctx);
  const fire = ms => {
    for (const [fn, delay] of [...timers]) if (delay === ms) { timers.delete(fn); fn(); }
  };
  return { ctx, pet, timers, actors, listeners, fire, sync: ctx.CompanionHost.sync };
}

test('only a visible static face blinks, without invalidating the native overlay geometry', () => {
  const { ctx, sync, pet, timers, listeners, fire } = overlay();
  ctx.cfg.petStyleId = 'soduwork-logo';
  const classes = new Set();
  let lids = false;
  const svg = { querySelector: selector => selector === '.lid' && lids,
    classList: { add: value => classes.add(value), remove: value => classes.delete(value) } };
  ctx.document.getElementById = id => id === 'petSvg' ? svg : pet;
  sync();
  assert.equal(timers.size, 0, 'art without eyelids does not schedule a blink');
  lids = true;
  sync(); sync();
  const blink = () => {
    assert.equal(timers.size, 1);
    const [delay] = timers.values();
    assert.ok(delay >= 3000 && delay <= 7500);
    fire(delay);
    assert.equal(classes.has('blinking'), true);
    assert.equal(pet.classList.contains('blinking'), false);
  };
  blink();
  fire(130);
  assert.equal(classes.has('blinking'), false);
  blink();
  listeners.nativeVisibility(false);
  assert.equal(timers.size, 0);
  assert.equal(classes.has('blinking'), false);
  listeners.nativeVisibility(true);
  ctx.document.hidden = true; listeners.visibilitychange();
  assert.equal(timers.size, 0);
  ctx.document.hidden = false; listeners.visibilitychange();
  blink();
  ctx.cfg.petVisible = false; sync();
  assert.equal(timers.size, 0);
  assert.equal(classes.has('blinking'), false);
});

test('the ball and body receive clicks without reserving the gap between them', () => {
  const { ctx, sync, actors, pet } = overlay();
  ctx.cfg.petStyleId = 'basketball-chick';
  Object.assign(pet, { offsetWidth: 136, offsetHeight: 152 });
  const data = new Uint8ClampedArray(24 * 24 * 4);
  for (let y = 16; y < 22; y++) {
    for (let x = 3; x < 23; x++) if (x < 13 || x >= 17) data[4 * (24 * y + x) + 3] = 255;
  }
  ctx.document.createElement = () => ({
    getContext: () => ({ clearRect() {}, drawImage() {}, getImageData: () => ({ data }) })
  });
  sync();
  const input = () => Array.from(ctx.CompanionHost.hitRects({ x: 0, y: 0, width: 240, height: 240 }), r => ({ ...r }));
  const sample = () => actors[0].silhouette({ tagName: 'CANVAS', width: 136, height: 152 });
  sample();
  const separate = [{ x: 30, y: 160, width: 100, height: 60 }, { x: 170, y: 160, width: 60, height: 60 }];
  assert.deepEqual(input(), separate);
  data.fill(255);
    ctx.petPointerId = 0;
    sample();
    assert.deepEqual(input(), separate, 'no GPU read between pointerdown and drag threshold');
    ctx.petPointerId = null;
    pet.classList.add('dragging');
  sample();
  assert.deepEqual(input(), separate);
  pet.classList.remove('dragging');
  sample();
  assert.deepEqual(input(), [{ x: 0, y: 0, width: 240, height: 240 }]);
});

test('only changed silhouette bands request layout and hit areas follow the current bounds', () => {
  const { ctx, sync, actors, listeners } = overlay();
  const data = new Uint8ClampedArray(24 * 24 * 4);
  const pixel = 4 * (24 * 5 + 3);
  data[pixel + 3] = 255;
  ctx.document.createElement = () => ({
    getContext: () => ({ clearRect() {}, drawImage() {}, getImageData: () => ({ data }) }),
  });
  let updates = 0;
  ctx.requestOverlayShapeSync = delay => { if (delay === 0) updates++; };
  const sample = () => actors.at(-1).silhouette({ tagName: 'CANVAS', width: 72, height: 72 });
  const hit = bounds => Array.from(ctx.CompanionHost.hitRects(bounds), r => ({ ...r }));
  sync();
  for (let i = 0; i < 100; i++) {
    data[pixel] = i;
    sample();
  }
  assert.equal(updates, 1, 'color changes inside the silhouette do not invalidate layout');
  assert.deepEqual(hit({ x: 0, y: 0, width: 240, height: 240 }), [{ x: 30, y: 50, width: 10, height: 10 }]);
  assert.deepEqual(hit({ x: -80, y: 10, width: 120, height: 48 }), [{ x: -65, y: 20, width: 5, height: 2 }]);
  data[pixel + 7] = 255;
  sample();
  assert.equal(updates, 2, 'a changed edge with the same band count still invalidates layout');
  assert.deepEqual(hit({ x: 0, y: 0, width: 240, height: 240 }), [{ x: 30, y: 50, width: 20, height: 10 }]);
  listeners.nativeVisibility(false);
  sample();
  assert.equal(updates, 2);
  listeners.nativeVisibility(true);
  sample();
  assert.equal(updates, 3, 'a remounted companion must submit its initial silhouette again');
});

test('native hiding stops the actor despite a visible document and resumes only the latest task pose', () => {
  const { ctx, sync, actors, listeners, timers } = overlay();
  sync('complete');
  assert.equal(actors.length, 1, 'first paint cannot depend on a native visibility event');
  listeners.nativeVisibility(false);
  assert.equal(ctx.document.hidden, false);
  assert.equal(actors[0].disposed, true);
  assert.equal(timers.size, 0);
  ctx.cfg.petStyleId = 'tianqing';
  sync('working');
  listeners.visibilitychange();
  assert.equal(actors.length, 1, 'tasks and preferences cannot wake a hidden overlay');
  listeners.nativeVisibility(true);
  listeners.nativeVisibility(true);
  assert.equal(actors.length, 2);
  assert.equal(actors[1].id, 'tianqing');
  assert.deepEqual(actors[1].poses, ['working']);
  listeners.nativeVisibility(false);
  ctx.cfg.petVisible = false;
  listeners.nativeVisibility(true);
  assert.equal(actors.length, 2, 'native show cannot override the user hiding the pet');
  listeners.pagehide();
  assert.equal(listeners.nativeVisibility, undefined);
});

test('a confirmed changed snapshot updates the companion even without a task event', () => {
  const { ctx, sync, actors, listeners, timers, fire } = overlay();
  sync('resting');
  ctx.updatePet = () => sync('working');
  const notify = detail => listeners['soduwork-task-source']({ detail });
  notify({ online: false, tasksChanged: true });
  notify({ online: true, tasksChanged: false });
  assert.equal(timers.size, 0);
  notify({ online: true, tasksChanged: true });
  notify({ online: true, tasksChanged: true });
  assert.equal(timers.size, 1);
  fire(110);
  assert.deepEqual(actors[0].poses, ['ready', 'working']);
});

test('new, empty and already completed task lists start standing without a celebration', () => {
  for (const first of [undefined, 'complete']) {
    const f = overlay();
    f.sync(first);
    assert.deepEqual(f.actors[0].poses, ['ready']);
    f.sync('complete');
    f.sync('complete');
    assert.equal(f.timers.size, 0);
    assert.ok(f.actors[0].poses.every(pose => pose === 'ready'));
  }
});

test('only continuous idle seats the live actor, even across task refreshes and a completion', async () => {
  const { ctx, sync, actors, pet, timers, fire } = overlay();
  let now = 0;
  ctx.performance = { now: () => now };
  ctx.cfg.petBehavior = { follow: 'fixed', idleMinutes: 1 };
  ctx.soduWorkAPI.getCompanionInput = () => ({ idleSeconds: 900 });
  pet.addEventListener = pet.removeEventListener = () => {};
  vm.runInContext(source('companion-behavior'), ctx);
  const sample = async ms => {
    now += ms;
    assert.equal(timers.size, 1);
    const [fn] = timers.keys();
    timers.delete(fn);
    await fn();
  };
  sync();
  const actor = actors[0];
  const events = [];
  const pose = () => actor.poses.at(-1);
  actor.interact = e => events.push(e.type);
  assert.equal(pose(), 'ready');
  await sample(59000);
  sync();
  assert.equal(pose(), 'ready');
  await sample(1000);
  assert.equal(pose(), 'resting');
  sync('resting');
  await sample(10000);
  assert.equal(events.at(-1), 'sleep');
  sync('ready');
  assert.equal(pose(), 'ready');
  assert.ok(events.includes('wake'));
  assert.equal(timers.size, 0, 'a pending task blocks the idle sampler');
  sync('working');
  assert.equal(pose(), 'working');
  now += 360000;
  sync('complete');
  assert.equal(pose(), 'complete');
  fire(2600);
  sync('complete');
  await sample(59999);
  assert.equal(pose(), 'ready');
  await sample(1);
  assert.equal(pose(), 'resting');
  ctx.CompanionHost.click();
  assert.equal(pose(), 'ready');
  await sample(3000);
  assert.equal(pose(), 'ready');
  await sample(57000);
  assert.equal(pose(), 'resting');
  ctx.cfg.petBehavior.idle = false;
  sync();
  assert.equal(pose(), 'ready');
  assert.equal(timers.size, 0);
});

test('waiting stands through idle and remounts, then celebrates an actual completion', () => {
  const { ctx, sync, actors, pet, timers, listeners, fire } = overlay();
  ctx.cfg.petBehavior = { follow: 'fixed', idleMinutes: 1 };
  ctx.soduWorkAPI.getCompanionInput = () => ({ idleSeconds: 900 });
  pet.addEventListener = pet.removeEventListener = () => {};
  vm.runInContext(source('companion-behavior'), ctx);
  sync('working');
  sync('waiting');
  sync('waiting');
  assert.deepEqual(actors[0].poses, ['working', 'ready']);
  assert.equal(pet.dataset.companionFeedback, 'waiting');
  assert.equal(timers.size, 0, 'no idle sampler while confirmation is pending');
  listeners.nativeVisibility(false);
  assert.equal(pet.dataset.companionFeedback, undefined);
  listeners.nativeVisibility(true);
  assert.equal(pet.dataset.companionFeedback, 'waiting');
  assert.equal(timers.size, 0);
  sync('complete');
  assert.equal(pet.dataset.companionFeedback, undefined);
  fire(2600);
  assert.deepEqual(actors[1].poses, ['ready', 'complete', 'ready']);
  assert.deepEqual([...timers.values()], [0], 'idle sampling resumes after feedback');
});

test('live failure is brief, does not replay on refresh and yields to new work', () => {
  const { sync, actors, pet, timers, fire } = overlay();
  sync('failed');
  assert.equal(pet.dataset.companionFeedback, 'failed');
  assert.deepEqual(actors[0].poses, ['ready']);
  const timer = [...timers.keys()][0];
  sync('failed');
  assert.equal(timers.get(timer), 2600);
  fire(2600);
  sync('failed');
  assert.equal(pet.dataset.companionFeedback, undefined);
  sync('complete');
  assert.equal(timers.size, 0, 'completed history cannot celebrate a failure');
  sync('waiting');
  sync('failed');
  assert.equal(pet.dataset.companionFeedback, 'failed');
  sync('working');
  assert.equal(timers.size, 0);
  assert.equal(pet.dataset.companionFeedback, undefined);
  fire(2600);
  assert.equal(actors[0].poses.at(-1), 'working');
});

test('changing to static art clears cues and never replays an old failure', () => {
  const { ctx, sync, actors, pet, timers } = overlay();
  sync('working');
  sync('failed');
  ctx.cfg.petStyleId = 'mint-mailbox';
  sync();
  sync('waiting');
  sync('failed');
  assert.equal(actors.length, 1);
  assert.equal(pet.dataset.companionFeedback, undefined);
  assert.equal(timers.size, 0);
  ctx.cfg.petStyleId = 'tianqing';
  sync();
  assert.deepEqual(actors[1].poses, ['ready']);
  assert.equal(pet.dataset.companionFeedback, undefined);
  assert.equal(timers.size, 0);
});

test('completion plays once and cannot carry over to a different or hidden companion', () => {
  const { ctx, sync, actors, timers, fire, listeners, pet } = overlay();
  sync('working');
  sync('complete');
  sync('complete');
  fire(2600);
  sync('complete');
  assert.deepEqual(actors[0].poses, ['working', 'complete', 'ready']);
  sync('ready');
  sync('complete');
  ctx.cfg.petStyleId = 'tianqing';
  sync();
  assert.equal(actors[0].disposed, true);
  assert.equal(timers.size, 0);
  assert.deepEqual(actors[1].poses, ['ready']);
  assert.equal(pet.style.height, '152px');
  ctx.document.hidden = true;
  listeners.visibilitychange();
  assert.equal(actors[1].disposed, true);
  ctx.document.hidden = false;
  listeners.visibilitychange();
  assert.deepEqual(actors[2].poses, ['ready']);
  ctx.cfg.petStyleId = 'moonlight-box';
  sync();
  assert.equal(actors[2].disposed, true);
  assert.equal(actors.length, 3, 'static art uses the existing SVG');
  assert.equal(pet.style.height, '72px');
});
