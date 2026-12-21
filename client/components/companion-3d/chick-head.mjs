import { group, round } from './chick-shapes.mjs'
import { profile } from './tianqing/Surface.mjs'

const { PI, cos, sin, hypot, max } = Math
const ink = 0x14111e

// Blunt, overlapping sections. Keep the tips wide up to the cut, then close
// them on the underside. Each guide is [centre X/Y/Z, half width, depth].
const locks = [
  [[8, 219, -40, 1, 1], [96, 203, -91, 46, 77], [212, 145, -95, 52, 99],
    [263, 86, -113, 42, 102], [284, 32, -114, 44, 97], [292, 3, -114, 44, 83], [298, -4, -113, 1, 1]],
  [[0, 236, 4, 1, 1], [78, 218, 21, 48, 78], [192, 163, 38, 56, 96],
    [247, 93, 40, 49, 98], [271, 21, 28, 51, 97], [281, -25, 23, 46, 86], [281, -32, 21, 1, 1]],
  [[0, 239, 49, 1, 1], [83, 216, 86, 52, 75], [173, 151, 126, 50, 68],
    [210, 88, 140, 49, 63], [230, 26, 144, 50, 62], [232, -28, 146, 46, 57], [231, -33, 141, 1, 1]],
  [[0, 209, 85, 1, 1], [62, 213, 133, 48, 59], [112, 158, 182, 55, 54],
    [141, 105, 203, 54, 50], [154, 65, 212, 51, 49], [165, 10, 217, 46, 42], [168, 4, 217, 1, 1]],
  [[0, 186, 135, 1, 1], [35, 208, 172, 35, 33], [75, 174, 211, 43, 34],
    [96, 130, 230, 41, 33], [108, 97, 241, 36, 37], [115, 56, 252, 33, 33], [118, 52, 251, 1, 1]]
]

function layers(parent, forms) {
  const { loft, oval } = forms
  const hair = group(parent)
  oval(hair, 0x6d6878, 0, 85, -10, 268, 143, 193)
  oval(hair, 0x23222d, 0, 154, 73, 178, 46, 122)
  for (const side of [-1, 1]) {
    for (const [i, points] of locks.entries()) {
      const tint = [0xbdbacb, 0xc8c6d7, 0xd3d0de, 0xd9d6e2, 0xd4d1df][i]
      const sweep = side < 0 ? [8, 0, -12, -28, -42][i] : [0, 0, 6, 14, 8][i]
      loft(hair, tint, 18, 12, t => {
        const [px, py, pz, w, d] = profile(points, t)
        const at = Math.min(t, 0.75)
        const [ax, ay] = profile(points, max(0, at - 0.005))
        const [bx, by] = profile(points, at + 0.005)
        const dx = side * (bx - ax), dy = by - ay
        const r = hypot(dx, dy) || 1
        const curl = side < 0 && i === 4 ? 10 * t*t : 0
        return a => {
          const shift = w * round(sin(a), 0.54)
          const gloss = 0.47 * max(0, cos(2*a-side)) ** 4 * sin(PI*t) ** 2
          const shade = (0.65 + 0.35 * cos(a) + gloss) * (1 - 0.36 * t ** 6)
          const tip = 0.55 * side * shift * t**4
          return [side * px - shift * dy/r + curl, py + shift * dx/r + sweep*t*t - tip, pz + d * round(cos(a), 0.69), shade]
        }
      })
    }
  }
  // The back of the bob also covers the nape as the head turns.
  for (const side of [-1, 0, 1]) {
    loft(hair, 0xbab6cd, 14, 12, t => {
      const [y, z, w, d] = profile([[232,-42,1,1], [218,-130,79,66],
        [163,-203,93,62], [47,-222,92,58], [-52,-221,91,53], [-56,-219,1,1]], t)
      const x = side * Math.min(w * 1.6, 145)
      return a => [x + w*round(sin(a),0.62), y + side*side*t*16,
        z + side*side*31 + d*round(cos(a),0.78), 0.59 - 0.46 * cos(a)]
    })
  }
  return hair
}

export function chickHead(parent, shapes) {
  const { oval, form, line } = shapes
  const head = group(parent, 0, 700)
  const contour = [
    [220, 1, 1, 0, 0.6], [180, 171, 145, 0, 0.55], [103, 231, 192, 0, 0.79],
    [13, 259, 215, 0, 1], [-87, 265, 212, 4, 1], [-158, 240, 187, 5, 1],
    [-203, 156, 138, 3, 0.79], [-220, 1, 1, 0, 0.64]
  ]
  form(head, 0xffdb41, contour, { power: 0.85, steps: 24, segments: 42 })
  const hair = layers(head, shapes)
  const eyes = []
  for (const side of [-1, 1]) {
    // Follow the head profile so the blush stays attached at oblique angles.
    shapes.loft(head, 0xf52a24, 10, 16, t => {
      const [y, w, d, z] = profile(contour, 0.579 - 0.11 * cos(t * PI))
      return a => {
        const angle = side * 0.74 + 0.385 * sin(t * PI) * sin(a)
        const gap = 2 + (1 + cos(a)) * 4 * sin(t * PI)
        return [(w + gap) * round(sin(angle), 0.85), y, z + (d + gap) * round(cos(angle), 0.85)]
      }
    })
    const socket = group(head, side * 74, 4, 208)
    socket.rotation.y = side * 0.14
    const eye = group(socket)
    oval(eye, ink, 0, 0, 1, 81, 83, 28)
    oval(eye, 0xfffcff, 0, 1, 9, 71, 73, 25)
    const iris = group(eye)
    oval(iris, ink, 0, 0, 0, 23, 25, 9)
    oval(iris, 0xffffff, -7, 9, 8, 5.8, 6, 2.5)
    const arc = line(socket, ink, 7, [[-54,-6,28], [-25,10,30], [0,14,31], [25,10,30], [54,-6,28]])
    eyes.push({ eye, iris, arc, side })
  }
  const beak = group(head, 0, -94, 214)
  const inside = oval(beak, 0x591a16, 0, -10, 38, 69, 11, 52)
  const upper = form(beak, 0xff9d1d, [
    [44, 1, 1, 25], [40, 35, 32, 28], [20, 63, 55, 31],
    [-1, 74, 65, 35], [-7, 66, 59, 34], [-8, 1, 1, 34]
  ], { steps: 12, segments: 24 })
  const lower = group(beak, 0, -14)
  const chin = oval(lower, 0xff9021, 0, -6, 31, 67, 27, 57)
  const tongue = oval(lower, 0xff7260, 0, 8, 75, 36, 8, 16)
  // Raise the corners slightly. Clone the shared sphere before reshaping it.
  for (const node of [upper, inside, chin]) {
    if (node !== upper) node.geometry = node.geometry.clone()
    const a = node.geometry.attributes.position
    for (let i = 0; i < a.count; i++) {
      const u = a.getX(i) * node.scale.x / 73
      a.setY(i, a.getY(i) + 14 * u*u / node.scale.y)
    }
    node.geometry.computeVertexNormals()
  }
  function express(x, y, blink, jaw, happy) {
    for (const {eye, iris, arc, side} of eyes) {
      eye.visible = blink < 0.92
      eye.scale.y = max(0.06, 1 - blink)
      arc.visible = !eye.visible
      arc.rotation.z = happy ? 0 : PI
      const u = x * 29 - 4 * side, v = y * 26
      iris.position.set(u, v, 33 - (u * u + v * v) / 355)
    }
    lower.position.y = -13 - jaw * 19
    inside.position.y = -13 - jaw * 4
    inside.scale.y = 14 + 5 * jaw
    tongue.visible = jaw > 0.4
    lower.rotation.x = jaw * 0.1
    upper.position.y = 5 * jaw
    beak.scale.x = 1 + 0.11 * happy
  }
  return { head, hair, express }
}
