// All distances are local to the torso. Y is up, +Z is the front of the coat.
import * as T from './vendor/three.module.min.mjs'
import { batch, box, joint, loft } from './tianqing/Body.mjs'
import { profile } from './tianqing/Surface.mjs'
import { makeOtterHead, oval, graphite, silver, teal } from './office-pet-face.mjs'
import { otterArm } from './pet-arm.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'
import { bentCoat, brushJoints, fringe, plush } from './plush-coat.mjs'

const { sin, cos, max, abs, PI } = Math
const { damp, lerp, smoothstep } = T.MathUtils
const mint = 0x8effee, pine = 0x127975
const up = new T.Vector3(0, 1, 0)

// Paint the warm belly into the coat itself. The curved colour boundary and
// the soft shadow under the chin share the normals of one continuous shell.
function coat(body) {
  const rows = [
    [24,1,1,0], [35,81,83,2], [77,149,145,5], [135,196,183,9],
    [218,226,210,13], [284,228,212,10], [373,209,192,6],
    [446,188,159,1], [499,152,133,0], [530,79,68,0], [552,1,1,0]
  ]
  const n = body.userData.compact ? 29 : 60
  const surface = loft(body, silver, Array.from({length:n+1}, (_,i) => profile(rows, i/n)), { steps: 92 })
  const { position, color } = surface.geometry.attributes
  const tint = new T.Color()
  const cream = new T.Color(0xfff7ed)
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i), z = position.getZ(i)
    const oval = (x/(155 - 0.18*(y-250)))**2 + ((y-253)/197)**2
    const patch = (1-smoothstep(oval, 0.51, 1.45))*smoothstep(z, 0, 128)
    tint.set(silver).lerp(cream, patch)
      .multiplyScalar(1 - 0.46*smoothstep(y, 363, 481) - 0.17*(1-smoothstep(y, 37, 117)))
    color.setXYZ(i, tint.r, tint.g, tint.b)
  }
}

// A single tapered sweep, including the round tip. The bands are painted in
// arc space so they follow the coat, even on the outside of the bend.
function taperedTail(body) {
  const tail = joint(body, -108, 112, -135)
  tail.scale.set(.94,.82,.94)
  const sections = [
    [4,12,6,40], [-60,1,0,67], [-134,10,-3,77], [-196,43,-4,81],
    [-234,98,-4,85], [-250,163,-6,83], [-250,221,-8,72],
    [-249,258,-8,46], [-249,273,-8,23], [-249,277,-8,1]
  ]
  const count = body.userData.compact ? 30 : 55
  const mesh = loft(tail, graphite, Array.from({length:count+1}, (_,i) => [i,1,1]), {
    steps: 54,
    shape(p, a, i) {
      const u = i/count
      const [x,y,z,r] = profile(sections,u)
      const [ax,ay] = profile(sections,max(0,u-.002))
      const [bx,by] = profile(sections,Math.min(1,u+.002))
      const angle = Math.atan2(by-ay,bx-ax)
      p[0] = x + r*sin(angle)*sin(a)
      p[1] = y - r*cos(angle)*sin(a)
      p[2] = z + r*.87*cos(a)
      p[3] = .71 + .44*u - .29*smoothstep(cos(PI*(u-.31)*17 + .68*sin(a)),.55,1)
        *smoothstep(u,.24,.31)*(1-smoothstep(u,.59,.67))
    }
  })
  mesh.name = 'otter-tail'
  return tail
}

// Sweep the straps along the chest with the broad side of the ribbon facing
// outwards. A narrow woven border catches the light on the curved edges.
function strap(body, side) {
  const path = new T.CatmullRomCurve3([
    [20,421,-149],[100,466,-90],[129,482,28],[108,430,142],
    [94,362,185],[112,309,196],[162,268,158],[215,240,67],[201,240,-81],[20,256,-140]
  ].map(([x,y,z]) => new T.Vector3(side*x,y,z)))
  const n = body.userData.compact ? 26 : 46
  const frames = Array.from({ length: n+1 }, (_,i) => {
    const p = path.getPoint(i/n)
    const t = path.getTangent(i/n)
    const outward = new T.Vector3(p.x,p.y-286,p.z)
    const width = new T.Vector3().crossVectors(t,outward).normalize()
    const normal = new T.Vector3().crossVectors(width,t)
    return { p, width, normal }
  })
  loft(body,teal,frames.map((_,i) => [i,1,1]),{
    steps:24,
    shape(v,a,i) {
      const {p,width,normal} = frames[i]
      const band = 31*sin(a), depth = 15*cos(a)
      v[0] = p.x + width.x*band + normal.x*depth
      v[1] = p.y + width.y*band + normal.y*depth
      v[2] = p.z + width.z*band + normal.z*depth
      v[3] = .75+.29*cos(a)+.32*smoothstep(abs(sin(a)),.72,.84)
    }
  })
}

function backpack(body) {
  const bag = joint(body,-114,338,-132)
  box(bag,0x12877e,[314,332,223],67,[0,0,0])
  box(bag,pine,[315,91,235],44,[0,102,0])
  box(bag,teal,[316,107,238],50,[0,119,0])
  box(bag,0x15ac9f,[101,139,145],34,[-143,-67,64])
  box(bag,0x37d5b7,[106,24,141],11,[-144,-12,64])
  for (const [i,color] of [0xff9835,0x3ad2eb,0xffde6d].entries()) {
    const pencil = joint(bag,-168+i*23,20,104)
    pencil.rotation.z = .17 - i*.13
    box(pencil,color,[19,104,19],8,[0,0,0])
    box(pencil,0xfff3c7,[18,11,18],4,[0,33,0])
  }
  for (const s of [-1,1]) {
    strap(body,s)
    const buckle = joint(body,s*97,383,176)
    buckle.rotation.set(-.46,.4*s,-.16*s,'YXZ')
    box(buckle,pine,[67,29,39],10,[0,0,0])
    box(buckle,mint,[48,10,11],5,[0,0,22])
  }
  // Attach the chest clasp to both padded straps.
  box(body,pine,[182,29,24],12,[0,329,204])
  oval(body,pine,0,329,216,43,43,17,20)
  oval(body,0xffbd5a,0,329,230,34,34,11,18)
  oval(body,0xffea9b,-8,340,240,12,7,3,10)
}

function hindPaw(body, side) {
  const leg = joint(body,side*100,98)
  leg.scale.set(.95,.86,.9)
  oval(leg, silver,0,-29,0,80,78,89,27)
  oval(leg, graphite,0,-71,46,77,44,89,20)
  for (let i=-1;i<=1;i++) oval(leg,graphite,i*36,-75,104-abs(i)*9,30,36,40,16)
  return leg
}

// Local -Z carries paper, +Z is the outside of the folio. Keep the stylus,
// gripping paw and supporting paw in this single moving frame.
function clipboard(body) {
  const desk = joint(body,18,175,360)
  desk.name = 'otter-clipboard'
  box(desk,0x217678,[367,232,25],12,[0,0,0])
  box(desk,0x37bfb0,[358,224,16],8,[0,0,7])
  box(desk,0xfff8e9,[339,210,8],4,[0,0,-16])
  box(desk,0xffc364,[83,26,37],12,[0,106,0])
  // Embossed paw print on the outside cover.
  oval(desk,0x95f3da,0,-11,15,32,23,4,22)
  for (let i=-1; i<=1; i++) oval(desk,0x95f3da,i*24,21-abs(i)*7,15,10,13,4,14)
  for (let row=0; row<4; row++) {
    const y = 54 - row*37
    box(desk,0x6293a3,[19,13,2],1,[128,y,-19.5],0,0)
    box(desk,0x9cbbc4,[168,5,2],1,[4,y,-19.5],0,0)
  }
  const stylus = joint(desk,0,0)
  stylus.name = 'otter-nib'
  loft(stylus,0x29344c,[[0,1,1],[5,4,4],[27,10,10]],{steps:26})
  loft(stylus,0xffa32d,[[24,10,10],[26,15,15],[240,15,15],[249,10,10],[253,1,1]],{steps:32})
  loft(stylus,0xffedba,[[199,15.5,15.5],[214,15.5,15.5]],{steps:28})
  return { desk, stylus }
}

export class Otter {
  constructor({compact=false}={}) {
    this.kind = 'soduwork-signature'
    const root = this.object3D = new T.Group()
    root.userData.compact = compact
    root.scale.setScalar(.002)
    const body = this.body = joint(root,12,9)
    // The harness hugs the short pear-shaped coat. Keep the animated paw
    // joints outside this transform so they can still grasp the pen.
    const torso = joint(body,0,8)
    torso.scale.set(.96,.74,.94)
    coat(torso)
    backpack(joint(torso,0,0))
    this.tail = taperedTail(body)
    Object.assign(this,makeOtterHead(body),clipboard(body))
    this.limbs = [-1,1].map(side => ({ side, leg: hindPaw(body,side), ...otterArm(body,side) }))
    const material = new T.MeshStandardMaterial({vertexColors:true,roughness:.75,side:T.DoubleSide})
    batch(root,material)
    const fur = plush(material.clone())
    const forelegs = bentCoat(material)
    const face = this.face.children.find(child=>child.isMesh)
    face.material = plush(material.clone(),true)
    fringe(face,compact,12)
    brushJoints(fur,torso,this.tail)
    for (const {arm,hand,leg} of this.limbs) {
      brushJoints(fur,hand,leg)
      arm.material = forelegs
      body.add(arm)
    }
    this.nibAxis = new T.Vector3()
    this.grip = new T.Vector3()
    this.support = new T.Vector3()
    this.time = this.think = this.listen = 0
    this.blinkIn = 2.6
    this.update(0)
  }

  update(dt,{state='idle',lookX=0,lookY=0,sleep=0,sit=0,wave=0,cheer=0,tap=0,lift=0,mouth=0}={}) {
    const t = this.time += dt
    const work = this.think = damp(this.think,Number(state==='thinking'),8,dt)
    const ready = this.listen = damp(this.listen,Number(state==='listening'),6,dt)
    const smile = max(tap,cheer,wave)
    const fold = sit*(1-work), settle = fold*(1-fold)*4
    const step = sin(t*5.1), breath = sin(t*2.7), focus = cos(t*2.1)
    const jump = cheer*abs(sin(t*6))
    const ease = fold*(.93+.07*breath)
    const turn = .09+.17*fold+.14*work
    const y = lerp(lookY,-.86,work)*(1-sleep)
    const x = lerp(lookX,-.19+.25*focus,work)*(1-sleep)
    this.blinkIn -= dt
    if (this.blinkIn<-.18) this.blinkIn = 2.4+Math.random()*2
    const blink = max(sleep,cheer,1-abs(this.blinkIn+.09)/.09)
    this.express(t,x,y,blink,smile,mouth,work,sleep)

    this.body.position.set(12 - 18*work + 7*ready*step + 9*fold,
      9-22*fold + 46*lift + 68*jump + 8*ready*max(0,-step),0)
    this.body.scale.set(1+.073*fold,1-.114*fold-.025*settle,1+.053*fold)
    this.body.rotation.y = turn+.08*x*(1-work)+.017*sin(t)*(1-work)
    this.head.scale.set(1.07-.06*ease,1.115+.047*fold,1)
    this.head.position.set(9*ease,578+5*breath-35*sleep-30*ease+work*3*sin(t*13),42+25*fold+52*sleep)
    const follow = (1-work)*(1-sleep)
    this.head.rotation.set(damp(this.head.rotation.x,-.18*y-pointerPitch(lookY, follow, .065)+.31*sleep+.018*breath+.16*settle+.05*ease+.11*work,11,dt),
      damp(this.head.rotation.y,.32*x+.07*follow*lookX+.038*sin(t*1.6)-.47*turn+.04*ease,10,dt),
      damp(this.head.rotation.z,.076*ready*step-.17*sleep+.14*smile+.13*lift+work*.04*focus
        -.12*ease+fold*.025*breath,8,dt))
    this.tail.rotation.set(-.35*fold,.52*fold,
      -.05+.17*sin(t*3.6)*(1-.84*fold)+.18*smile+.24*lift+.75*fold)

    const {desk, stylus, nibAxis, grip, support} = this
    const unfold = smoothstep(work,.21,.97)
    desk.visible = unfold>.015
    desk.scale.setScalar(max(.001,.84*unfold))
    desk.position.y = 175+6*focus
    desk.rotation.set(.9+.027*focus,-.08,-.08+.03*breath,'YXZ')
    // Lift between short strokes. The point stays on the paper when writing.
    const liftPen = 18*smoothstep(sin(t*4.2),.53,.99)
    stylus.position.set(-14 + 50*focus + 6*sin(t*17),12+15*sin(t*13),-20-liftPen)
    nibAxis.set(-.87, .47+.08*sin(t*8), -.86).normalize()
    stylus.quaternion.setFromUnitVectors(up,nibAxis)
    grip.copy(stylus.position).addScaledVector(nibAxis,96)
    support.set(190,-30,26)
    const reach = smoothstep(work,0,.65)
    // During the reveal, let both paws follow the expanding edges.
    grip.x = lerp(-67,grip.x,unfold)
    support.x = lerp(67,support.x,unfold)
    grip.multiplyScalar(desk.scale.x).applyQuaternion(desk.quaternion).add(desk.position)
    support.multiplyScalar(desk.scale.x).applyQuaternion(desk.quaternion).add(desk.position)
    for (const {side,hand,leg,bend} of this.limbs) {
      const left = side<0
      const greeting = left?smile:cheer
      const salute = ready*(left ? .5+.5*sin(t*3.1) : 0)*(1-smile)*(1-lift)
      const raise = max(.76*lift,greeting)*(1-work)
      const beat = sin(t*13)*greeting
      const wrist = left?grip:support
      const hx = lerp(124+4*breath,left?51:48,fold)
      const hy = lerp(160,left?182:155,fold)+5*breath-19*sleep
      // Keep the elbows by the straps. Open one pad a little wider for a wave.
      const raisedX = lerp(230,208,cheer)+12*beat
      const raisedY = lerp(348,334,cheer)-65*lift+12*beat
      bend(
        side*lerp(183-30*fold+raise*(24+6*beat)+10*salute,left?165:209,work),
        lerp(207+3*breath-16*fold+46*raise+27*salute,left?213+9*focus:180,work),
        lerp(165+18*fold+26*raise+20*salute,left?220:212,work),
        lerp(side*(lerp(hx,raisedX,raise)+17*salute),wrist.x,reach),
        lerp(lerp(hy,raisedY,raise)+76*salute,wrist.y,reach),
        lerp(lerp(202,236,fold)+53*raise+51*salute,wrist.z,reach))
      hand.rotation.set(lerp(-.26*fold, left ? .26 : -.47,reach),
        side*lerp(-2.84*(1-raise),left ? -2.6 : -2.93,work),
        side*lerp(-.62-.6*fold+3.14*raise+beat*.19,-.65,work),'ZXY')
      leg.position.set(side*(100+43*fold),98+9*fold,21+(left?109:121)*fold)
      leg.rotation.set(-.48*fold+.53*lift+ready*side*.31*step-.56*jump,side*(.19+.43*fold),fold*side*.12)
    }
  }
}
