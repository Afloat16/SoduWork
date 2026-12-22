import { Vector3, MathUtils } from './vendor/three.module.min.mjs'
import { group, kit } from './chick-shapes.mjs'

const { cos, sin, hypot, sqrt, min, max } = Math
const { lerp } = MathUtils
const armAxis = new Vector3(0, -1, 0)
const { down, gold, cream, orange, navy, blue } = kit
// Court-space radii include the sleeve thickness and extra room for the
// fingers that open for a shot. A dribble uses the pads of the fingers.
const gripRadius = 180, dribbleRadius = 172, sleeveRadius = 215

// The ball lives on the court, outside the player's torso. Solve the two sleeve
// bones in court coordinates so a torso lean cannot slide the hand off the ball.
function arm(parent, side, { form, oval }) {
  const upper = group(parent), lower = group(parent), palm = group(parent)
  const sleeve = [[46,1,1], [38,38,45], [2,54,63], [-72,51,55], [-104,44,49], [-136,1,1]]
  const forearm = [[41,1,1], [22,42,46], [0,49,53], [-67,43,45], [-88,31,34], [-95,1,1]]
  form(upper, down, sleeve, { steps: 10, segments: 14 })
  form(lower, down, forearm, { steps: 10, segments: 14 })
  form(lower, blue, [[-32,44,48], [-39,52,54], [-77,48,51], [-83,34,37]],
    { steps: 7, segments: 14 })
  form(lower, cream, [[-45,51,53], [-48,54,56], [-57,54,56], [-60,51,53]],
    { steps: 4, segments: 14 })
  oval(palm, gold, 0, -2, 0, 34, 32, 30)
  const fingers = [-1, 0, 1].map(i => oval(palm, gold, i * 19, -22, 8, 13, 20, 16))
  oval(palm, gold, -side * 23, -6, 16, 16, 18, 17)
  const shoulder = upper.position, elbow = lower.position, wrist = palm.position
  const axis = new Vector3(), normal = new Vector3(), delta = new Vector3()

  const previous = new Vector3()
  let posed = false

  function segment(bone, endpoint, length) {
    delta.subVectors(endpoint, bone.position)
    bone.scale.y = delta.length() / length
    bone.quaternion.setFromUnitVectors(armAxis, delta.normalize())
  }

  function pose(body, ball, motion) {
    const { sit, sleep, defend, dribble, lift, hello, victory, toss, grip, catchHeight, time } = motion
    const wave = side < 0 ? hello : 0
    const sign = side > 0 ? victory : 0
    const catching = side * motion.lane > 0 ? dribble : 0
    const ready = side * motion.lane < 0 ? dribble : 0
    const shoot = side === motion.shootSide ? toss : 0
    const spread = side !== motion.shootSide ? toss : 0
    const greet = max(wave, sign)
    const rest = side > 0 ? sit * (1 - max(dribble, defend, grip)) : 0
    shoulder.set(side * 171 - 34*rest*sleep, 370 + rest * 22, 37).applyMatrix4(body.matrix)
    wrist.set(side * (207 + 5 * sin(time*2.1)), 197, 55)
    // As the knees bend, the free hand drapes over the raised knee.
    if (side < 0) {
      wrist.x = lerp(wrist.x, -113 + 17*sleep, sit)
      wrist.y = lerp(wrist.y, 236 - 23*sleep + 4*sin(time*2.1), sit)
      wrist.z = lerp(wrist.z, 191, sit)
    }
    wrist.x = lerp(wrist.x, side * 337, lift)
    wrist.y = lerp(wrist.y, 291, lift)
    wrist.x = lerp(wrist.x, side * 309, ready)
    wrist.y = lerp(wrist.y, 274, ready)
    wrist.x = lerp(wrist.x, side * 144, defend)
    wrist.y = lerp(wrist.y, 245 - side * 16 + 5 * sin(time*2.1), defend)
    wrist.z = lerp(wrist.z, 172, defend)
    wrist.applyMatrix4(body.matrix)

    // The court-side hand stays in contact as the body settles. Follow
    // the basketball's curve, with the fingers over the near edge.
    if (side > 0) {
      const stroke = 14*sin(time*1.86)*(1-sleep)
      wrist.x = lerp(wrist.x, ball.x - 54 + 34*sleep + stroke, rest)
      wrist.y = lerp(wrist.y, ball.y + 126 - 15*sleep, rest)
      wrist.z = lerp(wrist.z, ball.z + 84 + 28*sleep + 0.57*stroke, rest)
    }

    // In a dribble, release the ball on its way down, then match the height
    // and velocity of the returning ball before it reaches the top of its arc.
    if (catching > 0) {
      wrist.x = lerp(wrist.x, ball.x - side * 38, catching)
      wrist.y = lerp(wrist.y, catchHeight, catching)
      wrist.z = lerp(wrist.z, ball.z + 12, catching)
    }
    if (grip > 0 && side === motion.shootSide) {
      const height = max(-95, min(46, 126 - ball.y * 0.58))
      wrist.x = lerp(wrist.x, ball.x - side * sqrt(gripRadius**2 - height**2), grip)
      wrist.y = lerp(wrist.y, min(490, ball.y + height), grip)
      wrist.z = lerp(wrist.z, ball.z - 8, grip)
    }
    if (shoot > 0) {
      wrist.x = lerp(wrist.x, side * 204, shoot)
      wrist.y = lerp(wrist.y, 542, shoot)
      wrist.z = lerp(wrist.z, 157, shoot)
    }
    if (spread > 0) {
      wrist.x = lerp(wrist.x, shoulder.x + side * 180, spread)
      wrist.y = lerp(wrist.y, shoulder.y + 49, spread)
      wrist.z = lerp(wrist.z, 125, spread)
    }
    if (greet > 0) {
      const sway = wave * sin(14*time)
      wrist.x = lerp(wrist.x, shoulder.x + side * (136 + 38*sway), greet)
      wrist.y = lerp(wrist.y, shoulder.y + 89 + 28*sign, greet)
      wrist.z = lerp(wrist.z, 178, greet)
    }

    // Reverse a wave into a throw without snapping the elbow between poses.
    if (posed) {
      const distance = previous.distanceTo(wrist)
      const step = motion.dt * 1920
      if (distance > step) wrist.lerp(previous, 1 - step / distance)
    }
    posed = true

    // During a catch or a crossover the hand can change its target from
    // beside the ball to above it. Keep the palm on the leather along the arc.
    delta.subVectors(wrist, ball)
    const gap = delta.length()
    const clearance = lerp(gripRadius, dribbleRadius, max(catching, rest))
    if (gap < clearance) {
      if (gap < 1) delta.set(-side, 0, 0)
      wrist.copy(ball).addScaledVector(delta.normalize(), clearance)
    }

    previous.copy(wrist)

    // The preferred elbow bend points outwards and down, projected onto the
    // plane normal to the shoulder–wrist axis. Mild squash suits the plush arms.
    axis.subVectors(wrist, shoulder)
    const reach = axis.length()
    axis.normalize()
    normal.set(side * (0.95 - 0.46*catching - 0.75*rest), -1 + 0.48*catching + 1.8*rest, -0.56 - 0.56*catching)
    normal.addScaledVector(axis, -axis.dot(normal)).normalize()
    const height = min(84, sqrt(max(0, 108**2 - (reach * 0.5)**2)))
    elbow.lerpVectors(shoulder, wrist, 0.54).addScaledVector(normal, height)
    // Keep the sleeve clear as the hand follows the top of the ball.
    delta.subVectors(elbow, ball)
    if (delta.lengthSq() < sleeveRadius**2) elbow.copy(ball).addScaledVector(delta.normalize(), sleeveRadius)
    segment(upper, elbow, 104)
    segment(lower, wrist, 93)
    palm.rotation.set((side > 0 ? -0.81 : -0.4) * sit - 0.49 * catching, 0.2 * side,
      side * (0.15 + (side > 0 ? 0.44 : -0.67)*sit + 2.76*greet + 2.35*shoot + 0.24*wave*sin(time*14) + 0.72*defend))
    const open = max(catching, defend, greet, shoot, sit, grip)
    palm.scale.setScalar(0.76 + 0.24 * open)
    fingers[0].rotation.z = -0.24 - sign * 0.2
    fingers[2].rotation.z = 0.24 + sign * 0.2
    fingers[1].scale.y = 19 - sign * 11
    for (const i of [0, 2]) {
      fingers[i].scale.y = 19 + sign * 13
      fingers[i].position.y = -22 - sign * 13
    }
  }
  return { upper, lower, palm, pose }
}

function sneaker(foot, side, { form, line }) {
  // The outsole sits 54 units below the ankle. Round off the heel so a
  // seated foot can roll backwards without sinking through the court.
  const shoe = { power: 0.75, steps: 8, segments: 16 }
  form(foot, navy, [[-32,65,86,4], [-41,70,90,7], [-51,62,81,9], [-54,45,53,9], [-54,1,1,9]], shoe)
  form(foot, cream, [[-9,63,93,12], [-18,73,99,12], [-35,73,96,11],
    [-43,64,86,10], [-44,1,1,10]], shoe)
  form(foot, orange, [[47,1,1,-12], [43,47,58,-12], [21,58,72,-9],
    [4,67,91,9], [-15,70,98,12], [-22,67,91,10]], { ...shoe, steps: 11 })
  form(foot, cream, [[12,1,1,68], [9,41,30,68], [-2,60,47,67],
    [-17,65,51,63], [-23,58,44,61]], { ...shoe, steps: 7 })
  line(foot, blue, 9, [[side*53,29,-29], [side*61,18,11], [side*63,-4,36], [side*48,-13,85]])
  for (let i = 0; i < 2; ++i) {
    const y = 27 - i*14, z = 60 + i*21
    line(foot, cream, 6, [[-32,y,z-9], [0,y+2,z], [32,y,z-9]])
  }
}

function leg(parent, side, shapes) {
  const { oval, form, line } = shapes
  const thigh = group(parent), calf = group(parent), foot = group(parent)
  form(thigh, navy, [
    [46,1,1], [29,80,122], [-28,81,116], [-43,78,109], [-51,67,94], [-54,1,1]
  ], { power: 0.7, steps: 10, segments: 16 })
  line(thigh, orange, 9, [[side*58,13,89], [side*59,-16,87], [side*58,-43,81]])
  oval(calf, cream, 0, -4, 0, 54, 46, 55)
  sneaker(foot, side, shapes)
  function pose(body, motion) {
    const { sit, lift, jump, dribble, defend, bend, time } = motion
    const stance = 16 * defend + 48 * dribble
    const stride = side * sin(time * 3) * lift
    const footPitch = (side < 0 ? -0.47 : -0.22) * sit - 0.32 * jump + 0.31 * lift
    const contact = 8 + hypot(48*cos(footPitch), 84*sin(footPitch))
    const hip = thigh.position
    const tuck = side < 0 ? 92 : 73 + 45*(1-sit)
    hip.set(side * 85, 144 + tuck*sit, 0).applyMatrix4(body.matrix)
    foot.position.set(motion.baseX + side * (86 + stance + (side < 0 ? 41 : 19)*sit + 14*jump + 20*lift),
      contact + 42*lift + jump * (side < 0 ? 63 : 46) + stride*8, 24 + sit*(side < 0 ? 202 : 192) + bend*24 - lift*42)
    foot.rotation.set(footPitch, side * (0.09 + 0.6 * sit), side*0.14*lift)
    calf.position.lerpVectors(hip, foot.position, 0.66)
    calf.position.z += 8 + 31*bend + 11*dribble
    thigh.rotation.set(-1.22*sit - 0.39*bend + 0.18*jump, side*0.19*sit, side * (0.16*defend + 0.41*dribble + 0.24*sit))
    thigh.scale.y = 1 - 0.13 * bend + 0.47 * sit
    thigh.scale.z = 1 - 0.31 * sit
  }
  return { thigh, calf, foot, pose }
}

export function createRig(root, shapes) {
  return {
    arms: [-1, 1].map(side => arm(root, side, shapes)),
    legs: [-1, 1].map(side => leg(root, side, shapes))
  }
}
