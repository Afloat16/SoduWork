// Adapted from tianqing-3d-pet 1.0.0, src/scene/TianqingCharacter.js. See ../SOURCES.txt.
import * as THREE from '../vendor/three.module.min.mjs'
import { createBody, joint } from './Body.mjs'
import { createHair } from './Hair.mjs'
import { createFace } from './Face.mjs'
import { createOffice, swipeProgress } from './Office.mjs'
import { pointerPitch } from './PetMotion.mjs'

const { damp, lerp } = THREE.MathUtils
const { sin, cos } = Math

// Design coordinates to stage units, with the pivot between the feet.
export class TianqingCharacter {
  constructor({ compact = false } = {}, model = {}) {
    this.kind = model.kind ?? 'tianqing'
    this.note = model.note ?? '天青 · 3D'
    this.rig = (model.body ?? createBody)({ compact })
    const { root, torso } = this.rig
    this.object3D = new THREE.Group()
    this.object3D.scale.setScalar(2 / 1519)
    this.object3D.add(root)
    this.head = joint(torso, 0, 330)
    this.paint = (model.face ?? createFace)(this.head)
    this.hair = (model.hair ?? createHair)(this.head)
    this.hair.position.y = 450
    this.hair.children.forEach(mesh => { mesh.position.y -= 450 })
    this.time = 0
    this.office = createOffice(this.rig)
    this.blinkIn = 2.6
    this.weights = {}
    this.update(0)
  }

  update(dt, { state = 'idle', mouth = 0, emotion, lookX = 0, lookY = 0,
    wave = 0, tap = 0, cheer = 0, lift = 0, sleep = 0, sit = 0 } = {}) {
    this.time += dt
    const t = this.time
    const { torso } = this.rig
    const weight = (key, target) => this.weights[key] = damp(this.weights[key] || 0, Number(target), 7, dt)
    const think = weight('think', state === 'thinking')
    const speak = weight('speak', state === 'speaking')
    const listen = weight('listen', state === 'listening')
    const startle = weight('startle', state === 'interrupted')
    const hello = Math.max(wave, tap * (1 - think))
    const celebrate = cheer * (1 - think)
    const breath = sin(t * 1.8)
    const sway = sin(t * 0.96) * (1 - sit)
    const valence = emotion?.valence ?? 0.2
    const worry = weight('worry', Math.max(0, -valence))
    const smile = weight('smile', Math.min(1, Math.max(0, valence - 0.12) + hello)) * (1 - sleep)

    this.blinkIn -= dt
    if (this.blinkIn < -0.19) this.blinkIn = 2.3 + Math.random() * 3.2
    const blink = Math.max(sleep, celebrate, 1 - Math.abs(this.blinkIn + 0.085) / 0.09)
    const stroke = swipeProgress(t)
    const gazeX = (lookX * (1 - think) + think * (0.025 - 0.32 * stroke)) * (1 - sleep)
    const gazeY = (lookY * (1 - think) - think * (1.18 - 0.14 * sin(t * 4.2))) * (1 - sleep)
    const open = Math.max(mouth, 0.3 * tap, 0.7 * celebrate, 0.44 * lift)
    this.paint({ lookX: gazeX, lookY: gazeY, blink, mouth: open, smile, worry })

    this.poseLegs(sit, lift, celebrate)
    torso.rotation.set(
      -0.12 * sit + 0.065 * listen - 0.045 * startle + 0.009 * breath + 0.12 * sleep + 0.04 * think,
      0.024 * sway + 0.09 * gazeX + 0.06 * hello + 0.085 * think,
      0.023 * sway + 0.04 * hello - 0.055 * celebrate + 0.04 * lift,
    )
    torso.position.y = 720 + 3 * breath
    this.poseArms({ wave: hello, lift, sit, think, speak, celebrate })
    this.office(t, think, listen * (1 - Math.max(hello, lift, sit)), stroke)
    const head = this.head.rotation
    // Let the neck take the wider turn while pupils and tablet focus stay in range.
    const follow = (1 - think) * (1 - sleep)
    head.x = damp(head.x, 0.019 * breath - 0.21 * gazeY - pointerPitch(lookY, follow, 0.055) + 0.16 * think + 0.08 * listen +
      0.04 * sin(t * 4.1) * speak + 0.28 * sleep - 0.14 * startle, 7, dt)
    head.y = damp(head.y, 0.29 * gazeX + 0.09 * follow * lookX + 0.042 * sway, 7, dt)
    head.z = damp(head.z, -0.08 * hello + 0.12 * listen - 0.035 * think +
      0.18 * sleep + 0.17 * lift - 0.028 * sway, 7, dt)

    // The longer ends lag behind head turns, with their pivot at the crown.
    const hair = this.hair.rotation
    hair.y = damp(hair.y, -head.y * 0.22, 4, dt)
    hair.z = damp(hair.z, -head.z * 0.26 + 0.009 * sin(t * 1.8), 4, dt)
  }

  poseArms({ wave, lift, sit, speak, celebrate }) {
    const t = this.time
    for (const [i, { upper, lower, hand }] of this.rig.arms.entries()) {
      const side = i === 0 ? -1 : 1
      const hello = i === 0 ? wave : celebrate
      const beat = i === 0 ? 0 : speak * (0.7 + 0.29 * sin(t * 4))
      const spread = 0.39 + 0.021 * sin(t * 1.9 + i) + 0.45 * lift - 0.09 * sit
      upper.rotation.set(-0.06 - 0.13 * hello - 0.22 * beat + 0.31 * sit,
        0.39 * hello, side * (spread + 0.84 * hello + 0.15 * beat), 'YXZ')
      lower.rotation.set(-0.1 - 0.3 * hello - 1.03 * beat + 0.2 * sit,
        0, side * (0.1 + hello * (1.32 + 0.16 * sin(t * 9))), 'ZXY')
      hand.rotation.set(0.23 * beat + 0.31 * hello + 0.99 * sit, side * (0.15 + 2.52 * hello + 1.4 * beat),
        side * (0.14 + hello * (0.21 + 0.32 * sin(t * 9 - 0.45))))
    }
  }

  poseLegs(sit, lift, celebrate) {
    const { root, legs } = this.rig
    const thigh = -2.2 * sit, shin = thigh + 1.2 * sit, boot = shin + 0.13 * sit
    // Sum vertical projections along hip → knee → ankle → heel. The heel
    // remains on the floor throughout the transition to a seated pose.
    root.position.y = -630 + 267 * cos(thigh) + 12 * sin(thigh) + 273 * cos(shin) -
      12 * sin(shin) + 90 * cos(boot) - 84 * sin(boot) + 44 * lift + 10 * celebrate
    root.position.z = -190 * sit
    this.rig.poseSkirt?.(sit)
    for (const [i, { upper, lower, foot }] of legs.entries()) {
      const swing = lift * (i ? 0.55 : 0.2) + (i ? 1.14 * celebrate : 0)
      upper.rotation.x = thigh - swing * 0.4
      lower.rotation.x = shin - thigh + swing
      foot.rotation.x = boot - shin + lift * 0.15 + (i ? 0.33 : 0.06) * celebrate
      foot.rotation.y = lerp(i ? 0.06 : -0.06, 0, sit)
    }
  }
}
