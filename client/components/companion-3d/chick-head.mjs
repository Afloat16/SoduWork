import { group, kit, round } from './chick-shapes.mjs'
import { profile } from './tianqing/Surface.mjs'

const { PI, cos, sin, max } = Math
const { down, blue, cream, orange, ink } = kit

// The three feathers share a root under the crown. Each ring is specified
// by its height, lateral sweep, setback, half-width and depth.
function feathers(head, { loft }) {
  const crest = group(head, 0, 159, -9)
  const plumes = [
    [0xff7022, [[85,-107,-40,1,1], [77,-103,-26,21,25], [53,-90,-9,36,40],
      [20,-62,0,47,51], [-12,-28,0,45,46], [-27,-18,0,1,1]]],
    [0xf4471e, [[105,113,-59,1,1], [95,113,-45,23,31], [66,100,-27,42,46],
      [32,75,-17,58,59], [-5,36,-8,56,58], [-22,26,0,1,1]]],
    [0xff571c, [[137,22,-42,1,1], [129,16,-28,24,34], [106,6,-7,42,50],
      [69,-7,17,54,59], [25,-12,29,60,57], [-16,-5,34,46,38], [-26,0,26,1,1]]]
  ]
  for (const [color, rings] of plumes) {
    loft(crest, color, 14, 16, t => {
      const [y, x, z, w, d] = profile(rings, t)
      return a => [x + w*sin(a), y, z + d*cos(a), 1.14 - 0.52*t*t]
    })
  }
  return crest
}

function headband(head, { form, print }) {
  const band = group(head)
  const shape = { power: 0.89, steps: 12, segments: 36 }
  form(band, blue, [
    [156,188,157], [155,211,177], [144,226,187], [112,246,206],
    [80,260,217], [69,257,214], [64,246,202], [63,230,194]
  ], shape)
  form(band, cream, [[96,248,207], [95,255,214], [77,263,220], [75,255,209]],
    { ...shape, steps: 5 })
  form(band, orange, [[90,254,213], [89,259,217], [79,263,221], [78,257,216]],
    { ...shape, steps: 4 })

  // An italic S cut from a single ribbon, following the slope of the band.
  print(band, 0xffffff, [
    [31,144], [21,133], [-5,133], [-10,128], [13,124], [20,117],
    [17,109], [5,100], [-32,100], [-22,111], [2,111], [6,115],
    [-16,119], [-23,126], [-20,134], [-7,144]
  ], (x, y) => [x, y, 211 - (y-112)*0.51 - 0.0013*x*x])
}

export function chickHead(parent, shapes) {
  const { oval, form, line } = shapes
  const head = group(parent)
  const contour = [
    [197,1,1,0,0.77], [173,143,126,0,0.83], [121,216,179,0,0.8],
    [65,249,207,0,0.78], [-15,273,222,2,1], [-90,278,220,6,1],
    [-157,252,200,6,1], [-204,184,153,4,0.91], [-227,86,76,0,0.75], [-233,1,1,0,0.65]
  ]
  form(head, down, contour, { power: 0.89, steps: 28, segments: 42 })
  const crest = feathers(head, shapes)
  headband(head, shapes)
  const eyes = []
  for (const side of [-1, 1]) {
    // Wrap the blush around the cheek so its edge stays flush in profile.
    shapes.loft(head, 0xff8b56, 8, 14, t => {
      const [y, w, d, z] = profile(contour, 0.574 - 0.04*cos(t*PI))
      return a => {
        const angle = side * 0.69 + 0.23*sin(t*PI)*sin(a)
        const gap = 2 + (1 + cos(a))*2*sin(t*PI)
        return [(w + gap)*round(sin(angle), 0.89), y, z + (d + gap)*round(cos(angle), 0.89)]
      }
    })
    const socket = group(head, side * 104, -37, 206)
    socket.rotation.y = side * 0.26
    const brow = oval(socket, 0xa0511a, 0, 73, -3, 24, 7.5, 10)
    brow.rotation.z = -side * 0.16
    const eye = group(socket)
    oval(eye, 0x522121, 0, 1, 0, 48, 56, 19)
    oval(eye, 0xfff8df, 0, -1, 3, 44, 52, 18)
    const iris = group(eye)
    // Gradually warm the lower iris without a hard edge across the pupil.
    form(iris, 0x402439, [
      [47,1,1,0,0.32], [42,21,8,0,0.31], [28,33,13,0,0.26], [6,39,18,0,0.25],
      [-15,37,17,0,0.35], [-32,29,13,0,1.25], [-43,17,7,0,2.1], [-47,1,1,0,0.85]
    ], { steps: 14, segments: 18 })
    oval(iris, ink, 0, 5, 10, 28, 31, 9.5)
    oval(iris, 0xffffff, -12, 17, 18, 12, 13, 4)
    oval(iris, 0xfff9dc, 15, -19, 15, 5.5, 5.5, 3)
    const arc = line(socket, ink, 6.5, [[-40,-6,9], [-24,6,12], [0,12,14], [24,6,12], [40,-6,9]])
    eyes.push({ eye, iris, brow, arc, side })
  }
  const beak = group(head, 0, -92, 219)
  const inside = oval(beak, 0x642117, 0, -9, 32, 55, 13, 46)
  const upper = form(beak, 0xff8313, [
    [34,1,1,16], [29,27,30,20], [11,49,53,29],
    [-1,60,58,30], [-8,54,50,30], [-10,1,1,29]
  ], { steps: 12, segments: 24 })
  const lower = group(beak, 0, -14)
  const chin = oval(lower, 0xff7523, 0, -7, 26, 52, 22, 49)
  const tongue = oval(lower, 0xff7c65, 0, 10, 63, 30, 8, 15)
  // Raise the corners slightly. Clone the shared sphere before reshaping it.
  for (const node of [upper, inside, chin]) {
    if (node !== upper) node.geometry = node.geometry.clone()
    const a = node.geometry.attributes.position
    for (let i = 0; i < a.count; i++) {
      const u = a.getX(i) * node.scale.x / 57
      a.setY(i, a.getY(i) + 16 * u*u / node.scale.y)
    }
    node.geometry.computeVertexNormals()
  }
  function express(x, y, blink, jaw, happy) {
    for (const { eye, iris, brow, arc, side } of eyes) {
      eye.visible = blink < 0.92
      eye.scale.y = max(0.06, 1 - blink)
      arc.visible = !eye.visible
      arc.rotation.z = happy > 0.15 ? 0 : PI
      brow.position.y = 73 + happy * 6 - blink * 5
      const u = x * 7 - 1.5 * side, v = y * 6
      iris.position.set(u, v, 10 - (u*u + v*v) / 190)
      iris.rotation.set(-v * 0.011, u * 0.011, 0)
    }
    lower.position.y = -13 - jaw * 19
    inside.position.y = -13 - jaw * 4
    inside.scale.y = 14 + 5 * jaw
    tongue.visible = jaw > 0.4
    lower.rotation.x = jaw * 0.1
    upper.position.y = 5 * jaw
    beak.scale.x = 1 + 0.11 * happy
  }
  return { head, crest, express }
}
