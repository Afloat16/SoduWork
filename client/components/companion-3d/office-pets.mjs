// Hamster rig and workstation. Coordinates are model-local, with the floor at zero.
import * as T from './vendor/three.module.min.mjs'
import { batch, box, cord, joint, loft } from './tianqing/Body.mjs'
import { makeHamsterHead } from './hamster-face.mjs'
import { uniform, limb } from './office-pet-body.mjs'
import { oval, teal } from './office-pet-face.mjs'
import { pointerPitch } from './tianqing/PetMotion.mjs'

const { sin, cos, max, abs } = Math
const { damp, lerp } = T.MathUtils
const ice = 0xeef8ff, dark = 0x334263
function workstation(parent) {
  const desk = joint(parent,0,0,0)
  // Keyboard, screen facing the typist and a separate ceramic cup.
  box(desk,0x303850,[475,24,281],10,[0,0,0])
  box(desk,0x1d263b,[411,13,151],6,[0,15,-10])
  for(let row=0;row<4;row++) {
    for(let key=-5;key<=5;key++) {
      box(desk,0x444e64,[31,5,29],0,[key*36,23,row*36-64],0,0)
    }
  }
  const screen = joint(desk,0,10,118)
  screen.rotation.x=.24
  box(screen,dark,[443,176,22],10,[0,88,0])
  box(screen,0x8ca9be,[416,152,9],4,[0,86,-12])
  oval(screen,0xaec8d7,0,93,13,30,28,4)
  const mug=joint(desk,350,0,12)
  loft(mug,ice,[[0,1,1],[3,83,83],[12,87,87],[12,30,30],[21,48,48],[40,57,57],
    [104,63,63],[107,57,57],[82,52,52]],{steps:32})
  oval(mug,0x5a302a,0,100,0,58,6,58)
  cord(mug,ice,11,[[53,84,0],[88,82,0],[92,46,0],[52,32,0]])
  loft(mug,0x44b5c1,[[41,58,58],[52,60,60]],{steps:32})
  return desk
}

function report(body) {
  const page = joint(body,0,0)
  box(page,ice,[143,181,12],6,[0,0,0])
  box(page,teal,[143,37,14],7,[0,71,0])
  for(let i=0;i<2;i++) box(page,0xb1cce3,[96-i*23,11,8],3,[-i*12,30-i*21,6])
  cord(page,0x08ab82,9,[[-29,-30,10],[-8,-51,11],[30,-16,11]])
  return page
}

export class Hamster {
  constructor({ compact=false }={}) {
    this.kind='office-hamster'
    const root=this.object3D=new T.Group()
    root.userData.compact=compact
    root.scale.setScalar(.002)
    const body=this.body=joint(root,0,0)
    uniform(body)
    const {head,attachFace}=makeHamsterHead(body)
    this.head=head
    this.limbs=[-1,1].map(s=>limb(body,s))
    this.desk=workstation(root)
    this.page=report(body)
    const material = new T.MeshStandardMaterial({vertexColors:true,roughness:.78,side:T.DoubleSide})
    batch(root,material)
    for (const {arm} of this.limbs) {
      arm.material=material
      body.add(arm)
    }
    this.express=attachFace()
    this.time=this.think=this.listen=0
    this.blinkIn=2.6
    this.update(0)
  }

  update(dt,{state='idle',lookX=0,lookY=0,sleep=0,sit=0,wave=0,cheer=0,tap=0,lift=0,mouth=0}={}) {
    this.time+=dt
    const t=this.time
    const work=this.think=damp(this.think,Number(state==='thinking'),8,dt)
    const ready=this.listen=damp(this.listen,Number(state==='listening'),6,dt)
    const smile=max(tap,cheer,wave)
    const sitPose=sit*(1-work)
    const step=sin(t*5.1), breath=sin(t*2.7)
    const type=sin(t*16)
    const focus=cos(t*2.1)
    const jump=cheer*abs(sin(t*6))
    const y=lerp(lookY,-.83,work)*(1-sleep), x=lerp(lookX,.52*focus,work)*(1-sleep)
    this.blinkIn-=dt
    if(this.blinkIn<-.18) this.blinkIn=2.4+Math.random()*2
    const blink=max(sleep,cheer,1-abs(this.blinkIn+.09)/.09)
    this.express(t,x,y,blink,smile,mouth,work,sleep)

    const settle=sitPose*(1-sitPose)*4
    const fold=sitPose+.38*work
    const ease=fold*(.93+.07*breath)
    // Once seated, the hamster props a cheek on one paw. Let the paw
    // relax back into the lap on sleep or when following a wide gaze.
    const cradle=sitPose*sitPose*(1-sleep)*(1-.46*abs(x))
    const turn=-.18*fold-.35*work
    // Lower the pelvis first, shift weight and soften the shoulders as the
    // paws come to rest. The lower belly keeps contact with the floor.
    this.body.position.set(40*work+7*ready*step+fold*9,
      9-25*fold+46*lift+68*jump+ready*max(0,-step)*8,0)
    this.body.scale.set(1+.073*fold,1-.192*fold-.025*settle,1+.053*fold)
    this.body.rotation.y=turn+.08*x*(1-work)+.017*sin(t)*(1-work)
    this.head.scale.set(1-.041*ease,1+.165*fold,1)
    this.head.position.set(-6*ease-14*cradle,
      691+4*breath-4*sleep+12*ease+work*2*type,37+9*fold+6*sleep)
    const follow = (1-work)*(1-sleep)
    this.head.rotation.set(damp(this.head.rotation.x,-.142*y-pointerPitch(lookY, follow, .085)+.265*sleep+.015*breath+.087*settle+.026*ease,11,dt),
      damp(this.head.rotation.y,.244*x+.13*follow*lookX+.024*sin(t*1.6)-.3*turn+.035*ease,10,dt),
      damp(this.head.rotation.z,.032*ready*step-.102*sleep+.084*smile+.079*lift+work*.026*focus
        +ease*.048+.094*cradle+fold*.025*breath,8,dt))

    const desk=this.desk
    desk.visible=work>.015
    desk.scale.setScalar(max(.001,work))
    desk.position.set(-105,70,334)
    desk.rotation.y=-.53
    for(const {side,hand,leg,hip,bend} of this.limbs) {
      const left=side<0
      const greeting=left?smile:cheer
      const salute=ready*(left?.5+.5*sin(t*3.1):0)*(1-smile)
      const sign=left?wave:0
      const liftHand=max(.76*lift,greeting)
      const raise=liftHand*(1-work)
      const beat=sin(t*13)*greeting
      const shoulder=264
      const shoulderY=311+3*breath
      const baseX=shoulder+12+5*breath
      const prop=left?cradle:0
      const elbowX=lerp(shoulder,225,sitPose)+prop*24
      const handX=lerp(baseX,left?59:75,sitPose)+prop*144
      const handY=lerp(207,left?189:155,sitPose)+5*breath+prop*(321+6*breath)

      const workElbow=234
      const workHeight=263+side*10*type
      const tipX=119+11*sin(6*t+side)
      const tipY=149+27*(1+side*type)
      const tipZ=327+11*cos(4*t+side)
      bend(
        side*lerp(elbowX+raise*(84+15*beat)+12*salute,workElbow,work),
        lerp(shoulderY-33*sitPose+prop*40+138*raise+39*salute,workHeight,work),
        lerp(91+70*sitPose+prop*43+33*raise+30*salute,183,work),
        side*lerp(lerp(handX,333+35*beat,raise)+22*salute,tipX,work),
        lerp(lerp(handY,573-84*lift+17*beat,raise)+118*salute,tipY,work),
        lerp(lerp(88,236,sitPose)+prop*8+164*raise+107*salute,tipZ,work))
      hand.rotation.set(lerp(-.34*sitPose,-.35,work), -side*.27*sitPose,
        side*lerp(-.18-1.03*sitPose-1.75*prop+.48*raise+beat*.16,-.06,work))
      hip.visible=sitPose>.01
      hip.scale.setScalar(max(.01,sitPose))
      hip.position.set(side*176,107,100)
      leg.position.set(side*(160+8*fold),39+25*fold,85+(left?128:142)*fold)
      leg.rotation.set(-.43*fold+.48*lift+ready*side*.22*step-.46*jump,side*(.37+.13*fold),side*.06)
      if(left) {
        this.page.visible=sign>.035
        this.page.scale.setScalar(max(.001,sign))
        this.page.position.copy(hand.position)
        this.page.position.y+=68
        this.page.position.z+=42
        this.page.rotation.z=.22+.08*sin(t*4)
      }
    }
  }
}
