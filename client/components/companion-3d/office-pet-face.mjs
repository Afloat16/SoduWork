// Rounded cheek profile, graduated coat markings and independent eyelids.
import { Color, MathUtils, SphereGeometry } from './vendor/three.module.min.mjs'
import { joint, piece, loft, cord } from './tianqing/Body.mjs'
import { profile } from './tianqing/Surface.mjs'

const { abs, sin, cos, PI, max } = Math
const { smoothstep } = MathUtils
const ink = 0x392031
export const silver = 0x919bad, graphite = 0x455168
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
  const rows = [[-218,1,1],[-201,107,100],[-162,211,176],[-110,272,212],
    [-44,294,227],[20,284,218],[96,250,190],[165,183,149],[211,108,95],[227,2,1]]
  const n = head.userData.compact ? 34 : 62
  const mesh = loft(head, silver,
    Array.from({length:n+1}, (_,i) => profile(rows, i / n)), {steps:96})
  const {color, position:pos} = mesh.geometry.attributes
  const light = new Color(0xfff2dd), blush = new Color(0xffa599)
  const tint = new Color(), ash = new Color(0x636b83)
  for (let i = 0; i < pos.count; i++) {
    const x = abs(pos.getX(i)), y = pos.getY(i), z = pos.getZ(i)
    const height = -51 + 36*Math.exp(-(x*x)/3900) - 18*Math.exp(-(((x-108)/50)**2))
    const front = smoothstep(z, 18, 125)
    const cheek = Math.exp(-(((x-176)/52)**2 + ((y+70)/31)**2))
    const socket = Math.exp(-(((x-107)/73)**2 + ((y+17)/64)**2))
    tint.set(silver).lerp(ash, socket * front + .15*(1-smoothstep(y, -66, 171)))
    tint.lerp(light, front * (1-smoothstep(y, height - 21, height + 16)))
    tint.lerp(blush, .69 * cheek * front)
    color.setXYZ(i,tint.r,tint.g,tint.b)
  }
}

function eye(head, side) {
  const socket = joint(head,side*108,-17,207)
  socket.scale.set(1.06,1.06,1)
  socket.rotation.y = .29*side
  const white = joint(socket,0,0)
  const iris = joint(white,0,-2)
  oval(white,ink,0,2,0,50,55,17,20)
  oval(white,0xffefd8,0,-2,1,47,50,20,20)
  oval(iris,0x774332,0,-1,11,42,43,21,20)
  oval(iris,0x221622,0,4,18,35,37,19,20)
  oval(iris,0xffffff,-13,17,36,12,12,5)
  oval(iris,0xffdfb6,13,-20,29,5,5,3)
  const lid = joint(socket,0,-4,15)
  cord(lid,ink,5.6,[[-42,4,0],[-18,-8,4],[3,-10,6],[24,-7,4],[41,6,0]])
  const brow = joint(socket,0,76,-14)
  cord(brow,graphite,6.1,[[-26,-4,0],[-12,5,3],[3,9,4],[17,6,3],[26,0,0]])
  return (x,y,blink,smile,work) => {
    white.scale.y = max(.02,1-blink)
    white.visible = blink < .8
    lid.visible = !white.visible
    lid.rotation.z = smile * PI
    iris.position.set(6*x-side*4,-2+5*y-work,0)
    brow.position.y = 78 + 6*smile - 3*work
    brow.rotation.z = side * (.05 + .10*work - .14*smile)
  }
}

// Taper the whiskers into the muzzle rather than ending in open tube caps.
function whiskers(head, side) {
  for (const k of [-1,1]) {
    loft(head,0xffecd2,Array.from({length:11}, (_,i) => [i,1,1]), {
      steps:6,
      shape(p,a,i) {
        const u = i/10, r = 4.1 - 3.8*u
        p[0] = side*(78+230*u)
        p[1] = -98 + 24*u - 9*u*u + k*(9+11*u) + r*cos(a)
        p[2] = 231-34*u-98*u*u + r*sin(a)
      }
    })
  }
}

export function makeOtterHead(parent) {
  const head = joint(parent,0,614,42)
  const face = joint(head,0,0)
  cheeks(face)
  const ears = [], eyes = []
  for (const side of [-1,1]) {
    const ear = joint(head,side*207,146,6)
    ear.scale.setScalar(1.09)
    ear.rotation.y = side*.41
    oval(ear,graphite,0,0,0,64,65,49,24)
    oval(ear,0xffaaa1,0,1,24,45,45,33,22)
    ears.push(ear)
    eyes.push(eye(head,side))
    oval(head,0xfff5e6,side*38,-70,221,61,40,37,22)
    whiskers(head,side)
  }
  // Three overlapping tapered locks share the colour of the crown.
  for (let i=0;i<3;i++) {
    const x = -49 + i*33, h = i===1 ? 30 : 23
    const lock = [[189,26,46,42,.91,x], [214,29,40,35,1,x],
      [222+h*.6,23,28,21,1.03,x+13],[222+h,11,15,18,1,x+31],
      [222+h+4,1,1,14,1,x+45]]
    loft(head,silver,Array.from({length:11},(_,j) => profile(lock,j/10)),{steps:24})
  }
  loft(head,0x291c27,Array.from({length:16},(_,i) => profile([
    [-65,1,1,255],[-61,18,12,256],[-46,37,21,257],[-34,39,22,257],
    [-21,29,17,255],[-17,1,1,253]],i/15)),{steps:38})
  oval(head,0xbfa5a2,-11,-29,277,11,5,3)
  cord(head,ink,2.6,[[0,-57,255],[0,-75,253],[0,-91,246]])
  for (const side of [-1,1]) {
    cord(head,ink,3.3,[[0,-88,247],[side*18,-99,243],[side*37,-102,243],[side*56,-94,248]])
  }
  const mouth = joint(head,0,-96,232)
  oval(mouth,0x5b2330,0,-10,0,43,35,22,20)
  oval(mouth,0xff8b88,0,-23,15,30,16,12,18)
  return { head, face, express(t,x,y,blink,smile,talk,work,sleep) {
    for(const eye of eyes) eye(x,y,blink,smile,work)
    for(const [i,ear] of ears.entries()) ear.rotation.z = (i ? 1 : -1)*(-.08+.35*sleep+.1*sin(t*3+i)+.23*smile)
    mouth.scale.y = .12 + .5*smile + .36*talk + .47*(1-sleep)*(1-.38*work)
    mouth.position.y = -93 - 12*mouth.scale.y
    mouth.visible = sleep<.85 || smile+talk>.08
  } }
}
