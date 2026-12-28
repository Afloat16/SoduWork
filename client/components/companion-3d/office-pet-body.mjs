// Local coordinates use the standing animal's floor as zero.
import { Color, MathUtils } from './vendor/three.module.min.mjs'
import { box, cord, joint, loft } from './tianqing/Body.mjs'
import { profile } from './tianqing/Surface.mjs'
import { hamsterArm } from './pet-arm.mjs'
import { oval } from './office-pet-face.mjs'

const { abs, exp } = Math
const { smoothstep } = MathUtils
const fur = 0xf5ab64, trim = 0x49658c, cream = 0xffedcf, paw = 0xffb49c

export function hamsterBody(body) {
  // The cream belly fades into the flanks and the shoulders taper inside
  // the cheek pouches, keeping the rounded silhouette through head turns.
  const hip = [[24,1,1],[33,107,85],[57,172,146],[99,217,177],[173,249,201],
    [240,252,203],[326,235,186],[400,209,162],[478,148,122],[516,1,1]]
  const count = body.userData.compact ? 26 : 52
  const coat = joint(body,0,0)
  const belly = loft(coat,fur,Array.from({length:count+1},(_,i)=>profile(hip,i/count)),{steps:80})
  const {color, position} = belly.geometry.attributes
  const tint = new Color(), bib = new Color(0xfff6e7)
  for (let i = 0; i < position.count; i++) {
    const x = abs(position.getX(i)), z = position.getZ(i), y = position.getY(i)
    const front = smoothstep(z,0,98) * (1-smoothstep(x+abs(y-166)*.2,124,211))
    tint.set(fur).lerp(bib,front).multiplyScalar(1-.28*smoothstep(y,233,364))
    color.setXYZ(i,tint.r,tint.g,tint.b)
  }
  // A blue fabric lanyard tucks under the chin. Give the ID badge a tiny
  // paw-print emblem so it remains recognizable on the compact desktop rig.
  for (const s of [-1,1]) {
    cord(body,trim,13,[[s*142,400,112],[s*109,337,169],[s*67,287,198],[s*14,246,212]])
    cord(body,0x77aae4,10,[[s*142,400,117],[s*109,337,174],[s*67,287,203],[s*14,246,217]])
  }
  const card = joint(body,0,197,215)
  card.rotation.z=-.1
  box(card,trim,[101,107,20],9,[0,0,0])
  box(card,0x79b8f3,[98,104,19],9,[0,0,4])
  box(card,0xfffefa,[86,81,11],5,[0,-6,10])
  box(card,trim,[31,22,14],6,[0,49,14])
  oval(card,0x5c8dcc,0,-6,16,20,14,3)
  for (const x of [-19,0,19]) oval(card,0x5c8dcc,x,16-abs(x)*.3,16,7,8,3,10)
  box(card,0x55bbbd,[53,8,6],3,[0,-33,14])
  return coat
}

function foot(leg) {
  // One gently arched foot from the pads to the ankle. The fur blends
  // into the heel even when the toes lift off the ground in the seated pose.
  const rings = [[-36,1,1,22],[-34,42,54,23],[-27,54,67,24],[-13,56,72,24],
    [1,51,62,16],[13,47,52,6],[36,50,48,-7],[68,46,44,-18],[88,1,1,-23]]
  const count = leg.userData.compact ? 15 : 30
  const mesh = loft(leg,0xffffff,Array.from({length:count+1},(_,i)=>profile(rings,i/count)),{
    steps:48, shape(p) {
      const groove = exp(-(((abs(p[0])-17)/5)**2)) * smoothstep(p[2],53,85)
      p[2] -= 6*groove
      p[3] = .76+.24*smoothstep(p[1],-34,-9)-.18*groove
    }
  })
  const {position,color} = mesh.geometry.attributes
  const tint = new Color(), heel = new Color(0xffdbb1)
  for (let i=0;i<position.count;i++) {
    const y = position.getY(i), z = position.getZ(i)
    tint.set(paw).lerp(heel,smoothstep(y-.3*z,-11,17)).multiplyScalar(color.getX(i))
    color.setXYZ(i,tint.r,tint.g,tint.b)
  }
}

export function limb(body, side) {
  const leg = joint(body,0,0)
  foot(leg)
  const hip = joint(body,0,0)
  {
    const haunch = oval(hip,0xf1ae70,0,0,0,94,83,108,24)
    const {position,color} = haunch.geometry.attributes
    const tint = new Color(), light = new Color(0xffe2c6)
    for (let i=0;i<position.count;i++) {
      tint.set(0xf1ae70).lerp(light, smoothstep(position.getZ(i),-.45,1))
      color.setXYZ(i,tint.r,tint.g,tint.b)
    }
  }
  const hand = joint(body,0,0)
  oval(hand,cream,0,4,1,49,44,43,20)
  for(let i=-1;i<=1;i++) oval(hand,paw,i*22,-30+abs(i)*4,8,17,21,23,14)
  const {arm,bend} = hamsterArm(body,side,hand,fur,cream)
  return { side,leg,hip,arm,hand,bend }
}
