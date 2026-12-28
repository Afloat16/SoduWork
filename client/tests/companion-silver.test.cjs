'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { installFaceCanvas } = require('./fixtures/companion-face-canvas.cjs');

test('the raised left palm faces forward with the thumb inboard and turns smoothly to the tablet', async t => {
  installFaceCanvas(t);
  const { loadModel } = await import('../components/companion-3d/scene.mjs');
  const { Vector3 } = await import('../components/companion-3d/vendor/three.module.min.mjs');
  for (const id of ['silver-boy', 'silver-girl', 'tianqing', 'yaochuan']) {
    const { Model } = await loadModel(id);
    for (const compact of [true, false]) {
      const actor = new Model({ compact });
      const { torso, arms } = actor.rig;
      const { upper, lower, hand } = arms[1];
      const wristRotation = hand.quaternion.clone();
      const sleeveRotation = lower.quaternion.clone();
      const local = (node, x = 0, y = 0, z = 0) =>
        torso.worldToLocal(node.localToWorld(new Vector3(x, y, z)));

      for (const state of ['listening', 'thinking', 'listening']) {
        for (let frame = 0; frame < 150; frame++) {
          actor.update(1 / 60, { state });
          // A shortest-arc flip can hide between two valid end poses.
          assert.ok(wristRotation.angleTo(hand.quaternion) < 0.6, id + ' wrist continuity');
          assert.ok(sleeveRotation.angleTo(lower.quaternion) < 0.6, id + ' forearm continuity');
          wristRotation.copy(hand.quaternion);
          sleeveRotation.copy(lower.quaternion);
          if (state !== 'listening' || frame < 60) continue;

          const wrist = local(hand);
          const elbow = local(lower);
          const fingers = local(hand, 0, -1, 0).sub(wrist);
          // In sculptHand the fingers curl towards -Z, the left thumb towards -X.
          const palm = local(hand, 0, 0, -1).sub(wrist);
          const thumb = local(hand, -49, -62, -15);
          assert.ok(palm.z > 0.85 && thumb.x < wrist.x - 20, id + ' left palm');
          assert.ok(elbow.y < upper.position.y && elbow.z > 0, id + ' relaxed elbow');
          assert.ok(fingers.y > 0.85 && fingers.angleTo(wrist.sub(elbow)) < Math.PI / 6, id + ' relaxed wrist');
        }
      }
    }
  }
});
