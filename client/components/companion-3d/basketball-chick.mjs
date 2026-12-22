import * as T from './vendor/three.module.min.mjs'
import { group, kit, shapes } from './chick-shapes.mjs'
import { createRig } from './chick-rig.mjs'
import { chickHead } from './chick-head.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'

const { PI, cos, sin, abs, max } = Math
const { damp, clamp, lerp, smoothstep } = T.MathUtils
const { navy, blue, cream, orange, down } = kit
const ballRadius = 129

function uniform(parent, { form, line, print }) {
  // Rounded shoulders continue up behind the cheeks, even at full tilt.
  form(parent, down, [
    [540,1,1,0,0.56], [483,140,119,0,0.54], [451,151,136,0,0.66],
    [415,146,141,5,0.89], [387,109,135,12,1], [370,1,1,0,1]
  ], { steps: 16, segments: 28, power: 0.84 })
  form(parent, cream, [
    [488,1,1], [452,119,97], [402,166,125], [340,182,153],
    [264,190,160], [186,188,159], [158,181,148], [149,165,130], [147,1,1]
  ], { power: 0.8, segments: 28, steps: 20 })
  form(parent, navy, [[178,177,144], [168,188,159], [147,185,152], [136,168,141], [136,1,1]],
    { power: 0.8, steps: 7, segments: 24 })
  form(parent, orange, [[186,181,148], [183,190,161], [171,190,161], [167,183,154]],
    { power: 0.8, steps: 5, segments: 24 })

  // Slightly slanted 07. Bridge the two contours of the 0 at mid-height.
  const zero = [[0,56], [0,96], [16,112], [56,112], [72,96], [72,16],
    [56,0], [16,0], [0,16], [0,56], [23,56], [23,27], [28,22], [44,22],
    [49,27], [49,85], [44,90], [28,90], [23,85], [23,56]]
  const seven = [[0,112], [70,112], [70,90], [32,0], [4,0], [44,89], [22,89], [22,78], [0,78]]
  for (const [offset, digit] of [[-79, zero], [9, seven]]) {
    print(parent, navy, digit, (u, v) => {
      const x = u + offset + (v-56)*0.08
      return [x, v + 216, 165 - 0.00125*x*x - 0.0008*(v-42)**2]
    })
  }

  for (const side of [-1, 1]) {
    line(parent, orange, 17, [[side*150,174,82], [side*152,218,114], [side*139,292,121],
      [side*129,354,119], [side*151,419,84], [side*155,449,4], [side*146,421,-86],
      [side*129,346,-121], [side*154,232,-112], [side*150,174,-82]])
    line(parent, navy, 8, [[side*174,168,84], [side*168,225,101], [side*154,291,109],
      [side*144,354,106], [side*159,418,73], [side*165,438,6]])
  }
  // Closed binding avoids a gap at the point of the V.
  const neck = [[0,368,154], [95,406,125], [139,448,68], [151,453,0], [137,444,-78],
    [0,421,-144], [-137,444,-78], [-151,453,0], [-139,448,68], [-95,406,125]]
  line(parent, blue, 17, neck, true)
  line(parent, orange, 9, neck.map(([x,y,z]) => [x,y+15,z*1.02]), true)
}

function basketball(parent, { line, form }) {
  const ball = group(parent)
  form(ball, 0xf16a28, Array.from({ length: 17 }, (_, i) => {
    const a = i * PI / 16, r = ballRadius * sin(a)
    return [ballRadius * cos(a), r, r]
  }), { segments: 30, steps: 18 })
  const seam = 0x231923
  for (let i = 0; i < 4; i++) {
    // Two great circles and a pair of mirrored bowed channels.
    const radius = ballRadius + 1
    const points = Array.from({ length: 24 }, (_, j) => {
      const a = j * PI / 12, u = cos(a), v = sin(a)
      if (i === 0) return [0, u * radius, v * radius]
      if (i === 1) return [u * radius, 0, v * radius]
      const x = (i === 2 ? 1 : -1) * (0.49 + 0.21 * u * u)
      const r = radius * Math.sqrt(1 - x * x)
      return [x * radius, u * r, v * r]
    })
    line(ball, seam, 5.3, points, true)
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
    this.body = group(this.object3D, -78)
    uniform(this.body, sculpt)
    this.rig = createRig(this.object3D, sculpt)
    const { head, crest, express } = chickHead(this.body, sculpt)
    this.head = head
    this.crest = crest
    this.express = express
    this.ball = basketball(this.object3D, sculpt)
    this.time = this.roll = this.listen = this.work = 0
    this.blinkIn = 2.4
    this.lane = 1
    this.bouncing = false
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
    if (!this.bouncing) {
      this.lane += clamp(target - this.lane, -dt*4, dt*4)
    }
    const lane = 2*smoothstep(this.lane, -1, 1) - 1
    const play = working || (tap > 0.19 && !this.shot && !this.celebrating && visible > 0.84)
    if (play && !this.bouncing && this.lane === target) {
      this.bouncing = true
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
    const height = 155 + 36 * sin(this.roll * 0.39)
    const courtX = lane * 260
    const courtZ = 157 + 183*(1 - lane*lane)
    ball.set(courtX + lane * 25*bounce, floor + height*bounce, courtZ)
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
        lerp(lerp(shot.start.y, 484 + 321 * arc, gather), ball.y, settle),
        lerp(lerp(shot.start.z, 212 + 95 * arc, gather), ball.z, settle))
      this.roll += dt * 5 * arc
      // A drag may interrupt a repeat tap. Let the ball fall independently
      // while the arms go back to the carried pose and skip the victory sign.
      if (lift > 0.1 || sleep > 0.1) shot.interrupted = true
      if (shot.interrupted) {
        const release = shot.release = Math.min(1, (shot.release || 0) + dt / 0.4)
        const fall = smoothstep(release, 0, 1)
        ball.x = lerp(ball.x, courtX, fall)
        ball.y = lerp(ball.y, floor, release * release)
        ball.z = lerp(ball.z, courtZ, fall)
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
    const baseX = -78 * lane
    // Reserve the crouch for actual play.
    const bend = this.work * (1 - bounce * 0.76) + crouch
    const dribble = active * max(this.work, smoothstep(bounce, 0, 0.52)) * visible
    const contact = ball.y + 168
    const free = 344 + 76*bounce + 12*sin(2*PI*u)
    const catchHeight = lerp(free, contact, smoothstep(bounce, 0.28, 0.66))
    return { jump, toss, grip, victory, shootSide, bend, baseX, defend: stance, dribble, catchHeight,
      lane, bounce, lift, sit, sleep, time: t, dt, hello: this.shot ? 0 : tap * (1 - cheer) }
  }

  update(dt, { state = 'idle', lookX = 0, lookY = 0, mouth = 0, tap = 0,
    cheer = 0, wave = 0, lift = 0, sleep = 0, sit = 0 } = {}) {
    this.time += dt
    const t = this.time, breath = sin(t * 2.1)
    const motion = this.playBall(dt, { state, tap, cheer, wave, lift, sit, sleep })
    const { bend, baseX, defend, jump, toss, victory, hello, bounce } = motion
    const cheerUp = max(cheer, victory)
    const x = clamp((lookX * (1 - this.work) - 0.55 * this.work +
      motion.shootSide * toss * 0.57) * (1 - sleep), -1, 1)
    const y = clamp((lookY * (1 - this.work) - 0.69 * this.work + toss) * (1 - sleep), -1, 1)
    this.blinkIn -= dt
    if (this.blinkIn < -0.19) this.blinkIn = 2.1 + Math.random() * 2.8
    const blink = max(smoothstep(sleep, 0.12, 0.62), cheerUp, 1 - abs(this.blinkIn + 0.085) / 0.09)
    this.express(x, y, blink, max(mouth, tap * 0.5, cheerUp, wave * 0.6, lift * 0.48), max(hello, cheerUp))

    // Bend first, settle on the left hip and lean onto the ball as a pillow.
    // Keep the hips planted as the shoulders tip farther during a nap.
    const landing = sin(PI*sit)
    const lean = sit * (0.11 + 0.013*breath + sleep*0.22)
    this.body.position.set(baseX + 12 * this.work * bounce - 166*lean,
      6 - 109*sit + 42*lift + 48*jump - 22*bend + 38*sleep, -18*sit)
    this.body.rotation.set(0.071*bend + 0.12*landing + 0.06*sit, 0.03*sin(t*0.94)*this.work + 0.025*x - 0.16*sit,
      -lean + this.work * (0.063 + 0.037*bounce) + 0.083*jump*motion.shootSide)
    this.body.updateMatrix()
    const follow = (1 - this.work) * (1 - sleep) * (1 - toss)
    this.head.rotation.set(
      damp(this.head.rotation.x, -0.18*y - pointerPitch(lookY, follow, 0.06) + 0.012*breath + 0.16*sleep + 0.06*landing, 8, dt),
      damp(this.head.rotation.y, 0.285*x + 0.105*lookX*follow + this.work*(0.145 + 0.025*sin(t)) + 0.1*sleep, 8, dt),
      damp(this.head.rotation.z, 0.026*sin(t*1.4)*this.work + 0.1*hello + 0.13*lift + 0.17*sit - 0.31*sleep, 8, dt))
    this.head.position.y = 673 + 4*breath - 24*sleep + 6*defend - 16*landing - 11*sit
    this.crest.rotation.z = damp(this.crest.rotation.z, -0.32*this.head.rotation.z + 0.09*bounce, 9, dt)
    this.crest.rotation.x = damp(this.crest.rotation.x, 0.14*bend - 0.2*jump + 0.13*lift, 9, dt)
    this.crest.rotation.y = damp(this.crest.rotation.y, -0.18*this.head.rotation.y, 5, dt)
    for (const leg of this.rig.legs) leg.pose(this.body, motion)
    for (const arm of this.rig.arms) arm.pose(this.body, this.ball.position, motion)
  }
}
