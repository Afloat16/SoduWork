// Adapted from tianqing-3d-pet 1.0.0, src/anim/PetMotion.js. See ../SOURCES.txt.
import { MathUtils } from '../vendor/three.module.min.mjs'

const { clamp, damp, smoothstep } = MathUtils

// Give the neck up to 0.05 radians more upward travel without moving the pupils
// farther or changing the downward reach. Each rig fades follow for its own poses.
export function pointerPitch(lookY, follow, range) {
  return (range + (lookY > 0 ? 0.05 : 0)) * follow * lookY
}

// The host alone schedules rest and wake. Only the renderer owns interpolation.
// A completion wave has its own clock so input resets cannot cancel or replay it.
export class PetMotion {
  constructor() {
    this.completion = null
    this.resting = false
    this.seatProgress = 0
    this.resetInteraction()
  }

  resetInteraction() {
    this.sleep = 0
    this.lookX = 0
    this.lookY = 0
    this.mouth = 0
    this.lift = 0
    this.tap = 0
    this.cheer = 0
  }

  setState(state) {
    this.resting = state === 'resting'
    if (state === 'working' || state === 'complete') {
      this.tap = this.cheer = this.mouth = this.lift = 0
    }
    this.completion = state === 'complete' ? 0 : null
  }

  update(dt, input, canSit, now) {
    let wave = 0
    if (this.completion !== null) {
      this.completion += dt
      wave = smoothstep(this.completion, 0, 0.42) * (1 - smoothstep(this.completion, 1.72, 2.2))
      if (this.completion >= 2.2) this.completion = null
    }

    const { sleeping, dragging, tap } = input
    const age = tap ? Math.max(0, now - tap.start) : Infinity
    const duration = tap?.repeat ? 1080 : 760
    const greeting = age < duration ? 1 - smoothstep(age, duration * 0.54, duration) : 0
    this.tap = damp(this.tap, greeting, 16, dt)
    this.cheer = damp(this.cheer, tap?.repeat ? greeting : 0, 14, dt)
    this.lift = damp(this.lift, Number(dragging), 11, dt)
    // Seated, awake rest is distinct from sleep. A tap gets the character
    // back on its feet to greet the user, then settles without a task change.
    const settled = age >= (tap?.repeat ? 2150 : duration)
    const sitting = canSit && (sleeping || (this.resting && !dragging && !input.speaking && settled))
    this.seatProgress = clamp(this.seatProgress + dt * (sitting ? 1.3 : dragging || greeting ? -4.5 : -2.4), 0, 1)
    this.sleep = damp(this.sleep, Number(sleeping), sleeping ? 5 : 12, dt)
    this.lookX = damp(this.lookX, input.x, 12, dt)
    this.lookY = damp(this.lookY, input.y, 12, dt)
    this.mouth = damp(this.mouth, input.mouth, 23, dt)
    return {
      wave, tap: this.tap, cheer: this.cheer, lift: this.lift,
      sit: smoothstep(this.seatProgress, 0, 1), sleep: this.sleep,
      lookX: this.lookX, lookY: this.lookY, mouth: this.mouth,
    }
  }
}
