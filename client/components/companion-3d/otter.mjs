// All distances are local to the torso. Y is up, +Z is the front of the coat.
import * as T from './vendor/three.module.min.mjs'
import { batch, box, cord, joint, loft } from './tianqing/Body.mjs'
import { profile } from './tianqing/Surface.mjs'
import { makeOtterHead, oval, graphite, silver, teal } from './office-pet-face.mjs'
import { otterArm } from './pet-arm.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'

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
    [446,177,158,1], [499,124,119,0], [531,58,58,0], [538,1,1,0]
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
      .multiplyScalar(1 - 0.31*smoothstep(y, 402, 507) - 0.11*(1-smoothstep(y, 37, 117)))
    color.setXYZ(i, tint.r, tint.g, tint.b)
  }
}

// A single tapered sweep, including the round tip. The bands are painted in
// arc space so they follow the coat, even on the outside of the bend.
function taperedTail(body) {
  const tail = joint(body, -100, 135, -138)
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
    cord(body,teal,20,[[s*20,421,-149],[s*120,465,-116],[s*152,493,12],[s*125,437,134],
      [s*108,353,182],[s*159,297,160],[s*210,246,54],[s*195,240,-81],[s*20,256,-140]])
    const buckle = joint(body,s*115,403,158)
    buckle.rotation.set(-.51,.45*s,-.2*s,'YXZ')
    box(buckle,pine,[52,23,41],10,[0,0,0])
    box(buckle,mint,[38,8,9],4,[0,0,20])
  }
  oval(body,pine,0,326,216,52,52,20,22)
  oval(body,mint,0,326,233,41,41,12,22)
  oval(body,0x20b3ae,0,326,241,25,25,8,18)
}

function hindPaw(body, side) {
  const leg = joint(body,side*112,116)
  oval(leg, silver,0,-29,0,80,78,89,27)
  oval(leg, graphite,0,-75,38,73,38,85,25)
  for (let i=-1;i<=1;i++) oval(leg,graphite,i*35,-76,95-abs(i)*7,25,30,35,16)
  return leg
}

// Local -Z carries paper, +Z is the outside of the folio. Keep the stylus,
// gripping paw and supporting paw in this single moving frame.
function clipboard(body) {
  const desk = joint(body,24,293,374)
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
  loft(stylus,0xff9f27,[[24,10,10],[26,12,12],[204,12,12],[213,9,9],[216,1,1]],{steps:32})
  loft(stylus,0xffedba,[[175,12.5,12.5],[191,12.5,12.5]],{steps:28})
  return { desk, stylus }
}

export class Otter {
  constructor({compact=false}={}) {
    this.kind = 'soduwork-signature'
    const root = this.object3D = new T.Group()
    root.userData.compact = compact
    root.scale.setScalar(.002)
    const body = this.body = joint(root,12,9)
    coat(body)
    backpack(body)
    this.tail = taperedTail(body)
    Object.assign(this,makeOtterHead(body),clipboard(body))
    this.limbs = [-1,1].map(side => ({ side, leg: hindPaw(body,side), ...otterArm(body,side) }))
    const material = new T.MeshStandardMaterial({vertexColors:true,roughness:.75,side:T.DoubleSide})
    batch(root,material)
    for (const {arm} of this.limbs) {
      arm.material = material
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
    const turn = .11+.23*fold+.17*work
    const y = lerp(lookY,-.86,work)*(1-sleep)
    const x = lerp(lookX,-.22+.28*focus,work)*(1-sleep)
    this.blinkIn -= dt
    if (this.blinkIn<-.18) this.blinkIn = 2.4+Math.random()*2
    const blink = max(sleep,cheer,1-abs(this.blinkIn+.09)/.09)
    this.express(t,x,y,blink,smile,mouth,work,sleep)

    this.body.position.set(12 - 18*work + 7*ready*step + 9*fold,
      9-22*fold + 46*lift + 68*jump + 8*ready*max(0,-step),0)
    this.body.scale.set(1+.073*fold,1-.114*fold-.025*settle,1+.053*fold)
    this.body.rotation.y = turn+.08*x*(1-work)+.017*sin(t)*(1-work)
    this.head.scale.set(1-.041*ease,1+.056*fold,1)
    this.head.position.set(11*ease,694+5*breath-24*sleep-28*ease+work*3*sin(t*13),24+19*fold+38*sleep)
    const follow = (1-work)*(1-sleep)
    this.head.rotation.set(damp(this.head.rotation.x,-.18*y-pointerPitch(lookY, follow, .065)+.31*sleep+.018*breath+.16*settle+.05*ease+.20*work,11,dt),
      damp(this.head.rotation.y,.32*x+.07*follow*lookX+.038*sin(t*1.6)-.47*turn+.04*ease,10,dt),
      damp(this.head.rotation.z,.076*ready*step-.17*sleep+.14*smile+.13*lift+work*.04*focus
        -.12*ease+fold*.025*breath,8,dt))
    this.tail.rotation.set(-.35*fold,.52*fold,
      -.05+.17*sin(t*3.6)*(1-.84*fold)+.18*smile+.24*lift+.75*fold)

    const {desk, stylus, nibAxis, grip, support} = this
    const unfold = smoothstep(work,.21,.97)
    desk.visible = unfold>.015
    desk.scale.setScalar(max(.001,unfold))
    desk.position.y = 281+7*focus
    desk.rotation.set(1.06+.027*focus,-.08,-.08+.03*breath,'YXZ')
    // Lift between short strokes. The point stays on the paper when writing.
    const liftPen = 18*smoothstep(sin(t*4.2),.53,.99)
    stylus.position.set(-14 + 50*focus + 6*sin(t*17),12+15*sin(t*13),-20-liftPen)
    nibAxis.set(-.79, .26+.095*sin(t*8), -.67).normalize()
    stylus.quaternion.setFromUnitVectors(up,nibAxis)
    grip.copy(stylus.position).addScaledVector(nibAxis,117)
    support.set(209,-35,35)
    const reach = smoothstep(work,0,.65)
    // During the reveal, let both paws follow the expanding edges.
    grip.x = lerp(-67,grip.x,unfold)
    support.x = lerp(67,support.x,unfold)
    grip.applyQuaternion(desk.quaternion).add(desk.position)
    support.applyQuaternion(desk.quaternion).add(desk.position)
    for (const {side,hand,leg,bend} of this.limbs) {
      const left = side<0
      const greeting = left?smile:cheer
      const salute = ready*(left ? .5+.5*sin(t*3.1) : 0)*(1-smile)
      const raise = max(.76*lift,greeting)*(1-work)
      const beat = sin(t*13)*greeting
      const wrist = left?grip:support
      const hx = lerp(225+5*breath,left?51:43,fold)
      const hy = lerp(207,left?249:210,fold)+5*breath
      bend(
        side*lerp(lerp(213,198,fold)+raise*(84+15*beat)+12*salute,left?211:253,work),
        lerp(311+3*breath-15*fold+138*raise+39*salute,left?353+12*focus:251,work),
        lerp(91+70*fold+33*raise+30*salute,left?216:185,work),
        lerp(side*(lerp(hx,333+35*beat,raise)+22*salute),wrist.x,reach),
        lerp(lerp(hy,573-84*lift+17*beat,raise)+118*salute,wrist.y,reach),
        lerp(lerp(88,242,fold)+164*raise+107*salute,wrist.z,reach))
      hand.rotation.set(lerp(-.34*fold,left ? .32 : -1.3,reach),-side*.27*fold,
        side*lerp(-.18-1.03*fold+.48*raise+beat*.16,-.65,work))
      leg.position.set(side*(112+32*fold),116+4*fold,7+(left?120:132)*fold)
      leg.rotation.set(-.48*fold+.53*lift+ready*side*.31*step-.56*jump,side*(.19+.43*fold),fold*side*.12)
    }
  }
}
