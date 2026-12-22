import * as T from './vendor/three.module.min.mjs'
import { joint, tint } from './panda-forms.mjs'

const { PI, sin, cos, sqrt, max, abs } = Math
const cream = 0xfff5e8, cocoa = 0x35191f
const cheek = y => {
  const v = y / 213
  return 277 * (1 - .16*v + .15*v*v + .105*v**4)
}
const depth = (x, y) => 235 * sqrt(max(0, 1 - (x / cheek(y))**2 - (y / 213)**2))

// The rim turns inward into a recessed velvet cup and closes at the back.
// A rounded triangular contour keeps a clear silhouette at desktop scale.
function ear(head, side, build) {
  const pivot = joint(head, side * 193, 115, 0)
  pivot.rotation.y = side * 0.21
  const edge = new T.CatmullRomCurve3([
    [106, -101], [100, -17], [91, 104], [59, 132],
    [-8, 117], [-112, 30], [-113, -25], [-32, -91]
  ].map(([x, y]) => new T.Vector3(side*x, y, 0)), true)
  const shell = [
    [0.01, 12, 0x7e3022], [0.44, 25, 0x913825], [0.54, 57, 0xe29a70],
    [0.62, 77, cream], [0.78, 82, cream], [0.95, 60, cream],
    [1, 28, 0xffedda], [0.94, -16, 0xffecd8], [0.7, -58, 0xf4671c], [0.01, -75, 0xdc430c]
  ]
  build(pivot, ({ rings, oval }) => {
    rings(20, shell.length - 1, t => {
      const k = t * (shell.length - 1), i = Math.min(shell.length - 2, Math.floor(k))
      const [r, z, color] = shell[i], [r2, z2, color2] = shell[i+1]
      const scale = r + (r2-r) * (k-i)
      const shade = tint(color, color2, k-i)
      return a => {
        const p = edge.getPoint(side > 0 ? a/(2*PI) : 1-a/(2*PI))
        return [p.x * scale, p.y * scale, z + (z2-z)*(k-i), shade]
      }
    })
    for (let i = 0; i < 3; i++) {
      oval(cream, side*(20+10*i), 9-7*i, 64, 9, 27, 10, -side*(0.12 + i*0.36), 8)
    }
  }, true)
  return pivot
}

export function pandaFace(body, build) {
  const head = joint(body, 0, 735, 12)
  const ears = [-1, 1].map(side => ear(head, side, build))
  build(head, ({ rings, oval, stroke }) => {
    rings(44, 28, t => {
      const y = 213*cos(PI*t), r = sin(PI*t)
      const color = tint(0xff8e26, 0xcb330b, t)
      return a => [cheek(y)*r*sin(a), y, 235*r*cos(a), color]
    })
    for (const side of [-1, 1]) {
      // Wrap the cream crescent around the cheek, following the curved skull.
      rings(30, 9, r => a => {
        const v = r*sin(a), y = -86 + 102*v
        const x = side*(156 + 56*(1-v*v) + 12*v) + (44+12*v)*r*cos(a)
        return [x, y, depth(x,y) + 10 - 13*r**7, tint(cream, 0xf99c68, .55*r**7)]
      })
      oval(cream, side*68, 78, depth(68, 78)+3, 23, 17, 14, side*0.39, 12)
    }
    // Raised snout narrows towards the nose, with a fuller lower jaw.
    rings(36, 14, r => a => {
      const v = r*sin(a), y = -94 + 108*v
      const x = (125 - 29*v - 9*sin(4*v))*r*cos(a)
      return [x, y, depth(x,y) + 54*(1-r**4) + 1, tint(cream, 0xffb18b, .3*r**7)]
    })
    stroke(cocoa, 2.8, [[0,-28,289], [0,-49,292], [0,-66,289]])
    for (const side of [-1,1]) {
      oval(0xfff9ed, side*26, -48, 267, 40, 27, 22, side*0.09, 16)
      stroke(cocoa, 4, [[0,-62,289], [side*18,-72,284], [side*42,-74,277], [side*59,-64,268]])
    }
    oval(cocoa, 0, -30, 285, 29, 20, 19, 0, 16)
    oval(0xffdcc7, -9, -23, 302, 7, 3, 2)
  }, true)

  const eyes = [], lids = joint(head, 0, -22), mouth = joint(head, 0, -68, 0)
  for (const side of [-1, 1]) {
    const eye = joint(head, side*85, -2, depth(85,-2)+5)
    eye.rotation.y = side*0.23
    build(eye, ({ oval }) => {
      oval(cocoa, 0, 0, -6, 30, 33, 16, 0, 16)
      oval(0x883310, 0, -2, 4, 26, 29, 13, 0, 16)
      oval(0x1d0a0a, 0, 3, 9, 24, 25, 13, 0, 16)
      oval(0xffffff, -8, 13, 21, 9, 9, 4)
      oval(0xffe3b6, 10, -7, 20, 4, 4, 3)
    })
    eyes.push(eye)
    build(lids, ({ stroke }) => {
      stroke(cocoa, 6.2, [[side*52, 14, 235], [side*85, 2, 230], [side*120, 16, 215]])
    })
  }
  build(mouth, ({ form, oval }) => {
    form([[5,1,1,282], [-3,50,11,274], [-26,47,18,260],
      [-55,30,16,233], [-65,1,1,225]], 0x50121a, 24, 12)
    oval(0xf96567, 0, -43, 257, 33, 15, 10, 0, 16)
  })

  const ring = new T.CatmullRomCurve3(Array.from({ length: 16 }, (_, k) => {
    const a = k*PI/8
    return new T.Vector3(104*cos(a), 104*sin(a), 0)
  }), true)
  const halo = new T.Mesh(new T.TubeGeometry(ring, 40, 7, 6, true),
    new T.MeshStandardMaterial({ color: 0xffd87a, emissive: 0xffcd53, emissiveIntensity: 0.65 }))
  halo.rotation.x = 1.38
  head.add(halo)
  return { head, eyes, lids, mouth, ears, halo }
}
