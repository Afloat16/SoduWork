'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { once } = require('node:events');

function installGlobals(t, globals) {
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
}

// Use native import() so these checks exercise the same module graph as the renderer.
// Canvas creation is a controlled failure on Node. No GPU or real window is required.
function fixture(t) {
  const events = new EventTarget();
  const doc = new EventTarget();
  doc.hidden = false;
  let attempts = 0;
  doc.createElement = name => {
    assert.equal(name, 'canvas');
    attempts += 1;
    throw new Error('Canvas unavailable');
  };
  const container = { nodeType: 1, ownerDocument: doc };
  const win = {};
  const globals = { window: win, IntersectionObserver: class {
    constructor(fn) { this.fn = fn; }
    observe(element) {
      assert.equal(element, container);
      this.onChange = e => this.fn([{ isIntersecting: e.type === 'enter' }]);
      events.addEventListener('enter', this.onChange);
      events.addEventListener('leave', this.onChange);
    }
    disconnect() {
      events.removeEventListener('enter', this.onChange);
      events.removeEventListener('leave', this.onChange);
    }
  } };
  installGlobals(t, globals);
  const bridge = require.resolve('../components/companion-3d/adapter.js');
  delete require.cache[bridge];
  require(bridge);
  t.after(() => { delete require.cache[bridge]; });
  return {
    doc, container, events,
    attempts: () => attempts,
    mount: (id, onError) => win.Companion3D.mount(container, id, { onError }),
  };
}

test('3D companions reject unregistered IDs before loading any module', t => {
  const host = fixture(t);
  assert.throws(() => host.mount('../renderer.js'), RangeError);
  assert.throws(() => host.mount('space-bot'), RangeError);
  assert.equal(host.attempts(), 0);
});

test('offscreen or paused 3D mounts defer loading and request fallback once if unavailable', async t => {
  const host = fixture(t);
  const failed = once(host.events, 'fallback');
  const errors = [];
  const avatar = host.mount('tianqing', error => {
    errors.push(error.message);
    host.events.dispatchEvent(new Event('fallback'));
  });
  avatar.pause();
  avatar.setState('working');
  host.events.dispatchEvent(new Event('enter'));
  host.doc.hidden = true;
  avatar.resume();
  await import('../components/companion-3d/scene.mjs');
  assert.equal(host.attempts(), 0);
  host.doc.hidden = false;
  host.doc.dispatchEvent(new Event('visibilitychange'));
  await failed;
  avatar.setState('ready');
  avatar.resume();
  host.events.dispatchEvent(new Event('enter'));
  assert.equal(avatar.hitTest(10, 10), false);
  assert.equal(host.attempts(), 1);
  assert.deepEqual(errors, ['Canvas unavailable']);
  avatar.dispose();
  avatar.dispose();
});

test('switching a 3D appearance cancels pending mounts, including a late import', async t => {
  const host = fixture(t);
  const errors = [];
  const previous = host.mount('tianqing', e => errors.push(e.message));
  host.events.dispatchEvent(new Event('enter'));
  const current = host.mount('silver-boy', e => errors.push(e.message));
  host.events.dispatchEvent(new Event('enter'));
  current.dispose();
  previous.resume();
  assert.equal(previous.interact({ type: 'tap' }), false);
  assert.equal(current.interact({ type: 'wake' }), false);
  current.setState('complete');
  await import('../components/companion-3d/scene.mjs');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.attempts(), 0);
  assert.deepEqual(errors, []);
  assert.equal(current.hitTest(10, 10), false);
});

test('events arriving before import respect visible task and drag or speech priority', t => {
  const host = fixture(t);
  const actor = host.mount('silver-girl');
  assert.equal(actor.interact({ type: 'look', x: 1, y: -1 }), true);
  assert.equal(actor.interact({ type: 'sleep' }), false, 'a newly mounted actor is standing');
  actor.setState('resting');
  assert.equal(actor.interact({ type: 'sleep' }), true);
  assert.equal(actor.interact({ type: 'look', x: 0, y: 0 }), false);
  assert.equal(actor.interact({ type: 'wake' }), true);
  assert.equal(actor.interact({ type: 'drag', active: true }), true);
  assert.equal(actor.interact({ type: 'tap' }), false);
  assert.equal(actor.interact({ type: 'sleep' }), false);
  assert.equal(actor.interact({ type: 'drag', active: false }), true);
  assert.equal(actor.interact({ type: 'speech', active: true, mouth: 0.8 }), true);
  assert.equal(actor.interact({ type: 'sleep' }), false);
  assert.equal(actor.interact({ type: 'speech', active: false }), true);
  actor.setState('ready');
  assert.equal(actor.interact({ type: 'sleep' }), false);
  assert.equal(actor.interact({ type: 'tap', repeat: true }), true);
  for (const state of ['working', 'complete']) {
    actor.setState(state);
    for (const type of ['look', 'tap', 'sleep', 'speech', 'drag', 'wake']) {
      assert.equal(actor.interact({ type, active: true, x: -1, y: 1, mouth: 1 }), false);
    }
    assert.equal(actor.interact({ type: 'reset' }), true);
  }
  actor.setState('resting');
  assert.equal(actor.interact({ type: 'sleep' }), true);
  assert.equal(actor.interact({ type: 'bogus' }), false);
  actor.dispose();
});

test('the basketball completes a bounce and returns to rest on both levels of detail', async () => {
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  await assert.rejects(loadModel('../untrusted'), RangeError);
  const { Model } = await loadModel('basketball-chick');
  for (const compact of [true, false]) {
    const bird = new Model({ compact });
    const floor = bird.ball.position.y;
    let peak = floor;
    for (let tick = 0; tick < 100; tick++) {
      bird.update(1 / 60, { tap: tick < 18 ? 1 : 0 });
      assert.ok(bird.ball.position.y >= floor);
      peak = Math.max(peak, bird.ball.position.y);
    }
    assert.ok(peak > floor + 50);
    assert.equal(bird.ball.position.y, floor);
    assert.equal(bird.ball.parent, bird.object3D);
    let triangles = 0;
    bird.object3D.traverse(node => {
      if (!node.isMesh) return;
      const g = node.geometry;
      assert.ok(g.attributes.position.array.every(Number.isFinite));
      triangles += (g.index?.count ?? g.attributes.position.count) / 3;
    });
    if (compact) assert.ok(triangles > 0 && triangles < 30000);
  }
});

test('only host events schedule rest and resets preserve the completion gesture', async () => {
  const { PetMotion } = await import('../components/companion-3d/tianqing/PetMotion.mjs');
  for (const canSit of [false, true]) {
    const motion = new PetMotion();
    const input = { sleeping: false, dragging: false, x: 0, y: 0, mouth: 0 };
    const update = () => motion.update(0.1, input, canSit, performance.now());
    for (let i = 0; i < 1210; i++) update();
    assert.equal(update().sleep, 0);
    input.sleeping = true;
    for (let i = 0; i < 12; i++) update();
    const rest = update();
    assert.ok(rest.sleep > 0.95);
    assert.equal(rest.sit, Number(canSit));
    input.sleeping = false;
    for (let i = 0; i < 20; i++) update();
    assert.ok(update().sleep < 0.001);
    motion.setState('complete');
    for (let i = 0; i < 5; i++) update();
    motion.resetInteraction();
    assert.equal(update().wave, 1);
    motion.setState('working');
    assert.equal(update().wave, 0);
  }
});

test('eyes, grip, and mouth converge smoothly, taps expire instead of replaying', async () => {
  const { PetMotion } = await import('../components/companion-3d/tianqing/PetMotion.mjs');
  const motion = new PetMotion();
  const input = { sleeping: false, dragging: false, x: 1, y: -1, mouth: 0.7 };
  const tick = (now = 0) => motion.update(1 / 30, input, true, now);
  const initial = tick();
  assert.ok(initial.lookX > 0 && initial.lookX < 1);
  assert.ok(initial.lookY < 0 && initial.lookY > -1);
  assert.ok(initial.mouth > 0 && initial.mouth < 0.7);
  Object.assign(input, { x: 0, y: 0, mouth: 0, dragging: true });
  for (let i = 0; i < 30; i++) tick();
  const held = tick();
  assert.ok(held.lift > 0.99 && held.lookX < 0.001 && Math.abs(held.lookY) < 0.001);
  assert.ok(held.mouth < 0.001);
  Object.assign(input, { dragging: false, tap: { start: 20, repeat: false } });
  assert.ok(tick(60).tap > 0);
  assert.equal(tick(80).cheer, 0);
  input.tap.repeat = true;
  assert.ok(tick(100).cheer > 0);
  motion.resetInteraction();
  assert.equal(tick(3000).tap, 0);
  assert.equal(tick(3000).cheer, 0);
  assert.equal(tick(3000).lift, 0);
});

test('the frame clock preserves pacing on desktop displays and drops missed ticks', async () => {
  const { createFrameClock } = await import('../components/companion-3d/scene.mjs');
  for (const hz of [60, 90, 120, 144, 165]) {
    for (const rate of [60, 20, 10]) {
      const due = createFrameClock();
      let count = 0;
      for (let tick = 0; tick < hz * 10; tick++) {
        const time = Math.round(10000 * tick / hz) / 10;
        if (due(time, rate)) count++;
      }
      assert.equal(count, rate * 10, hz + 'Hz targeting ' + rate);
    }
  }
  const due = createFrameClock();
  assert.equal(due(0, 10), true);
  assert.equal(due(9, 10), false);
  assert.equal(due(17, 60), true, 'no waiting on a previous sleep timer when dragging starts');
  assert.equal(due(6000, 60), true);
  assert.equal(due(6001, 60), false, 'no catch-up repaint after a long stall');
});

const humanIds = ['tianqing', 'yaochuan', 'silver-boy', 'silver-girl'];

const { installFaceCanvas } = require('./fixtures/companion-face-canvas.cjs');

test('compact desktop meshes retain the preview rig and use a smaller face texture', async t => {
  installFaceCanvas(t);
  const { loadModel } = await import('../components/companion-3d/scene.mjs');

  function measure(character) {
    let triangles = 0;
    let texture;
    character.object3D.traverse(node => {
      if (!node.isMesh) return;
      const g = node.geometry;
      triangles += (g.index?.count ?? g.attributes.position.count) / 3;
      assert.ok(g.attributes.position.array.every(Number.isFinite));
      if (node.material.map) texture = node.material.map;
    });
    return { triangles, texture };
  }

  for (const id of humanIds) {
    const { Model, canSit } = await loadModel(id);
    assert.equal(canSit, true, id);
    const small = new Model({ compact: true });
    const full = new Model();
    assert.equal(small.kind, id);
    assert.equal(full.kind, id);
    const desktop = measure(small);
    const preview = measure(full);
    assert.ok(desktop.triangles > 0 && desktop.triangles < preview.triangles / 2);
    assert.ok(desktop.triangles < 30000, id);
    assert.equal(desktop.texture.image.width, 256);
    assert.equal(preview.texture.image.width, 768);
    const version = desktop.texture.version;
    const pose = { lookX: 1, lookY: -1, lift: 0.9, mouth: 0.7 };
    for (const character of [small, full]) character.update(1 / 30, pose);
    assert.deepEqual(small.head.rotation.toArray(), full.head.rotation.toArray());
    assert.ok(desktop.texture.version > version);
    const held = desktop.texture.version;
    small.update(0, pose);
    assert.equal(desktop.texture.version, held);
    for (const character of [small, full]) character.update(1 / 30, { sit: 1, sleep: 1 });
    assert.deepEqual(small.rig.root.position.toArray(), full.rig.root.position.toArray());
  }
});

test('human assistants listen, operate the tablet, wave, sit awake and then nod off', async t => {
  installFaceCanvas(t);
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  for (const id of humanIds) {
    const { Model } = await loadModel(id);
    for (const compact of [true, false]) {
      const actor = new Model({ compact });
      const { root, torso, arms, legs } = actor.rig;
      // Measure wrist positions relative to the body, independent of its sway.
      const wrists = pose => {
        for (let i = 0; i < 30; i++) actor.update(1 / 30, pose);
        return arms.map(({ hand }) => torso.worldToLocal(hand.getWorldPosition(hand.position.clone())));
      };
      const [, idle] = wrists({});
      const [, ready] = wrists({ state: 'listening' });
      assert.ok(ready.y > idle.y + 300 && ready.y > arms[1].upper.position.y, id);
      assert.equal(torso.getObjectByName('work-tablet'), undefined, id);
      const [support, operating] = wrists({ state: 'thinking' });
      const screen = torso.getObjectByName('work-tablet');
      assert.ok(screen.visible && screen.scale.x > 0.95, id);
      assert.ok(support.x < screen.position.x && support.z > 180, id);
      assert.ok(operating.x > screen.position.x && operating.z > screen.position.z, id);
      assert.ok(operating.y < ready.y - 180 && actor.head.rotation.x > 0.12, id);
      const [, moving] = wrists({ state: 'thinking' });
      assert.ok(operating.distanceTo(moving) > 15, id);
      const [wave] = wrists({ wave: 1 });
      assert.ok(wave.y > arms[0].upper.position.y && !screen.visible, id);
      wrists({ sit: 1 });
      assert.ok(root.position.y < -400 && legs.every(leg => leg.upper.rotation.x < -1.5), id);
      const awake = actor.head.rotation.x;
      wrists({ sit: 1, sleep: 1 });
      assert.ok(actor.head.rotation.x > awake + 0.2, id);
      wrists({ state: 'thinking' });
      assert.equal(root.position.y, 0, id);
      assert.equal(torso.getObjectByName('work-tablet'), screen, id);
      assert.equal(screen.visible, true, id);
    }
  }
});

test('human tablets face their operator, who supports the rear and taps the live selection', async t => {
  installFaceCanvas(t);
  const { loadModel, createStage } = await import('../components/companion-3d/scene.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  const { camera } = createStage(1);
  camera.updateMatrixWorld();
  for (const id of humanIds) {
    const { Model } = await loadModel(id);
    for (const compact of [true, false]) {
      const actor = new Model({ compact });
      const { torso, arms } = actor.rig;
      const work = { state: 'thinking' };
      for (let i = 0; i < 60; i++) actor.update(1 / 30, work);
      const screen = torso.getObjectByName('work-tablet');
      const cursor = screen.getObjectByName('work-selection');
      let contact = Infinity, lift = 0, touching = 0, firstX = Infinity, lastX = -Infinity;

      for (let i = 0; i < 48; i++) {
        actor.update(1 / 30, work);
        const eye = actor.head.localToWorld(new Vector3(0, 125, 173));
        const facing = screen.worldToLocal(eye).normalize();
        const viewer = screen.worldToLocal(new Vector3(0, 1.02, 10)).normalize();
        assert.ok(facing.z > 0.8 && viewer.z < -0.25, id + ' reads the screen');
        assert.ok(actor.head.rotation.x > 0.3, id + ' looks down');
        const supporting = screen.worldToLocal(arms[0].hand.getWorldPosition(new Vector3()));
        assert.ok(supporting.z < -15 && supporting.y < 0, id + ' supports the underside');
        const index = arms[1].hand.localToWorld(new Vector3(-25, -85, -10));
        const tip = screen.worldToLocal(index);
        assert.ok(Math.hypot(tip.x - cursor.position.x, tip.y - cursor.position.y) < 1, id + ' hits selection');
        // Selection surface at local z=23.5, fingertip radius 7.
        assert.ok(tip.z >= 30 && Math.abs(tip.x) < 130 && Math.abs(tip.y) < 74, id + ' stays over glass');
        if (tip.z < 31) {
          touching++;
          firstX = Math.min(firstX, tip.x);
          lastX = Math.max(lastX, tip.x);
        }
        const rim = screen.localToWorld(new Vector3(tip.x, 98, 12)).project(camera);
        const projected = screen.localToWorld(tip.clone()).project(camera);
        assert.ok(projected.y - rim.y < 0.015, id + ' leaves no visible gap above the tablet');
        contact = Math.min(contact, tip.z - 30.5);
        lift = Math.max(lift, tip.z - 30.5);
      }
      assert.ok(touching >= 30 && lastX - firstX > 65, id + ' rests and slides on the screen');
      assert.ok(Math.abs(contact) < 1 && lift > 24, id + ' taps and lifts clear');
      for (let i = 0; i < 30; i++) actor.update(1 / 30, {});
      assert.equal(screen.visible, false);
      assert.ok(arms[1].hand.children[0].morphTargetInfluences[0] < 0.01, id + ' relaxes the fingers');
    }
  }
});
