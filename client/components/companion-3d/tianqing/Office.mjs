import { MeshStandardMaterial, Vector3, MathUtils } from '../vendor/three.module.min.mjs'
import { batch, box, createPointGesture, joint, loft } from './Body.mjs'

// Fit the elbow between a fixed shoulder and a wrist target in torso space.
// The pole keeps the elbow on the outside as the fingers reach across the display.
function armSolver({ upper, lower, hand }, side) {
  const down = new Vector3(0, -1, 0)
  const axis = new Vector3(), pole = new Vector3(), elbow = new Vector3()
  const q = upper.quaternion.clone(), parentInverse = q.clone()
  const sleeveTurn = q.clone().setFromAxisAngle(down, -Math.PI / 2)
  const a = lower.position.length(), b = hand.position.length()
  return (wrist, rotation, blend, raised = false) => {
    axis.subVectors(wrist, upper.position)
    const d = MathUtils.clamp(axis.length(), b - a + 1, a + b - 1)
    axis.normalize()
    const along = (d * d + a * a - b * b) / (2 * d)
    // Keep the raised elbow low and slightly forward, clear of the hood.
    if (raised) pole.set(0, -1, 0)
    else pole.set(side * 2.5, side > 0 ? -0.70 : -2, -0.25)
    pole.addScaledVector(axis, -axis.dot(pole)).normalize()
    elbow.copy(axis).multiplyScalar(along).addScaledVector(pole, Math.sqrt(a * a - along * along))
    q.setFromUnitVectors(down, elbow.normalize())
    upper.quaternion.slerp(q, blend)
    parentInverse.copy(q).invert()
    axis.multiplyScalar(d).addScaledVector(elbow, -a).normalize()
    q.setFromUnitVectors(down, axis)
    // Turn the sleeve with the palm so the wrist needn't twist through
    // a half-turn when blending between the raised hand and the tablet.
    if (raised) q.multiply(sleeveTurn)
    lower.quaternion.slerp(parentInverse.multiply(q), blend)
    parentInverse.copy(q).invert()
    hand.quaternion.slerp(parentInverse.multiply(rotation), blend)
  }
}

// The local +Z side carries the live display. The user sees the back of the
// case with its inlaid badge, camera and a thin brushed-metal edge.
function tablet(torso) {
  const screen = joint(torso, -30, 18, 266)
  screen.name = 'work-tablet'
  const cyan = 0x6ef4ff, ice = 0xd8fcff
  const material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.38 })
  box(screen, 0xb5d5f3, [310, 196, 24], 12, [0, 0, 0])
  box(screen, 0x4a638a, [306, 192, 17], 8, [0, 0, -6])
  box(screen, 0x1d3456, [304, 190, 10], 5, [0, 0, 10])
  box(screen, 0x24719b, [282, 168, 6], 3, [0, 0, 14])
  function disc(x, y, radius, color, z) {
    const mesh = loft(screen, color, [[0, radius, radius], [2, radius, radius], [2, 0, 0]], { steps: 26 })
    mesh.rotation.x = -Math.PI / 2
    mesh.position.set(x, y, z)
  }
  disc(-125, 69, 17, 0xaccbea, -14)
  disc(-125, 69, 12, 0x162742, -16)
  disc(-128, 73, 4, 0xa2eeff, -18)
  disc(0, 0, 23, 0x354c71, -14)
  disc(0, 0, 20, ice, -16)
  box(screen, 0x3587b9, [8, 12, 3], 1, [6, 0, -18]).rotation.z = 0.7
  box(screen, 0x3587b9, [8, 22, 3], 1, [-4, 2, -18]).rotation.z = -0.8
  for (let i = 0; i < 2; i++) {
    box(screen, 0x9cb8d8, [24, 6, 8], 3, [80 + i * 32, 98, 0])
  }
  function bar(parent, color, x, y, width, height, z = 19) {
    box(parent, color, [width, height, 3], 1, [x, y, z], 0, 0)
  }
  bar(screen, ice, 82, 64, 73, 10)
  bar(screen, 0x70aff4, 23, 64, 31, 10)
  bar(screen, 0x3a6e9f, 54, -66, 156, 4)
  for (let i = 0; i < 4; i++) {
    bar(screen, ice, -46, 57 - i * 32, 8, 8)
    bar(screen, i === 1 ? cyan : 0x75aadd, -92, 57 - i * 32, i === 2 ? 40 : 62, 7)
  }
  const chart = joint(screen, 119, -61)
  for (const [i, h] of [29, 65, 49, 87, 72].entries()) {
    bar(chart, i % 2 ? cyan : 0x4dadf8, -32 * i, h / 2, 20, h)
  }
  const cursor = joint(screen, -92, 25)
  cursor.name = 'work-selection'
  bar(cursor, cyan, 0, 0, 74, 14, 22)
  batch(screen, material)
  return { screen, chart, cursor }
}

// The hand, selection and gaze follow one continuous read-and-scroll cycle.
export function swipeProgress(time) {
  const phase = (time / 1.5) % 1
  return MathUtils.smoothstep(phase, 0.10, 0.55) - MathUtils.smoothstep(phase, 0.69, 0.98)
}

export function createOffice(rig) {
  const support = armSolver(rig.arms[0], -1)
  const operate = armSolver(rig.arms[1], 1)
  const gesture = createPointGesture(rig.arms[1].hand)
  const wrist = new Vector3()
  const orientation = rig.torso.quaternion.clone(), angles = rig.torso.rotation.clone()
  const grip = orientation.clone().setFromEuler(angles.set(Math.PI, 0, -1.08))
  const point = orientation.clone().setFromEuler(angles.set(0.965, 0.97, 1.60, 'YXZ'))
  // Center of the index fingertip in sculptHand, expressed in tablet space.
  const finger = new Vector3(-25, -85, -10).applyQuaternion(point)
  let panel

  return (time, work, listen, stroke) => {
    const beat = Math.sin(time * 4.2)
    gesture(work)
    if (listen > 0.001) {
      // The model's left palm faces local -Z. Aiming the fingers alone loses
      // wrist roll near vertical. Turn the palm forward with the thumb inboard.
      wrist.set(311, 333 + 5 * beat, 147)
      orientation.setFromEuler(angles.set(-2.91, -0.15, -0.21 + 0.07 * beat, 'ZXY'))
      operate(wrist, orientation, listen, true)
    }
    if (work < 0.02) {
      if (panel) panel.screen.visible = false
      return
    }
    panel ??= tablet(rig.torso)
    const { screen, chart, cursor } = panel
    screen.visible = true
    screen.scale.setScalar(MathUtils.smoothstep(work, 0.18, 0.94))
    screen.rotation.set(-1.045 + 0.02 * beat, Math.PI - 0.31, 0.10 + 0.03 * Math.sin(time * 1.9), 'YXZ')
    chart.scale.y = 0.92 + 0.15 * Math.sin(time * 3.6)
    // Touch, drag across the glass, pause to read, then return in a low arc.
    const phase = (time / 1.5) % 1
    const lift = 27 * Math.sin(Math.PI * MathUtils.smoothstep(phase, 0.66, 1)) ** 2
    cursor.position.x = -85 + 71 * stroke
    cursor.position.y = 59 - 4 * stroke - 1.38 * lift

    // Anchor one palm under the left edge and lift the other between taps.
    // Compute both targets in the moving tablet frame, then solve in torso space.
    wrist.set(215, -54, -36).applyQuaternion(screen.quaternion).add(screen.position)
    support(wrist, orientation.multiplyQuaternions(screen.quaternion, grip), work)
    wrist.set(cursor.position.x, cursor.position.y, 30.5 + lift).sub(finger)
    wrist.applyQuaternion(screen.quaternion).add(screen.position)
    operate(wrist, orientation.multiplyQuaternions(screen.quaternion, point), work)
  }
}
