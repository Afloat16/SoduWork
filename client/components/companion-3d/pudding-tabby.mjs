import * as T from './vendor/three.module.min.mjs'
import { joint, tabbyForms, tint } from './tabby-forms.mjs'
import { tabbyFace } from './tabby-face.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'
import { profile } from './tianqing/Surface.mjs'

const { PI, sin, cos, abs, max, sqrt } = Math
const { damp, clamp, lerp, smoothstep } = T.MathUtils
const fur = 0xffaf58, caramel = 0xdb7227, paw = 0xffefda, pads = 0xff8882
const ivory = new T.Color(paw), tailTip = new T.Color(0xffd191)
const down = new T.Vector3(0,-1,0)

function belly(trunk, build) {
  const body = [[192,1,1,0],[164,144,118,2],[114,188,158,2],[49,202,175,1],
    [-36,214,187,8],[-95,206,178,5],[-149,164,149,0],[-177,98,97,0],[-185,1,1,0]]
  build(trunk, ({ rings }) => {
    rings(44, 26, t => {
      const [y,w,d,z] = profile(body,t)
      const shade = 1 - .49*smoothstep(y, 32, 115) - .13*smoothstep(-y, 52, 146)
      return a => {
        const stripe = smoothstep(cos(y*.068), -.24, .72) * smoothstep(abs(sin(a)),.74,.98)
        const color = tint(fur, caramel, stripe)
        const bib = smoothstep(cos(a), .65+.0004*y, .77+.0004*y)
        return [w*sin(a),y,z+d*cos(a),color.lerp(ivory,bib).multiplyScalar(shade)]
      }
    })
  }, true)
}

// One curved sock from ankle to sole. Small dents in the toe line follow
// the same surface instead of three separate balls poking out of each foot.
function hindPaw(leg, build) {
  const legProfile = [[105,1,1,0],[67,74,78,0],[-22,97,104,2],[-81,86,104,15],
    [-111,88,125,39],[-135,91,126,45],[-161,79,109,45],[-173,55,76,41],[-175,1,1,40]]
  build(leg, ({ rings }) => {
    rings(32, 19, t => {
      const [y,w,d,z] = profile(legProfile,t)
      const coat = tint(0xf99e44, paw, smoothstep(-y,75,115)).multiplyScalar(.8+.2*smoothstep(-y,45,126))
      return a => {
        const x = w*sin(a)
        const toes = smoothstep(cos(a),.57,.86)*smoothstep(-y,92,137)
        const groove = Math.exp(-(((abs(x)-27)/7)**2))*toes
        return [x,y,z+d*cos(a)-6*groove,coat.clone().multiplyScalar(1-.18*groove)]
      }
    })
  }, true)
  build(leg, ({ oval }) => {
    oval(pads,0,-174,45,35,5,32)
    for (let i = -1; i <= 1; i++) oval(pads,39*i,-169,112-abs(i)*13,15,5,15,0,9)
  })
}

function limbs(body, side, build) {
  const leg = joint(body)
  leg.scale.set(.94,.79,.88)
  const arm = joint(body), hand = joint(body)
  hindPaw(leg, build)
  // Round the elbow outward and carry the pale wrist marking onto the paw.
  // Only the distance to the wrist changes when the kitten reaches for a key.
  build(arm, ({ rings }) => {
    const sleeve = [[36,1,1,0,0],[13,57,57,0,0],[-31,77,77,0,9],
      [-85,73,73,-7,14],[-138,63,63,-4,6],[-180,49,49,0,0],[-192,1,1,0,0]]
    rings(20,16,t => {
      const [y,w,d,z,x] = profile(sleeve,t)
      const shade = tint(0xf6964c,0xffbe70,t)
      return a => {
        const patch = smoothstep(-y+side*6*sin(a),91,145)
        return [side*x+w*sin(a),y,z+d*cos(a),shade.clone().lerp(ivory,patch)]
      }
    })
  }, true)
  build(hand, ({ rings }) => {
    // Sculpt a single mitten with three softly separated fingertips. The
    // thumb-side groove is shallow enough to read at 136 px without flicker.
    rings(32,19,t => {
      const s = sin(t*PI), h = cos(t*PI)
      return a => {
        const x = (72-5*h)*s*sin(a)
        const finger = smoothstep(-h,.23,.77)
        const seam = Math.exp(-(((abs(x)-23)/6)**2))*finger
        const z = 69*s*cos(a)*(1-.058*seam)
        return [x,79*h+6*seam,z,ivory.clone().multiplyScalar(1-.23*seam-.09*h*h)]
      }
    })
  }, true)
  build(hand, ({ oval }) => {
    oval(pads,0,1,67,31,24,7,0,14)
    for (const k of [-1,0,1]) {
      const pad = k === 0 ? 56 : 49
      oval(pads,k*36,-44+k*k*9,pad,13,14,8,k*.26,10)
    }
  })
  return { side, arm, hand, leg, reach: new T.Vector3() }
}

// The tail has three precomputed sweeps with matching ring indices. The tip
// follows the haunches down to the ground, then curls around the sleeping cat.
function curledTail(body, build) {
  const tail = joint(body, 0, 158, -115)
  const paths = [
    [[0,0,0],[150,-24,-48],[271,14,-44],[346,72,-10],[368,139,8],[356,200,24],[325,250,40]],
    [[0,0,0],[158,0,-65],[306,22,-50],[363,53,5],[365,114,96],[340,178,158],[303,197,201]],
    [[0,0,0],[146,0,-129],[276,6,-98],[352,15,-20],[382,21,114],[351,26,242],[286,29,322]]
  ]
  function sweep(parent, points) {
    const arc = new T.CatmullRomCurve3(points.map(p => new T.Vector3(...p)))
    return build(parent, ({ rings }) => {
      rings(16, 48, t => {
        const p = arc.getPointAt(t), tangent = arc.getTangentAt(t)
        const axis = new T.Vector3(-tangent.y,tangent.x,0).normalize()
        const cross = new T.Vector3().crossVectors(tangent,axis)
        const tip = smoothstep(t,.80,.92)
        const r = (66+13*sin(PI*t)) * sqrt(1-clamp((t-.884)/.116,0,1)**2)
        const stripe = smoothstep(cos(PI*10*t-.85), -.33, .42)
        const color = tint(fur, caramel, stripe).lerp(tailTip,tip)
        return u => {
          const q = p.clone().addScaledVector(axis,r*cos(u)).addScaledVector(cross,-r*sin(u))
          return [q.x,q.y,q.z,color]
        }
      })
    }, true)
  }
  const mesh = sweep(tail, paths[0])
  const bends = paths.slice(1).map(path => sweep(new T.Group(), path).geometry)
  for (const name of ['position','normal']) {
    mesh.geometry.morphAttributes[name] = bends.map(g => g.attributes[name])
  }
  mesh.updateMorphTargets()
  return { tail, curl: mesh.morphTargetInfluences }
}

// A rounded case with a flat deck. The lid sits on the hinge at the far edge,
// leaving the glass facing the cat and the paw emblem facing the viewer.
function laptop(body, build) {
  const desk = joint(body, 0, 14, 303)
  const lid = joint(desk, 0, 10, 124)
  lid.rotation.x = .34
  const mint = 0x66cbbf, teal = 0x176779
  const unit = n => Math.sign(n)*abs(n)**.18
  const corners = a => [unit(sin(a)), unit(cos(a))]
  build(lid, ({ rings, oval }) => {
    // Rings run from the centre of the back cover around the bevel to the glass.
    const layers = [[.001,11],[.74,11],[.95,10],[.988,8],[1,4],[1,-4],[.98,-8],[.92,-9],[.899,-9],[.001,-9]]
    rings(32,layers.length-1,t => {
      const [r,z] = profile(layers,t)
      return a => {
        const [u,v] = corners(a)
        const color = z < -8 ? 0x103e55 : tint(teal,mint,(1-v*r)*.5)
        return [144*r*u,82-82*r*v,z,color]
      }
    })
    oval(0xffe6ba,0,73,11,22,15,4)
    for (const i of [-1,0,1]) oval(0xffe6ba,21*i,99-7*i*i,11,8,10,4)
  })
  build(desk, ({ rings, oval }) => {
    const layers = [[11,.001],[11,.87],[10,.97],[7,1],[-4,1],[-10,.97],[-11,.001]]
    rings(28,layers.length-1,t => {
      const [y,r] = profile(layers,t)
      const shade = tint(teal,0x9beade,smoothstep(y,-5,10))
      return a => {
        const [u,v] = corners(a)
        return [r*158*u,y,r*132*v,shade]
      }
    })
    for (let i = -3; i <= 3; i++) for (const j of [-1,0,1]) {
      oval(0xd4fbf5,i*37,11,j*43,17,7,19,0,6)
    }
  })
  return { desk, lid }
}

export class PuddingTabby {
  constructor({ compact = false } = {}) {
    const build = tabbyForms(compact)
    this.kind = 'red-panda'
    this.object3D = new T.Group()
    this.object3D.scale.setScalar(.00197)
    this.body = joint(this.object3D)
    this.trunk = joint(this.body, 0, 232, 0)
    belly(this.trunk, build)
    this.limbs = [-1,1].map(side => limbs(this.body, side, build))
    Object.assign(this, curledTail(this.body, build), tabbyFace(this.body, build, compact), laptop(this.body, build))
    this.head.scale.set(1.03,1,.97)
    this.time = this.work = 0
    this.blinkIn = 2.6
    this.update(0)
  }

  update(dt, { state = 'idle', lookX = 0, lookY = 0, mouth = 0, wave = 0,
    tap = 0, cheer = 0, lift = 0, sleep = 0, sit = 0 } = {}) {
    this.time += dt
    const t = this.time, phase = t*2*PI/3, breath = sin(phase)
    const greet = max(tap, wave), excited = max(cheer, wave)
    const rest = max(sit, sleep), curled = rest-sleep
    const settle = sin(PI*rest), tuck = smoothstep(rest, .12, 1)
    this.work = damp(this.work, state === 'thinking' ? 1 : 0, 9, dt)
    const work = this.work
    const follow = (1-work)*(1-sleep)
    const x = clamp(lookX*follow + work*.24*sin(phase*2), -1, 1)
    const y = clamp(lookY*follow - work*.94, -1, 1)
    const bounce = excited*(.5 + .5*sin(t*13))
    this.body.position.y = 8 - 67*rest + 34*lift + 36*bounce*(1-lift)
    this.body.rotation.y = .035*sin(phase)*work + .055*x - .075*rest
    this.trunk.position.set(0, 232-4*curled+14*sleep, -115*sleep)
    this.trunk.rotation.x = .11*curled + 1.11*sleep
    this.trunk.scale.y = 1 + .018*breath - .11*curled
    this.curl[0] = tuck*(1-sleep)
    this.curl[1] = tuck*sleep
    this.tail.position.y = 134 + (14+3*breath)*rest
    this.tail.rotation.set(.14*sin(phase)*(1-tuck), .19*sin(phase*2)*(1-tuck),
      (.067*sin(phase*2) + .13*excited + .15*lift)*(1-tuck))

    // Lean back into a stretch so a raised paw clears both cheeks, even
    // when looking down and to the side. Keep the shoulders on the bib.
    const stretch = max(greet,excited)*(1-rest)*(1-work)*(1-lift)
    this.head.position.set(-12*curled, 556 + 4*breath - 202*sleep - 13*settle
      - 9*max(y,0) - work*(36+5*cos(phase*12)) + 19*stretch,
      59+27*curled+165*sleep+36*settle+65*work-49*stretch)
    this.head.rotation.set(
      damp(this.head.rotation.x, -.21*y-pointerPitch(lookY,follow,.055)+.012*breath+.21*sleep+.16*settle+.045*curled+.069*work, 9,dt),
      damp(this.head.rotation.y, .3*x+.1*follow*lookX+.038*sin(phase)*work, 9,dt),
      damp(this.head.rotation.z, .024*sin(phase*2)*work+.13*greet+.09*lift-.10*sleep+.13*curled, 9,dt))
    this.blinkIn -= dt
    if (this.blinkIn < -.18) this.blinkIn = 2.2 + Math.random()*2.9
    const shut = max(sleep, cheer, 1-abs(this.blinkIn+.09)/.09)
    this.lids.visible = shut > .78
    this.lids.scale.y = cheer > .7 ? -1 : 1
    this.lids.position.y = cheer > .7 ? -39 : 0
    for (const [i,eye] of this.eyes.entries()) {
      const side = i ? 1 : -1
      eye.visible = !this.lids.visible
      eye.scale.y = 1 - shut
      eye.position.x = side*110+x*6
      eye.position.y = -25+y*7
      const flick = max(0,cos(phase + i*1.3))**28
      this.ears[i].rotation.z = side*(-.03*breath-.11*flick-.12*greet-.24*sleep+.10*sin(11*t)*excited)
    }
    this.mouth.scale.y = max(mouth, greet, lift)*(1-max(sleep,work))
    this.mouth.visible = this.mouth.scale.y > .14
    this.desk.visible = work > .02
    this.desk.scale.setScalar(work)

    for (const { side, arm, hand, leg, reach } of this.limbs) {
      const raise = (side < 0 ? greet : excited)*(1-rest)*(1-work)*(1-lift)
      const swing = side < 0 ? sin(t*8.7) : cos(t*9.6)
      const typing = .5+.5*side*sin(phase*7)
      // Start with both mittens folded over the white bib. A tap opens one
      // paw, completion opens both. Typing alternates at seven cycles per clip.
      const wrist = 191+4*breath
      const px = 82 + raise*(lerp(141,116,cheer)+12*swing+54*(1-raise)) + 152*lift + 65*sleep + work*21
      const py = wrist + (lerp(358,340,cheer)-wrist+12*swing)*raise - 25*lift - 37*curled - 52*sleep
        + (111.2-wrist+70*typing)*work
      // Sweep the mittens in front of the wider cheeks on the way up.
      const pz = 217+raise*(48+62*(1-raise))-72*lift+49*curled+161*sleep+work*(79+13*sin(phase*3))
      hand.position.set(side*px, py, pz)
      hand.rotation.set(.18-.19*rest-.18*raise-.18*lift, side*(-3.09+3.09*raise+2.85*lift),
        side*(-.42+.42*rest+(2.97+.24*swing)*raise+1.42*lift+.42*work), 'ZXY')
      // Let the shoulders dip with the head when a tap wakes the seated kitten.
      arm.position.set(side*(132+16*raise-8*sleep), 253 - 37*work - 36*curled - 63*sleep - 18*settle,
        113 + 29*curled + 53*sleep + 21*work + 21*raise)
      reach.subVectors(hand.position,arm.position)
      arm.scale.y = reach.length()/180
      arm.quaternion.setFromUnitVectors(down,reach.normalize())
      leg.position.set(side*(89+70*curled+30*sleep), 138+54*curled+74*sleep+75*sin(PI*sleep), 8+61*curled-237*sleep)
      leg.rotation.set(-1.05*curled+1.15*sleep+side*.37*lift*sin(t*8), side*(.12+.12*curled), side*(.05+.12*rest))
    }
  }
}
