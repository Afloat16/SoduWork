// Local coordinates use the standing animal's floor as zero.
import { Color, MathUtils } from './vendor/three.module.min.mjs'
import { box, cord, joint, loft } from './tianqing/Body.mjs'
import { profile } from './tianqing/Surface.mjs'
import { shirtSleeve } from './pet-arm.mjs'
import { oval } from './office-pet-face.mjs'

const { sin, cos, abs, exp } = Math
const { smoothstep } = MathUtils
const suit = 0x8eafd4, trim = 0x48648a, ice = 0xeef8ff, paw = 0xffb699

export function uniform(body) {
  const hip = [[24,2,2],[29,105,83],[49,189,149],[98,247,193],
    [172,278,212],[257,280,216],[323,244,189],[356,3,2]]
  const count = body.userData.compact ? 20 : 40
  const belly = loft(body,0xf1a966, Array.from({length:count+1}, (_,i) => profile(hip,i/count)), {steps:76})
  const {color, position} = belly.geometry.attributes
  const tint = new Color(), cream = new Color(0xfff4e7)
  for (let i = 0; i < position.count; i++) {
    const x = abs(position.getX(i)), z = position.getZ(i), y = position.getY(i)
    tint.set(0xf1a966).lerp(cream, smoothstep(z,6,97) * (1-smoothstep(x,109,242)))
      .multiplyScalar(1 - .24*smoothstep(y,186,240))
    color.setXYZ(i,tint.r,tint.g,tint.b)
  }
  // The shirt parts over the belly in front. A narrow piped edge follows the hem.
  const shape = (p,a) => {
    p[1] += 29 * exp(-((p[0]/18) ** 2)) * smoothstep(cos(a),.82,1) * (1-smoothstep(p[1],246,291))
  }
  loft(body,suit,[[233,258,202,0,.55],[235,281,219,0,.6],[238,287,224,0,.73],
    [245,288,225],[278,286,225],[322,281,219],[371,278,217],[411,271,206,0,.96],
    [441,266,184,0,.87],[464,264,149,0,.83],[488,257,114,0,.77],
    [510,237,100,0,.68],[532,218,94,0,.54],[551,2,2,0,.5]], {steps:96,shape})

  // Cream fur descends into the V between the two folded lapels.
  loft(body,0xfff0de,[[386,1,1,215,.73],[396,11,10,209,.79],[420,47,29,186,.73],
    [455,104,60,145,.70],[485,145,94,100,.69],[527,140,125,59,.67]], {steps:56})
  for(const s of [-1,1]) {
    // Trace each leaf from the inner seam up to the shoulder. The bottom
    // corner folds over the ribbon; the back edge disappears under the cheek.
    const leaf = [[383,1,1,229,.62,55],[389,9,4,228,.78,54],
      [412,47,8,219,.98,80],[437,61,9,200,.97,93],[460,54,8,167,.92,99],
      [474,40,7,145,.8,107],[501,1,2,110,.58,135]]
    loft(body,0x9ebee2,Array.from({length:29},(_,i)=>{
      const row = profile(leaf,i/28)
      row[5] *= s
      return row
    }),{ steps:36,shape(p,a) {
      p[2] -= (abs(p[0])-50)*.225
      p[1] += s*sin(a)*2
    } })
    cord(body,0x3b5477,5,[[s*55,423,194],[s*36,406,211],[s*19,386,221],[0,360,225]])
    cord(body,0x6784a8,2,[[s*4,272,225],[s*4,328,218],[s*4,386,211]])
  }
  box(body,trim,[76,89,17],8,[0,319,225])
  box(body,0xfffdf9,[64,77,13],6,[0,318,232])
  box(body,trim,[21,19,11],4,[0,360,237])
  box(body,0x63b28e,[42,10,6],1,[0,311,239])
  oval(body,0x7a9bb9,0,333,238,10,9,4,10)
  const pocket = joint(body,120,325,199)
  pocket.rotation.set(-.08,.40,0,'YXZ')
  box(pocket,0x344b69,[12,46,11],5,[6,44,2])
  box(pocket,trim,[75,72,14],12,[0,0,0])
  box(pocket,0x98b8dd,[68,65,14],10,[0,1,4])
  cord(body,paw,11,[[164,99,-96],[218,71,-171],[270,35,-161],[304,19,-125]])
  oval(body,paw,304,19,-125,11,11,11,10)
}

function foot(leg) {
  oval(leg,paw,0,-11,17,50,26,66,16)
  for(let i=-1;i<=1;i++) oval(leg,paw,i*23,-18,68-5*abs(i),16,15,24,10)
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
  oval(hand,paw,0,-1,1,43,42,36,18)
  oval(hand,paw,-side*33,-6,10,15,24,17,14)
  for(let i=-1;i<=1;i++) oval(hand,paw,i*20,-27+abs(i)*3,8,14,24,21,14)
  const {arm,bend} = shirtSleeve(body,side,hand,suit,ice)
  return { side,leg,hip,arm,hand,bend }
}
