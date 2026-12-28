import { Vector3, MathUtils } from './vendor/three.module.min.mjs'
import { ballRadius, group, kit } from './chick-shapes.mjs'

const { cos, sin, hypot, sqrt, min, max, PI } = Math
const { lerp, smoothstep, clamp } = MathUtils
const { down, cream, orange, navy, blue } = kit
const freeRadius = ballRadius + 67, dribbleRadius = ballRadius + 45
const scoopRadius = ballRadius + 49, elbowRadius = ballRadius + 68

// The longer coverts and the scalloped tips share a single surface. Orient
// the broad side towards the camera even when the wing points up to wave.
function arm(parent, side, { form, loft }) {
  const upper = group(parent), lower = group(parent)
  // The feather fan spans the wrist. Keep its contact target in court space.
  const palm = group(parent)
  form(upper, down, [[47,1,1], [34,40,37], [8,61,54], [-29,64,56], [-68,62,56],
    [-98,58,49], [-131,42,38], [-150,1,1]], { steps: 15, segments: 20 })
  loft(lower, down, 23, 24, t => {
    const r = sin(PI*t), along = cos(PI*t)
    const end = max(0, -along)
    return a => {
      const u = sin(a)
      const notch = (1 - cos(3*PI*u*r)) * end * end
      return [57*r*u*(1 + .15*end), -45 + 101*along + 8*notch,
        48*r*cos(a)*(1 - .1*notch), 1 - .095*notch - .1*end]
    }
  })
  // A matching sweatband marks the hinge between the forearm and the feather fan.
  form(lower, blue, [[1,49,40], [-1,58,50], [-6,60,52],
    [-28,63,53], [-32,60,50], [-33,54,44]], { steps: 7, segments: 16 })
  const shoulder = upper.position, elbow = lower.position, wrist = palm.position
  const delta = new Vector3(), previous = new Vector3()
  let posed = false, reach = 0

  const across = new Vector3(), front = new Vector3(), frame = upper.matrix.clone()
  function segment(bone, endpoint, length) {
    delta.subVectors(bone.position, endpoint)
    const distance = delta.length()
    if (!distance) return
    bone.scale.y = distance / length
    delta.divideScalar(distance)
    across.set(delta.y, -delta.x, 0)
    if (across.lengthSq() < 1e-8) across.set(1, 0, 0)
    else across.normalize()
    front.crossVectors(across, delta)
    bone.quaternion.setFromRotationMatrix(frame.makeBasis(across, delta, front))
  }

  function pose(body, ball, motion) {
    const { sit, sleep, defend, dribble, lift, hello, victory, toss, grip, catchHeight, time } = motion
    const wave = side < 0 && motion.lane > 0 ? hello : 0
    const sign = side > 0 ? victory : 0
    const catching = side * motion.lane > 0 ? dribble : 0
    // A second tap can interrupt a full reach. Fold the shoulder and elbow
    // over the duration of the scoop rather than snapping to the throw.
    reach += clamp(catching - reach, -motion.dt * 6, motion.dt * 6)
    const balance = side * motion.lane < 0 ? dribble : 0
    const cradle = side === motion.shootSide ? grip * (1 - toss) : 0
    const shoot = side === motion.shootSide ? toss : 0
    const spread = side !== motion.shootSide ? toss : 0
    const greet = max(wave, sign)
    const rest = side > 0 ? sit * (1 - max(dribble, defend, grip)) : 0
    const raisedForShot = max(cradle, shoot)
    // Anchor the shoulder in the jersey, even when the wing reaches forward.
    shoulder.set(side * (151 + 14*reach) - 18*rest*sleep,
      250 + 23*reach + 28*shoot + rest * (12 - 32*sleep),
      64 - 18*reach + 38*raisedForShot + 46*rest).applyMatrix4(body.matrix)
    wrist.set(side * (208 + 4 * sin(time*2.1)), 143, 119)
    // As the knees bend, the free hand drapes over the raised knee.
    if (side < 0) {
      wrist.x = lerp(wrist.x, -116 + 17*sleep, sit)
      wrist.y = lerp(wrist.y, 215 - 16*sleep + 4*sin(time*2.1), sit)
      wrist.z = lerp(wrist.z, 201, sit)
    }
    wrist.x = lerp(wrist.x, side * 258, lift)
    wrist.y = lerp(wrist.y, 176, lift)
    wrist.x = lerp(wrist.x, side * (230 + 20*motion.bounce), balance)
    wrist.y = lerp(wrist.y, 158 + 32*motion.bounce, balance)
    wrist.z = lerp(wrist.z, 144 - 16*motion.bounce, balance)
    wrist.x = lerp(wrist.x, side * 150, defend)
    wrist.y = lerp(wrist.y, 156 + 4 * sin(time*2.1), defend)
    wrist.z = lerp(wrist.z, 172, defend)
    wrist.applyMatrix4(body.matrix)

    // The wing drapes over the near side of the ball as the chick settles.
    if (side > 0) {
      const stroke = 14*sin(time*1.86)*(1-sleep)
      wrist.x = lerp(wrist.x, ball.x - 100 + 17*sleep + stroke, rest)
      wrist.y = lerp(wrist.y, ball.y + 63 - 22*sleep, rest)
      wrist.z = lerp(wrist.z, ball.z + 94 + 18*sleep + 0.57*stroke, rest)
    }

    // In a dribble, release the ball on its way down, then match the height
    // and velocity of the returning ball before it reaches the top of its arc.
    if (catching > 0) {
      wrist.x = lerp(wrist.x, ball.x + side * (14 * motion.bounce - 2), catching)
      wrist.y = lerp(wrist.y, catchHeight, catching)
      wrist.z = lerp(wrist.z, ball.z - 18, catching)
    }
    if (cradle > 0) {
      // Scoop from the inside of the ball to the underside before release.
      const under = smoothstep(ball.y, 163, 390)
      const height = lerp(22, -ballRadius - 30, under)
      const radius = lerp(ballRadius + 61, scoopRadius, under)
      wrist.x = lerp(wrist.x, ball.x - side * sqrt(radius**2 - height**2), cradle)
      wrist.y = lerp(wrist.y, min(340, ball.y + height), cradle)
      wrist.z = lerp(wrist.z, ball.z - 18, cradle)
    }
    if (shoot > 0) {
      wrist.x = lerp(wrist.x, shoulder.x + side * 124, shoot)
      wrist.y = lerp(wrist.y, shoulder.y + 82, shoot)
      wrist.z = lerp(wrist.z, 260, shoot)
    }
    if (spread > 0) {
      wrist.x = lerp(wrist.x, shoulder.x + side * 116, spread)
      wrist.y = lerp(wrist.y, shoulder.y + 24, spread)
      wrist.z = lerp(wrist.z, 125, spread)
    }
    if (greet > 0) {
      const sway = wave * sin(14*time)
      wrist.x = lerp(wrist.x, shoulder.x + side * (108 + 20*sway), greet)
      wrist.y = lerp(wrist.y, shoulder.y + 62 + 12*sign, greet)
      wrist.z = lerp(wrist.z, 201, greet)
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
    const clearance = lerp(lerp(freeRadius, dribbleRadius, catching), scoopRadius, cradle)
    if (gap < clearance) {
      if (gap < 1) delta.set(-side, 0, 0)
      wrist.copy(ball).addScaledVector(delta.normalize(), clearance)
    }

    previous.copy(wrist)

    // A continuous outward arc avoids the elbow flipping when the wing is
    // folded tightly or reaches the apex of a bounce.
    const raised = max(greet, shoot, spread, lift)
    elbow.lerpVectors(shoulder, wrist, .47)
    elbow.x += side * (19 - 12*raised - 31*rest - (24 + 8*motion.bounce)*reach - 16*cradle)
    elbow.y += 1 - 21*raised - 14*rest - 40*cradle + 12*balance
    elbow.y = lerp(elbow.y, wrist.y + 17 - 15*motion.bounce, reach)
    elbow.z += 55*reach + 24*rest + 38*cradle - 12
    delta.subVectors(elbow, ball)
    if (delta.lengthSq() < elbowRadius**2) elbow.copy(ball).addScaledVector(delta.normalize(), elbowRadius)
    segment(upper, elbow, 111)
    segment(lower, wrist, 106)
    upper.scale.y *= 1 - .12*reach
    // Roll the feather fan flat over the ball, then follow through at the wrist.
    if (reach > 0) {
      lower.rotateZ(-side * reach * (.07 + .19*motion.press))
      lower.rotateY(side * 1.28*reach)
    }
    lower.scale.z = 1 - .13*reach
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
    const stance = 8 * defend + 29 * dribble
    const stride = side * sin(time * 3) * lift
    const footPitch = (side < 0 ? -0.47 : -0.22) * sit - 0.32 * jump + 0.31 * lift
    const contact = 8 + hypot(48*cos(footPitch), 84*sin(footPitch))
    const hip = thigh.position
    const tuck = side < 0 ? 76 : 65 + 40*(1-sit)
    hip.set(side * 76, 112 + tuck*sit, 0).applyMatrix4(body.matrix)
    foot.position.set(motion.baseX + side * (86 + stance + (side < 0 ? 41 : 5)*sit + 14*jump + 20*lift),
      contact + 42*lift + jump * (side < 0 ? 63 : 46) + stride*8, 24 + sit*(side < 0 ? 202 : 192) + bend*24 - lift*42)
    foot.rotation.set(footPitch, side * (0.1 + 0.08*dribble + 0.59*sit), side*0.14*lift)
    calf.position.lerpVectors(hip, foot.position, 0.66)
    calf.position.z += 8 + 31*bend + 11*dribble
    thigh.rotation.set(-1.22*sit - 0.39*bend + 0.18*jump, side*0.19*sit, side * (0.16*defend + 0.21*dribble + 0.24*sit))
    thigh.scale.y = .75 - 0.13 * bend + 0.54 * sit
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
