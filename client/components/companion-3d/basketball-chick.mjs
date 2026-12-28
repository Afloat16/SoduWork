import * as T from './vendor/three.module.min.mjs'
import { ballRadius, group, kit, shapes } from './chick-shapes.mjs'
import { createRig } from './chick-rig.mjs'
import { chickHead } from './chick-head.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'

const { PI, cos, sin, abs, max } = Math
const { damp, clamp, lerp, smoothstep } = T.MathUtils
const { navy, blue, cream, orange, down } = kit

function uniform(parent, { form, line, print }) {
  // A round crop and a short, pear-shaped bib keep the cheeks nestled
  // between the wings, including at the extremes of the head turn.
  form(parent, down, [
    [475,1,1,0,0.55], [420,121,120,0,0.61], [368,152,148,0,0.72],
    [323,162,163,3,0.88], [284,125,152,8,1], [255,1,1,0,1]
  ], { steps: 16, segments: 28 })
  form(parent, cream, [
    [405,1,1], [380,109,98], [338,156,142], [280,185,166],
    [213,201,180], [162,196,173], [126,180,157], [105,148,126], [94,1,1]
  ], { segments: 32, steps: 20 })
  form(parent, navy, [[122,165,142], [112,169,148], [91,145,125], [80,96,84], [78,1,1]],
    { steps: 7, segments: 24 })
  form(parent, orange, [[137,179,155], [130,186,161], [117,178,155], [109,165,142]],
    { steps: 5, segments: 28 })

  // Slightly slanted 07. Bridge the two contours of the 0 at mid-height.
  const zero = [[0,56], [0,96], [16,112], [56,112], [72,96], [72,16],
    [56,0], [16,0], [0,16], [0,56], [23,56], [23,27], [28,22], [44,22],
    [49,27], [49,85], [44,90], [28,90], [23,85], [23,56]]
  const seven = [[0,112], [70,112], [70,90], [32,0], [4,0], [44,89], [22,89], [22,78], [0,78]]
  for (const [offset, digit] of [[-79, zero], [9, seven]]) {
    print(parent, navy, digit, (u, v) => {
      const x = .87*(u + offset + (v-56)*0.08)
      return [x, .83*v + 157, 186 - .00225*x*x - .0019*(v-65)**2]
    })
  }

  for (const side of [-1, 1]) {
    line(parent, orange, 13, [[side*143,123,95], [side*154,172,108], [side*150,220,121],
      [side*135,282,113], [side*140,340,70], [side*155,355,4], [side*140,340,-70],
      [side*135,282,-113], [side*154,172,-108], [side*143,123,-95]])
  }
  // Closed binding avoids a gap at the point of the V.
  const neck = [[0,283,168], [90,310,141], [139,342,78], [151,353,0], [137,344,-78],
    [0,321,-160], [-137,344,-78], [-151,353,0], [-139,342,78], [-90,310,141]]
  line(parent, blue, 14, neck, true)
  line(parent, orange, 8, neck.map(([x,y,z]) => [x,y+14,z*1.02]), true)
}

function basketball(parent, { line, form }) {
  const ball = group(parent)
  form(ball, 0xf16a28, Array.from({ length: 17 }, (_, i) => {
    const a = i * PI / 16, r = ballRadius * sin(a)
    return [ballRadius * cos(a), r, r]
  }), { segments: 40, steps: 24 })
  const seam = 0x412021
  // Sink the channels into the leather to keep the silhouette round.
  const radius = ballRadius - 2
  for (let i = 0; i < 4; i++) {
    // Two great circles and a pair of mirrored bowed channels.
    const points = Array.from({ length: 24 }, (_, j) => {
      const a = j * PI / 12, u = cos(a), v = sin(a)
      if (i === 0) return [0, u * radius, v * radius]
      if (i === 1) return [u * radius, 0, v * radius]
      const x = (i === 2 ? 1 : -1) * (0.49 + 0.21 * u * u)
      const r = radius * Math.sqrt(1 - x * x)
      return [x * radius, u * r, v * r]
    })
    line(ball, seam, 4.7, points, true)
  }
  return ball
}

export class BasketballChick {
  constructor({ compact = false } = {}) {
    const sculpt = shapes(compact)
    this.kind = 'basketball-chick'
    this.object3D = new T.Group()
    this.object3D.scale.setScalar(0.00191)
    this.object3D.position.y = 0.047
    this.body = group(this.object3D, -48)
    uniform(this.body, sculpt)
    this.rig = createRig(this.object3D, sculpt)
    const { head, crest, express } = chickHead(this.body, sculpt, compact)
    this.head = head
    head.scale.set(1.12, 1.03, 1.06)
    this.crest = crest
    this.express = express
    this.ball = basketball(this.object3D, sculpt)
    this.time = this.roll = this.listen = this.work = 0
    this.blinkIn = 2.4
    this.lane = 1
    this.settled = 1
    this.bouncing = false
    this.tapped = false
    this.phase = 0
    this.shot = null
    this.celebrating = false
    this.update(0)
  }

  // Keep each dribble on one side of the body. At a task change the ball
  // crosses in front of the player instead of travelling through the knees.
  playBall(dt, { state, tap, cheer, lift, wave, sit, sleep }) {
    const t = this.time
    const floor = ballRadius + 5
    const visible = (1 - lift) * (1 - sleep)
    const celebrate = max(cheer, wave)
    const ball = this.ball.position
    if (celebrate > 0.08 && !this.celebrating && !this.shot && visible > 0.8) {
      this.shot = { time: 0, side: this.lane < 0 ? -1 : 1, start: ball.clone() }
      this.bouncing = false
      this.phase = 0
    }
    this.celebrating = celebrate > 0.08
    const working = state === 'thinking' && !this.shot
    const defend = state === 'listening' && !this.shot
    this.listen = damp(this.listen, defend ? visible : 0, 9, dt)
    this.work = damp(this.work, working ? 1 : 0, 6, dt)
    const target = this.shot?.side ?? (working ? -1 : 1)
    if (!this.bouncing && (this.lane !== 1 || !sit)) {
      this.lane += clamp(target - this.lane, -dt*4, dt*4)
    }
    const lane = 2*smoothstep(this.lane, -1, 1) - 1
    // Roll the ball across the court before stretching the feet forward.
    this.settled = this.lane === 1 ? Math.min(1, this.settled + dt * 1.3) : 0
    sit = Math.min(sit, smoothstep(this.settled, 0, 1))
    // One tap starts one bounce. The eased tap can outlast the ball flight
    // by a few frames, just as a seated chick starts sitting back down.
    if (tap <= 0.19) this.tapped = false
    const play = working || (tap > 0.19 && !this.tapped && !this.shot && !this.celebrating && visible > 0.84)
    if (play && !this.bouncing && this.lane === target) {
      this.bouncing = true
      this.tapped = tap > 0.19
      this.phase = 0
    }
    if (this.bouncing) {
      this.phase += dt / 0.69
      if (this.phase >= 1) {
        this.bouncing = play && this.lane === target
        this.phase = this.bouncing ? this.phase % 1 : 0
      }
    }
    const u = this.phase
    const bounce = 4*u*(1-u)
    const active = smoothstep(abs(lane), 0.43, 1)
    // Ready changes the stance, never the ball's height. Its contact point
    // stays on the court through breathing, looking around and sitting down.
    const stance = this.listen * active * (1 - bounce)
    const height = 70 + 4 * sin(this.roll * 0.39)
    const courtX = lane * 240
    const courtZ = 210 + 137*(1 - lane*lane)
    // Dribble vertically by the shoe so the chick needn't chase the ball
    // out past its shoulder on every bounce.
    ball.set(courtX, floor + height*bounce, courtZ)
    this.roll += dt * (2.15 * bounce + 3 * (1 - lane*lane))
    let jump = 0, toss = 0, grip = 0, victory = 0, crouch = 0
    const shootSide = this.shot?.side ?? 1
    if (this.shot) {
      const shot = this.shot
      const elapsed = shot.time += dt
      const gather = smoothstep(elapsed, 0, 0.32)
      const settle = smoothstep(elapsed, 0.94, 1.27)
      const flight = clamp((elapsed - 0.32) / 0.62, 0, 1)
      const arc = 4 * flight * (1 - flight)
      const jumpTime = clamp((elapsed - 0.18) / 0.58, 0, 1)
      jump = 4 * jumpTime * (1 - jumpTime)
      crouch = sin(PI * smoothstep(elapsed, 0, 0.23)) + 0.65*sin(PI * smoothstep(elapsed, 0.74, 0.99))
      toss = smoothstep(elapsed, 0.31, 0.49) * (1 - smoothstep(elapsed, 0.73, 0.92))
      grip = smoothstep(elapsed, 0, 0.16) * (1 - settle)
      victory = smoothstep(elapsed, 1.02, 1.28) * (1 - smoothstep(elapsed, 1.76, 2.11))
      ball.set(
        lerp(lerp(shot.start.x, shot.side * (278 + 40 * arc), gather), ball.x, settle),
        lerp(lerp(shot.start.y, 396 + 358 * arc, gather), ball.y, settle),
        lerp(lerp(shot.start.z, 329 + 65 * arc, gather), ball.z, settle))
      this.roll += dt * 5 * arc
      // A drag may interrupt a repeat tap. Let the ball fall independently
      // while the arms go back to the carried pose and skip the victory sign.
      if (lift > 0.1 || sleep > 0.1) shot.interrupted = true
      if (shot.interrupted) {
        const release = shot.release = Math.min(1, (shot.release || 0) + dt / 0.4)
        const fall = smoothstep(release, 0, 1)
        ball.x = lerp(ball.x, courtX, fall)
        ball.y = lerp(ball.y, floor, release * release)
        // Keep the falling ball in front of the cheeks until it clears the chin.
        ball.z = lerp(ball.z, courtZ, fall * fall)
        const hold = 1 - smoothstep(release, 0, 0.5)
        jump *= hold
        toss *= hold
        grip *= hold
        crouch *= hold
        victory *= hold
        if (release === 1) this.shot = null
      }
      if (elapsed >= 2.11) this.shot = null
    }
    this.ball.rotation.set(-0.25 + 0.17*sin(this.roll), -0.3 + this.roll, -0.36 + 0.28*bounce)
    const baseX = -48 * lane
    // Reserve the crouch for actual play.
    const bend = this.work * (1 - bounce * 0.76) + crouch
    const dribble = active * max(this.work, smoothstep(bounce, 0, 0.52)) * visible
    // Cushion the rising ball, then curl the tips on the downstroke.
    // Lift the hinge as the fan bends to keep the feathers on the surface.
    const stroke = sin(2*PI*u)
    const press = .5 - .5*stroke
    const contact = ball.y + ballRadius + 42 + 12*press
    const catchHeight = contact + 13 * (1 - smoothstep(bounce, 0, 0.84))
    return { press, jump, toss, grip, victory, shootSide, bend, baseX, defend: stance, dribble, catchHeight,
      lane, bounce, lift, sit, sleep, time: t, dt, hello: this.shot ? 0 : tap * (1 - cheer) }
  }

  update(dt, { state = 'idle', lookX = 0, lookY = 0, mouth = 0, tap = 0,
    cheer = 0, wave = 0, lift = 0, sleep = 0, sit = 0 } = {}) {
    this.time += dt
    const t = this.time, breath = sin(t * 2.1)
    const motion = this.playBall(dt, { state, tap, cheer, wave, lift, sit, sleep })
    sit = motion.sit
    const { bend, baseX, defend, jump, toss, victory, hello, bounce } = motion
    const cheerUp = max(cheer, victory)
    const ballLookX = 0.45 + 0.16*bounce, ballLookY = -0.68 + 0.23*bounce
    const x = clamp((lookX * (1 - this.work) - ballLookX * this.work +
      motion.shootSide * toss * 0.57) * (1 - sleep), -1, 1)
    const y = clamp((lookY * (1 - this.work) + ballLookY * this.work + toss) * (1 - sleep), -1, 1)
    this.blinkIn -= dt
    if (this.blinkIn < -0.19) this.blinkIn = 2.1 + Math.random() * 2.8
    const blink = max(smoothstep(sleep, 0.12, 0.62), cheerUp, 1 - abs(this.blinkIn + 0.085) / 0.09)
    // A tap moves only the eyes toward the right-hand bounce, leaving the head free to follow the pointer.
    const track = this.bouncing && motion.lane > 0 ? motion.dribble : 0
    this.express(lerp(x, ballLookX, track), lerp(y, ballLookY, track), blink,
      max(mouth, tap * 0.5, cheerUp, wave * 0.6, lift * 0.48), max(hello, cheerUp))

    // Bend first, settle on the left hip and lean onto the ball as a pillow.
    // Keep the hips planted as the shoulders tip farther during a nap.
    const landing = sin(PI*sit)
    const lean = sit * (0.077 + 0.012*breath + sleep*0.108)
    this.body.position.set(baseX - 156*lean,
      6 - 76*sit + 42*lift + 48*jump - 22*bend + 21*sleep, -18*sit)
    this.body.rotation.set(0.047*bend + 0.12*landing + 0.06*sit, 0.03*sin(t*0.94)*this.work + 0.025*x - 0.16*sit,
      -lean + this.work * (0.054 - 0.035*bounce) + 0.083*jump*motion.shootSide)
    this.body.updateMatrix()
    const follow = (1 - this.work) * (1 - sleep) * (1 - toss)
    this.head.rotation.set(
      damp(this.head.rotation.x, -0.18*y - pointerPitch(lookY, follow, 0.06) + 0.012*breath + 0.16*sleep + 0.06*landing, 8, dt),
      damp(this.head.rotation.y, 0.285*x + 0.105*lookX*follow + this.work*(0.06 + 0.012*sin(t)) + 0.1*sleep, 8, dt),
      damp(this.head.rotation.z, 0.012*sin(t*1.4)*this.work + 0.1*hello + 0.13*lift + 0.17*sit - 0.31*sleep, 8, dt))
    this.head.position.set(27*sleep, 572 + 4*breath - 19*sleep + 5*defend - 14*landing - 9*sit, 0)
    this.crest.rotation.z = damp(this.crest.rotation.z, -0.32*this.head.rotation.z + 0.09*bounce, 9, dt)
    this.crest.rotation.x = damp(this.crest.rotation.x, 0.14*bend - 0.2*jump + 0.13*lift, 9, dt)
    this.crest.rotation.y = damp(this.crest.rotation.y, -0.18*this.head.rotation.y, 5, dt)
    for (const leg of this.rig.legs) leg.pose(this.body, motion)
    for (const arm of this.rig.arms) arm.pose(this.body, this.ball.position, motion)
  }
}
