// Rounded cheek profile, graduated coat markings and independent eyelids.
import { Color, MathUtils, SphereGeometry } from './vendor/three.module.min.mjs'
import { joint, piece, loft, cord } from './tianqing/Body.mjs'
import { profile } from './tianqing/Surface.mjs'

const { abs, sin, cos, PI, max } = Math
const { smoothstep } = MathUtils
const ink = 0x392031
export const silver = 0x9495a4, graphite = 0x46465c
export const teal = 0x16baa9

export function oval(g, color, x, y, z, w, h, d, detail = 14) {
  const n = g.userData.compact ? Math.max(8, Math.round(detail * .7)) : detail + 4
  const sphere = new SphereGeometry(1, n, Math.ceil(n * .72))
  const mesh = piece(g, sphere, color)
  mesh.position.set(x, y, z)
  mesh.scale.set(w, h, d)
  return mesh
}

function cheeks(head) {
  const rows = [[-207,1,1],[-194,90,91],[-159,197,158],[-112,258,191],[-44,288,209],
       [8,281,209],[82,252,198],[169,182,155],[217,103,97],[232,2,1]]
  const n = head.userData.compact ? 31 : 60
  const mesh = loft(head, silver,
    Array.from({length:n+1}, (_,i) => profile(rows, i / n)), {steps:92})
  const {color, position:pos} = mesh.geometry.attributes
  const light = new Color(0xfff7ee)
  const blush = new Color(0xf98e9b)
  const tint = new Color()
  for (let i = 0; i < pos.count; i++) {
    const x = abs(pos.getX(i)), y = pos.getY(i), z = pos.getZ(i)
    const height = -43 + 19*cos(x*.036)
    const front = smoothstep(z, 22, 143)
    const cheek = Math.exp(-(((x-180)/47)**2 + ((y+48)/32)**2))
    tint.fromBufferAttribute(color,i)
    tint.lerp(light, front * (1-smoothstep(y, height - 24, height + 6)))
    tint.lerp(blush, .57 * cheek * front)
    color.setXYZ(i,tint.r,tint.g,tint.b)
  }
}

function eye(head, side) {
  const socket = joint(head,side*103,14,193)
  socket.rotation.y = .26*side
  const white = joint(socket,0,0,0)
  const iris = joint(white,0,-2,0)
  oval(white,ink,0,1,0,46,53,16,22)
  oval(white,0xfffdf8,0,-2,3,44,48,16,22)
  oval(iris,0x673728,0,-2,17,31,37,12,20)
  oval(iris,0x21182b,0,2,20,27,31,13,20)
  oval(iris,0xffffff,-9,16,33,8,9,3)
  oval(iris,0xffdeb9,12,-13,32,4,4,2)
  const lid = joint(socket,0,-4,15)
  cord(lid,ink,5,[[-42,4,0],[-18,-6,2],[3,-8,3],[24,-5,2],[41,6,0]])
  const brow = joint(socket,0,68,-7)
  oval(brow,graphite,0,0,0,34,8,7)
  return (x,y,blink,smile,work) => {
    white.scale.y = max(.02,1-blink)
    white.visible = blink < .8
    lid.visible = !white.visible
    lid.rotation.z = smile * PI
    iris.position.set(10*x-side*4,-4+10*y-4*work,0)
    brow.position.y = 73 + 9*smile - 5*work
    brow.rotation.z = side * (.08 + .13*work - .18*smile)
  }
}

export function makeOtterHead(parent) {
  const head = joint(parent,0,693,24)
  cheeks(head)
  const ears = [], eyes = []
  for (const side of [-1,1]) {
    const ear = joint(head,side*184,143,-6)
    ear.rotation.y = side*.4
    oval(ear,graphite,0,0,0,61,62,42,28)
    oval(ear,0xd77876,0,0,19,45,46,31,24)
    ears.push(ear)
    eyes.push(eye(head,side))
    oval(head,0xfff8ee,side*39,-60,214,55,34,34,28)
    for (let k=0;k<2;k++) {
      cord(head,0xeeeeee,2.7,[[side*97,-57-13*k,214],[side*205,-45-38*k,190],[side*305,-51-56*k,93]])
    }
  }
  for(let i=0;i<3;i++){
    const lock=oval(head,0x818399,(i-1)*33,221-abs(i-1)*6,9,13,31+i*3,22)
    lock.rotation.z=-.48-i*.12
  }
  for(let i=-2;i<=2;i++) {
    const streak=oval(head,0x61627a,i*25,116-abs(i)*6,179+abs(i)*2,5,27-abs(i)*5,5)
    streak.rotation.set(-.43,0,-.24*i)
  }
  oval(head,0x272431,0,-28,247,46,30,23,26)
  oval(head,0x827383,-13,-17,267,12,5,2)
  const mouth = joint(head,0,-88,197)
  oval(mouth,0x632632,0,-10,0,61,41,20,22)
  oval(mouth,0xff8886,0,-25,13,42,21,11,18)
  for(const side of [-1,1]) oval(mouth,0xfffdf7,side*11,17,15,12,13,7)
  return { head, express(t,x,y,blink,smile,talk,work,sleep) {
    for(const eye of eyes) eye(x,y,blink,smile,work)
    for(const [i,ear] of ears.entries()) ear.rotation.z = (i ? 1 : -1)*(-.08+.35*sleep+.1*sin(t*3+i)+.23*smile)
    mouth.scale.y = .09 + .53*smile + .37*talk + .43*(1-sleep)*(1-.45*work)
    mouth.position.y = -85 - 20*mouth.scale.y
    mouth.visible = sleep<.85 || smile+talk>.08
  } }
}
