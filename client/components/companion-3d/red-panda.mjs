import * as T from './vendor/three.module.min.mjs'
import { joint, pandaForms, tint } from './panda-forms.mjs'
import { pandaFace } from './panda-face.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'

const { PI, sin, cos, abs, max } = Math
const { damp, clamp, smoothstep } = T.MathUtils
const fur = 0xf46821, paw = 0x4a1e1c, pads = 0x86433a

function limbs(body, side, build) {
  const leg = joint(body, side*122, 172, 0)
  const arm = joint(body, side*176, 398, 0)
  const hand = joint(arm, 0, -192, 0)
  build(leg, ({ form, oval }) => {
    form([[100,1,1], [57,89,102], [-8,98,105], [-98,73,80], [-136,1,1]],
      t => tint(0xe55418, paw, smoothstep(t, 0.28, 0.78)))
    oval(paw, 0, -124, 22, 72, 50, 91, 0, 14)
    oval(pads, 0, -169, 22, 40, 6, 38)
    for (let i = -1; i <= 1; i++) {
      oval(paw, 36*i, -129, 82 - abs(i)*10, 25, 36, 33)
      oval(pads, 30*i, -159, 80 - abs(i)*9, 13, 8, 14, 0, 8)
    }
  }, true)
  // Bow the elbow out when waving, keeping the same shoulder and wrist.
  // Bake once so the gesture only has to blend the two poses.
  const sleeve = (parent, bend) => build(parent, ({ form }) => {
    form([[57,1,1,0,0], [34,51,55,-4,0], [-19,69,75,-3,-side*8*bend],
      [-93,73,79,-2,side*(15-37*bend)], [-144,68,69,1,side*(9-18*bend)],
      [-186,63,61,4,0], [-233,1,1,4,0]], t => tint(fur, paw, smoothstep(t, 0.33, 0.76)), 20, 18)
  }, true)
  const forearm = sleeve(arm, 0)
  const bent = sleeve(new T.Group(), 1).geometry
  for (const name of ['position', 'normal']) {
    forearm.geometry.morphAttributes[name] = [bent.attributes[name]]
  }
  forearm.updateMorphTargets()
  build(hand, ({ oval }) => {
    oval(paw, 0, -7, 5, 65, 65, 60, 0, 16)
    oval(pads, 0, -2, 61, 34, 32, 8, 0, 12)
    for (const k of [-1.5, -0.5, 0.5, 1.5]) {
      const x = k*33, y = -66 + k*k*10
      oval(paw, x, y, 19, 21, 26, 27, k*0.26)
      oval(pads, x, y-5, 42, 11, 15, 6, k*0.26, 8)
    }
  }, true)
  return { side, arm, hand, leg, forearm }
}

// Sweep the tail around the hip to support the seated pose, then let it
// settle on the ground behind the paws. Both bends are baked at creation.
function stripedTail(body, build) {
  const tail = joint(body, 0, 176, -117)
  function sweep(parent, points) {
    const arc = points && new T.CatmullRomCurve3(points.map(p => new T.Vector3(...p)))
    return build(parent, ({ rings }) => {
      rings(16, 40, t => {
        const a = 2.25*t - 0.72
        const x = 224*(sin(a) + sin(0.72)), y = 212*(cos(0.72) - cos(a))
        const r = (76+34*sin(PI*t*0.8)) * (arc ? 0.94 : 1) * Math.sqrt(clamp((1-t) * 5, 0, 1))
        const stripe = smoothstep(cos(PI*8*t), -0.91, 0.91)
        const color = tint(0xff9d36, 0xc44512, stripe)
        if (arc) {
          const center = arc.getPointAt(t), tangent = arc.getTangentAt(t)
          const side = new T.Vector3(tangent.z, 0, -tangent.x).normalize()
          const up = new T.Vector3().crossVectors(tangent, side)
          return u => {
            const p = center.clone().addScaledVector(up, r*cos(u)).addScaledVector(side, r*sin(u))
            return [p.x, p.y, p.z, color]
          }
        }
        return u => [x - sin(a)*r*cos(u), y + cos(a)*r*cos(u), -t*150-r*sin(u), color]
      })
    }, true)
  }
  const mesh = sweep(tail)
  const bends = [
    [[0,0,0], [156,0,-65], [283,17,-62], [336,78,-17], [329,173,51], [266,222,109]],
    [[0,0,0], [146,0,-129], [279,9,-114], [340,23,-50], [331,76,53], [277,103,121]]
  ].map(path => sweep(new T.Group(), path).geometry)
  for (const name of ['position', 'normal']) {
    mesh.geometry.morphAttributes[name] = bends.map(g => g.attributes[name])
  }
  mesh.updateMorphTargets()
  return { tail, curl: mesh.morphTargetInfluences }
}

function jacket(body, build) {
  const scarf = joint(body, 0, 509, 0)
  build(scarf, ({ rings, oval }) => {
    // Draped loops rise over the shoulders and dip under the chin. The
    // lower fold hangs further forward and gathers towards the knot.
    for (const lower of [false, true]) {
      rings(36, 12, t => {
        const v = PI*t, radius = sin(v), height = cos(v)
        const shade = tint(lower ? 0x2487e8 : 0x1d73d1, 0x093b89, height*height * .66)
        return a => {
          const front = cos(a), side = sin(a)
          const sag = (lower ? 51 : 29)*front*front + 7*front
          const y = (lower ? 5 : 32) + (lower ? 31 : 33)*height - sag + (lower ? 5 : 3)*side
          return [(153 + 54*radius)*side, y, (148 + (lower ? 50 : 44)*radius)*front, shade]
        }
      })
    }
    oval(0x1974cd, 149, 9, -119, 36, 33, 30, .25, 14)
  })
  const ribbons = []
  for (const side of [-1, 1]) {
    const ribbon = joint(scarf, 150, 5, -127)
    ribbons.push(ribbon)
    build(ribbon, ({ form, stroke }) => {
      form([[6,1,1,0,0], [-20,16,24,0,2], [-72,11,29,0,6],
        [-128,10,32,0,1], [-134,1,1,0,0]], side < 0 ? 0x1464c4 : 0x348bef, 12, 8)
      for (let k = -3; k <= 3; k++) {
        stroke(0x4ca2fa, 4, [[1,-120,k*8], [0,-133,k*8], [-5,-155,k*11]], 4)
      }
    })
  }
  return { scarf, ribbons }
}

function storybook(body, build) {
  const book = joint(body, 0, 362, 306)
  const page = joint(book, 0, 0, -14)
  const paper = 0xffeac3
  function cover(skin, x, w, h, d, z, form) {
    form([[h+1,1,1,z,x], [h,w-7,d,z,x], [h-7,w,d,z,x],
      [-h+7,w,d,z,x], [-h,w-7,d,z,x], [-h-1,1,1,z,x]], skin, 12, 10)
  }
  for (const side of [-1, 1]) {
    const half = joint(book)
    half.rotation.y = side*0.46
    build(half, ({ form, oval, stroke }) => {
      cover(0x17598c, side*79, 87, 98, 9, 15, form)
      cover(paper, side*77, 80, 90, 19, -7, form)
      for (const y of [-75, 75]) {
        stroke(0xf4bf5b, 4, [[side*20,y,21], [side*82,y,25], [side*141,y,21]], 5)
      }
      if (side > 0) {
        oval(0xffbd55, 78, 1, 24, 21, 21, 6)
        for (const k of [-1, 0, 1]) oval(0xffbd55, 78+k*18, 28-6*k*k, 24, 7, 10, 6)
      }
    })
  }
  build(page, ({ form }) => cover(paper, 72, 74, 89, 4, 0, form))
  book.rotation.x = 0.47
  return { book, page }
}

export class RedPanda {
  constructor({ compact = false } = {}) {
    const build = pandaForms(compact)
    this.kind = 'red-panda'
    this.object3D = new T.Group()
    this.object3D.scale.setScalar(0.00191)
    this.body = joint(this.object3D)
    this.trunk = joint(this.body, 0, 296, 0)
    build(this.trunk, ({ form }) => {
      // Carry the chest up inside the wrap and shade the fabric's contact
      // with the fur. Both the shoulder sockets and hips sit inside this volume.
      form([[290,1,1,0], [240,140,112,0], [211,179,141,0], [177,202,150,0],
        [131,216,165,2], [39,225,197,7], [-53,228,204,9], [-136,203,181,4],
        [-181,133,126,0], [-192,1,1,0]],
      t => tint(fur, 0xa62e0c, 0.67*(1-smoothstep(t, .32, .51)) + .81*smoothstep(t, .64, .98)), 32, 27)
    }, true)
    Object.assign(this, stripedTail(this.body, build))
    this.limbs = [-1, 1].map(side => limbs(this.body, side, build))
    Object.assign(this, jacket(this.body, build), pandaFace(this.body, build), storybook(this.body, build))
    this.time = this.read = this.listen = 0
    this.blink = 2.6
    this.update(0)
  }

  update(dt, { state = 'idle', lookX = 0, lookY = 0, mouth = 0, wave = 0,
    tap = 0, cheer = 0, lift = 0, sleep = 0, sit = 0 } = {}) {
    this.time += dt
    const t = this.time, breath = sin(t*2.35)
    const greet = max(tap, wave), excited = max(cheer, wave)
    const active = 1-max(lift, sleep, greet)
    this.read = damp(this.read, state === 'thinking' ? active : 0, 8, dt)
    this.listen = damp(this.listen, state === 'listening' ? active : 0, 8, dt)
    const read = this.read, listen = this.listen
    const x = clamp(lookX*(1-read) + read*0.38*sin(t*3), -1, 1)*(1-sleep)
    const y = clamp(lookY*(1-read) - read*0.87, -1, 1)*(1-sleep)
    const bop = excited*(0.5 + 0.5*sin(t*13))
    const rest = max(sit, sleep), curled = rest - sleep
    const settle = sin(PI*rest), turn = sin(t*1.28)
    const tuck = smoothstep(rest, 0.12, 1)
    this.body.position.y = 8 - 97*rest + 34*lift + 33*bop*(1-lift)
    this.body.rotation.y = 0.035*sin(t*0.97)*read + 0.055*x - 0.075*rest
    this.trunk.position.set(0, 296 - 24*curled + 8*sleep, -101*sleep)
    this.trunk.rotation.x = 0.11*curled + 1.23*sleep
    this.trunk.scale.y = 1 + 0.018*breath - 0.11*curled
    this.curl[0] = tuck*(1-sleep)
    this.curl[1] = tuck*sleep
    this.tail.position.y = 176 + (14+3*breath)*rest
    this.tail.rotation.set(0.18*sin(t*2)*(1-tuck), (-0.19 + 0.25*sin(t*1.74))*(1-tuck) + 0.023*turn*tuck,
      (0.09*sin(t*2.7) + 0.11*listen + 0.33*excited + 0.18*lift)*(1-tuck))
    this.scarf.position.set(0, 509 + 4*breath - 55*curled - 234*sleep, 26*curled + 72*sleep)
    this.scarf.rotation.x = 0.59*sleep
    this.scarf.scale.z = 1 - 0.21*sleep
    this.ribbons.forEach((ribbon, i) => {
      // Let the ends fall against the neck as the panda lies down.
      const flutter = (i ? 1.89 : 1.35) + 0.13*sin(4*t+i) + 0.28*lift + 0.23*excited
      ribbon.rotation.set(0.09*breath, -0.96, flutter*(1-sleep), 'ZXY')
    })
    this.head.position.set(-14*curled, 708 + 4*breath - 61*curled - 318*sleep - 17*settle + 3*listen,
      12 + 57*curled + 210*sleep + 46*settle)
    const follow = (1-read)*(1-sleep)
    this.head.rotation.set(
      damp(this.head.rotation.x, -0.21*y - pointerPitch(lookY, follow, 0.055) + 0.012*breath + 0.21*sleep + 0.16*settle + 0.045*curled, 9, dt),
      damp(this.head.rotation.y, 0.3*x + 0.1*follow*lookX + 0.038*sin(t)*read, 9, dt),
      damp(this.head.rotation.z, 0.024*sin(t*1.2)*read + 0.13*greet + 0.09*lift - 0.14*sleep + 0.13*curled, 9, dt))
    this.halo.position.set(0, 276 + 5*sin(t*2.9), 0)
    this.halo.rotation.x = 1.38 - this.head.rotation.x
    this.blink -= dt
    if (this.blink < -0.18) this.blink = 2.2 + Math.random()*2.9
    const shut = max(sleep, cheer, 1 - abs(this.blink+0.09)/0.09)
    this.lids.visible = shut > 0.78
    this.lids.scale.y = cheer > 0.7 ? -1 : 1
    this.lids.position.y = cheer > 0.7 ? 6 : -22
    this.eyes.forEach((eye, i) => {
      const side = i ? 1 : -1
      eye.visible = !this.lids.visible
      eye.scale.y = 1 - shut
      eye.position.x = side*85 + x*7
      eye.position.y = -2 + y*7
      this.ears[i].rotation.z = side*(-0.06*breath - 0.18*greet - 0.29*sleep + 0.11*sin(11*t)*excited)
    })
    this.mouth.scale.y = (0.72*(1-curled) + 0.28*max(mouth, greet, lift, listen))*(1-max(sleep, read))
    this.mouth.visible = this.mouth.scale.y > 0.14
    const standing = (1-rest)*(1-read)
    for (const { side, arm, hand, leg, forearm } of this.limbs) {
      const salute = side < 0 ? max(greet, listen) : excited
      // Raise the paw outside the collar, then turn it forward to wave.
      // The shoulder stays below the scarf even at the top of the swing.
      const swing = side < 0 ? sin(t*8.7) : cos(t*9.6)
      const raise = salute*standing
      forearm.morphTargetInfluences[0] = raise
      arm.position.set(side*(178-14*sleep+16*raise), 398 - 50*read - 49*curled - 138*sleep - 23*raise - 13*lift,
        96*curled + 140*sleep + 15*raise)
      const spread = 0.5 + 0.025*breath + salute*(1.77+0.085*swing)
      // Sit with the paws side by side between the feet. On dozing off,
      // slide them apart and forward so the chin rests on both wrists.
      arm.rotation.set(-0.17 - 1.48*read - 0.93*sleep - 0.17*salute - (0.42 + 0.025*breath)*curled,
        side*0.08, side*((spread*(1-read) - 0.2*read)*(1-rest) - 0.52*curled + 0.48*settle + 1.07*lift), 'ZXY')
      arm.scale.y = 1 + 0.12*curled - 0.09*standing + 0.35*raise
      hand.rotation.x = -0.39*sleep - 0.26*curled
      hand.rotation.y = side*(-1.54 + 1.6*max(salute, lift) + 1.15*read - 1.6*rest)
      hand.rotation.z = side*(0.33*raise + 0.29*salute*swing + 0.07*breath)
      leg.position.set(side*(122 + 38*curled + 29*sleep), 172 + 44*curled + 69*sleep + 96*sin(PI*sleep), 22*curled-208*sleep)
      leg.rotation.set(-1.05*curled + sleep*1.15 + side*0.37*lift*sin(t*8), side*(0.17+0.12*curled),
        side*(0.08 + 0.17*rest))
    }
    this.book.visible = read > 0.03
    this.book.scale.setScalar(read)
    this.book.position.y = 277 + 50*read + 6*breath
    this.page.rotation.y = 0.46 + (PI-0.92)*smoothstep((t*0.46)%1, 0.17, 0.81)
  }
}
