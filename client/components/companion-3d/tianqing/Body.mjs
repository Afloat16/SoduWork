// Adapted from tianqing-3d-pet 1.0.0, src/scene/tianqing/Body.js. See ../SOURCES.txt.
import * as THREE from '../vendor/three.module.min.mjs'
import { profile } from './Surface.mjs'
const { mergeGeometries, RoundedBoxGeometry } = THREE

// The design sheet uses 1,835 as the ground line. Here all y coordinates
// point up from the soles, or up relative to the nearest articulated joint.
const white = 0xfffcfa, aqua = 0x62cacc, ink = 0x444b5a, lime = 0xf3f669
const skin = 0xffe0ca, seam = 0x2c878e
const tau = Math.PI * 2

function joint(parent, x, y, z = 0) {
  const group = new THREE.Group()
  // Detail belongs to this rig. A full-size preview can coexist with a compact
  // desktop model without sharing mutable quality settings or geometry.
  group.userData.compact = parent.userData.compact
  group.userData.palette = parent.userData.palette
  group.position.set(x, y, z)
  parent.add(group)
  return group
}

// The color multiplier at each cross section bakes in contact shading
// under folds, hems and cuffs without a shadow map.
function piece(group, geometry, color, shading = []) {
  const base = new THREE.Color(group.userData.palette?.[color] ?? color)
  const colors = []
  for (let i = 0; i < geometry.attributes.position.count; i++) {
    const k = shading[i] ?? 1
    colors.push(base.r * k, base.g * k, base.b * k)
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  geometry.deleteAttribute('uv')
  const mesh = new THREE.Mesh(geometry, null)
  group.add(mesh)
  return mesh
}

// Join elliptical cross sections from bottom to top. A partial revolution
// traces a sewn panel, with the opening angle adjustable at every ring.
// Rows are [height, xRadius, zRadius, zOffset?, shade?, xOffset?].
function loft(group, color, rows, { start = 0, span = tau, steps = 32, shape, normals } = {}) {
  // Keep the original profile and the five skirt folds. Halving the angular
  // segments leaves a multiple of ten on the skirt, including the crease seam.
  if (group.userData.compact && steps > 12) steps = Math.max(10, Math.ceil(steps / 2))
  const points = [], indices = [], shade = []
  const closed = span === tau
  const stride = closed ? steps : steps + 1
  rows.forEach(([y, rx, rz, z = 0, k = 1, x = 0], i) => {
    for (let j = 0; j < stride; j++) {
      const u = j / steps
      const a = start + span * u
      const p = [x + rx * Math.sin(a), y, z + rz * Math.cos(a), k]
      if (shape) shape(p, a, i, u)
      points.push(p[0], p[1], p[2])
      shade.push(p[3])
      if (i && j < steps) {
        const b = (i - 1) * stride + j
        const c = (i - 1) * stride + (j + 1) % stride
        indices.push(b, c, b + stride, c, c + stride, b + stride)
      }
    }
  })
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  if (normals) normals(geometry.attributes.normal, geometry.attributes.position)
  return piece(group, geometry, color, shade)
}

function box(group, color, size, radius, pos, yaw = 0, segments = group.userData.compact ? 1 : 2) {
  const mesh = piece(group, new RoundedBoxGeometry(...size, segments, radius), color)
  // With zero bevel segments Three returns the underlying unit cube.
  if (!segments) mesh.scale.set(...size)
  mesh.position.set(...pos)
  mesh.rotation.y = yaw
  return mesh
}

function cord(group, color, radius, path) {
  const curve = new THREE.CatmullRomCurve3(path.map(v => new THREE.Vector3(...v)))
  const compact = group.userData.compact
  piece(group, new THREE.TubeGeometry(curve, compact ? 14 : 24, radius, compact ? 6 : 8, false), color)
}

function fastener(group, pos, yaw, size) {
  const mesh = loft(group, lime, [
    [-5, 0, 0], [-4, size, size, 0, 0.45], [0, size, size],
    [2, size - 1, size - 1], [3, size - 3, size - 3], [4, 0, 0],
  ], { steps: 20 })
  mesh.position.set(...pos)
  mesh.rotation.set(Math.PI / 2, yaw, 0, 'YXZ')
}

function jacket(torso) {
  // Keep the jacket dimensions in ground coordinates.
  const g = joint(torso, 0, -720)
  loft(g, skin, [[956, 40, 40], [1001, 37, 37, 0, 0.84], [1035, 37, 37, 0, 0.55], [1080, 39, 39, 0, 0.43]])
  loft(g, white, [
    [697, 0, 0], [698, 107, 97, 10, 0.65], [709, 109, 105, 10],
    [798, 102, 99, 12], [860, 108, 106, 12], [900, 110, 98, 10],
    [944, 102, 78, 7], [968, 85, 59, 2, 0.9], [982, 52, 51, 0, 0.84],
    [988, 47, 48, 0, 0.85], [1001, 46, 47, 0, 0.79], [1003, 44, 44], [1003, 35, 35],
  ])
  cord(g, aqua, 3, [[-63, 930, 80], [-43, 923, 95], [0, 919, 102], [43, 923, 95], [63, 930, 80]])

  const front = 0.51
  const open = { start: front, span: tau - 2 * front, steps: 56 }
  const shell = [
    [677, 128, 120, 12], [680, 135, 127, 12], [698, 130, 125, 12], [739, 122, 118, 12],
    [805, 115, 114, 12], [852, 119, 120, 12], [890, 125, 117, 12, 0.85],
    [921, 123, 108, 10, 0.73], [950, 97, 63, 5, 0.65], [960, 73, 48, 3, 0.6],
  ]
  loft(g, aqua, shell, open)
  // The inner placket folds under the zipper towards the undershirt.
  for (const side of [-1, 1]) {
    loft(g, seam, shell, {
      start: 0, span: 1, steps: 3,
      shape(p, a, i) {
        const [, rx, rz, z] = shell[i]
        p[0] = side * rx * Math.sin(front)
        p[2] = rz * Math.cos(front) + z - 42 * a
        p[3] *= 1 - 0.6 * a
      },
    })
  }
  loft(g, white, [[675, 120, 116, 12, 0.65], [677, 136, 128, 12], [681, 137, 129, 12], [708, 131, 127, 12]], open)
  loft(g, ink, [[704, 130, 127, 12], [706, 132, 128, 12], [734, 125, 122, 12], [736, 123, 120, 12]], open)
  loft(g, white, [
    [733, 125, 122, 12, 0.87], [776, 120, 118, 12], [841, 120, 121, 12],
    [891, 127, 119, 12, 0.95], [945, 119, 101, 9, 0.48],
  ], {
    start: 0.73, span: tau - 1.46, steps: 48,
    shape(p, a, i, u) {
      const d = Math.min(u, 1 - u)
      if (i === 3) p[1] -= Math.max(0, 1 - d * 9) * 49
      if (i === 4 && d < 0.2) p[1] -= 102 * (1 - d * 5)
      p[3] *= 1 - 0.22 * Math.exp(-((a - Math.PI) ** 2) * 2 - ((p[1] - 858) ** 2) / 3900)
    },
  })
  // Reverse pocket and twin zip tapes.
  loft(g, aqua, [[706, 134, 130, 12], [735, 130, 127, 12], [773, 124, 123, 12]], { start: Math.PI - 0.61, span: 1.22, steps: 14 })
  for (const s of [-1, 1]) {
    const zip = shell.slice(0, 8).map(([y, rx, rz, z]) => [s * (rx * Math.sin(front) - 2), y, rz * Math.cos(front) + z])
    cord(g, seam, 6, zip)
    cord(g, lime, 4.5, zip.map(([x, y, z]) => [x - 2 * s, y, z + 4]))
    box(g, aqua, [28, 36, 6], 2, [s * 89, 752, 95], s * 0.8)
    cord(g, seam, 1.15, [[s * 81, 776, 101], [s * 80, 841, 102], [s * 92, 851, 96], [s * 105, 862, 84], [s * 112, 872, 75]])
    fastener(g, [s * 82, 903, 99], 0.69 * s, 14)
  }
  box(g, lime, [34, 31, 12], 3, [-74, 762, 116], -0.55)
  box(g, lime, [14, 32, 9], 2, [61, 683, 129], 0.45)
  box(g, 0xa5992c, [5, 7, 4], 1, [63, 675, 134], 0.45)
  hood(g)
}

function hood(g) {
  // Soft folded hood at the back, tapering toward the seam.
  loft(g, aqua, [
    [838, 27, 16, -112, 0.6], [842, 34, 23, -113, 0.72],
    [860, 56, 35, -111], [898, 95, 46, -106, 0.86], [932, 118, 50, -89, 0.53],
    [969, 126, 46, -69, 0.55], [979, 82, 38, -56, 0.5],
  ])
  // A folded collar opens out from the zip. Both ends descend to the chest.
  const opened = {
    start: 0.49, span: tau - 0.98, steps: 52,
    shape(p, a, i, u) {
      const w = Math.min(1, 4.5 * Math.min(u, 1 - u))
      p[0] = THREE.MathUtils.lerp(54 * Math.sign(p[0]), p[0], w)
      p[1] = 921 + (p[1] - 921) * Math.sin(w * Math.PI / 2) - 24 * Math.max(0, -Math.cos(a)) ** 2
      p[2] = THREE.MathUtils.lerp(109, p[2], w)
    },
  }
  loft(g, aqua, [
    [943, 120, 125, -16, 0.35], [961, 137, 149, -16, 0.77],
    [978, 141, 151, -16, 0.84], [993, 138, 150, -14], [999, 134, 147, -13, 0.92], [1005, 126, 143, -12, 0.86],
  ], opened)
  loft(g, ink, [
    [1005, 126, 143, -12, 0.87], [1012, 110, 132, -11],
    [1015, 95, 118, -10], [1006, 81, 100, -10, 0.85], [969, 54, 64, -3, 0.39], [951, 30, 60, -1, 0.3],
  ], opened)
}

function waist(root, shorts) {
  if (shorts) {
    loft(root, ink, [[572, 0, 0], [598, 79, 54], [636, 126, 75], [686, 117, 85], [720, 109, 86], [724, 0, 0]])
    return null
  }
  loft(root, ink, [[548, 0, 0], [575, 106, 83], [621, 130, 102], [687, 116, 97], [720, 110, 97], [724, 0, 0]])
  const g = joint(root, 0, 680)
  const rows = [
    [-149, 174, 137, 0, 0.44], [-147, 180, 144, 0, 0.75], [-144, 181, 145],
    [-139, 180, 144], [-117, 172, 139], [-95, 163, 135], [-73, 155, 130],
    [-51, 146, 125], [-29, 137, 120, 0, 0.94], [-8, 129, 115, 0, 0.88], [16, 118, 107, 0, 0.58],
    [24, 110, 101, 0, 0.53], [25, 93, 89],
  ]
  loft(g, 0x535867, rows, {
    steps: 100,
    shape(p, a, i, u) {
      const fold = Math.abs((u * 5) % 1 - 0.5)
      if (fold < 0.001) {
        p[0] *= 0.955
        p[2] *= 0.955
        p[3] *= 0.23
      }
      p[1] += 23 * Math.sin(a) ** 2 * Math.max(0, -rows[i][0] / 150)
    },
  })
  return g
}

// Bend the hem along the thighs while the waistband stays at the hips.
// Bake several samples so that the in-between poses follow an arc too.
function skirtMorph(mesh) {
  const { geometry } = mesh
  const samples = 3
  const morphs = { position: [], normal: [] }
  for (let frame = 1; frame <= samples; frame++) {
    const sit = frame / samples
    const shape = geometry.clone()
    const p = shape.attributes.position
    for (let i = 0; i < p.count; i++) {
      const y = p.getY(i) + 50
      const v = THREE.MathUtils.clamp((75 - y) / 165, 0, 1)
      const front = THREE.MathUtils.smoothstep(p.getZ(i), 5, 105)
      const angle = sit * v * 2.2
      const x = p.getX(i) * (1 + sit * ((0.11 + 0.3 * front) * Math.sin(v * Math.PI) - 0.096 * v ** 3))
      const z = p.getZ(i) * (1 - 0.26 * v * sit)
      const alongLeg = y - sit * v * v * 22
      const height = alongLeg * Math.cos(angle) + z * Math.sin(angle)
      const depth = z * Math.cos(angle) - alongLeg * Math.sin(angle) + 6 * v * sit
      p.setXYZ(i, x, Math.max(-107, height) - 50, depth)
    }
    shape.computeVertexNormals()
    morphs.position.push(p)
    morphs.normal.push(shape.attributes.normal)
  }
  geometry.morphAttributes = morphs
  mesh.updateMorphTargets()
  return sit => {
    for (let i = 0; i < samples; i++) {
      mesh.morphTargetInfluences[i] = Math.max(0, 1 - Math.abs(sit * samples - i - 1))
    }
  }
}

function arm(torso, side) {
  const upper = joint(torso, 112 * side, 185)
  const lower = joint(upper, 0, -116)
  const hand = joint(lower, 0, -215)
  const outward = side * Math.PI / 2
  const patch = { start: outward - 0.54, span: 1.08, steps: 12 }
  loft(upper, ink, [[-158, 0, 0], [-154, 18, 18], [-146, 31, 31], [-133, 40, 40], [-117, 43, 43], [-92, 42, 42]])
  loft(upper, aqua, [
    [-117, 34, 34, 0, 0.44], [-114, 47, 48, 0, 0.6], [-109, 48, 49],
    [-84, 49, 52], [-23, 51, 57], [0, 50, 56], [20, 45, 52], [38, 34, 38], [49, 0, 0],
  ])
  loft(upper, white, [
    [-101, 49.5, 52], [-84, 51, 54], [-23, 53, 59], [0, 52, 58, 0, 0.91],
    [20, 48, 54], [38, 37, 42], [48, 24, 30], [53, 0, 0],
  ], { start: outward - 1.05, span: 2.1, steps: 16 })
  loft(upper, aqua, [[-56, 53, 57], [-53, 56, 60], [-5, 56, 60], [-2, 54, 59]], patch)
  loft(lower, ink, [
    [-215, 0, 0, 0, 0.45], [-215, 26, 26, 0, 0.48], [-216, 31, 31, 0, 0.77],
    [-216, 34, 34], [-214, 38, 38], [-210, 40, 40], [-201, 41, 41, 0, 0.85],
    [-194, 42, 42, 0, 0.71], [-179, 42, 42, 0, 0.65],
  ])
  loft(lower, white, [
    [-165, 54, 54], [-149, 55, 55], [-134, 54, 54], [-99, 50, 50],
    [-51, 44, 44], [-23, 41, 41, 0, 0.97], [-8, 40, 40, 0, 0.81],
    [7, 39, 39, 0, 0.77], [23, 31, 31, 0, 0.65], [39, 0, 0, 0, 0.6],
  ])
  loft(lower, aqua, [[-72, 48.6, 49, 0, 0.75], [-69, 48.8, 49], [-51, 45, 45], [-23, 42, 42], [-15, 40, 40, 0, 0.76]], patch)
  for (const s of [-1, 1]) {
    const a = outward + 0.54 * s
    const path = [[-22, 42], [-51, 45], [-72, 48.5], [-112, 52], [-147, 56]]
    cord(lower, 0xacb3ba, 0.85, path.map(([y, r]) => [r * Math.sin(a), y, r * Math.cos(a)]))
  }
  loft(lower, aqua, [
    [-191, 40, 40, 0, 0.57], [-191, 47, 47, 0, 0.7], [-189, 52, 52, 0, 0.88],
    [-185, 56, 56], [-178, 57, 57], [-155, 58, 58], [-148, 57, 57], [-145, 54, 54],
  ])
  sculptHand(hand, side, skin)
  return { upper, lower, hand }
}

// Sweep the rounded phalanges perpendicular to the bend of each finger.
// The desktop shape shares the knuckles and fingertip of the preview, with
// fewer cross sections. A single merged mesh handles the entire hand.
function digit(hand, skin, path, side, thumb = false) {
  const compact = hand.userData.compact
  // Each control point is [x, y, z, radius], from fingertip to palm.
  const points = compact ? path : Array.from({ length: (path.length - 1) * 3 + 1 },
    (_, i) => profile(path, i / ((path.length - 1) * 3)))
  const rows = points.map(([x, y, z, r], i) => [y, r, r, z, i === points.length - 1 ? 0.87 : 1, side * x])
  const frames = points.map((_, i) => {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(i + 1, points.length - 1)]
    return Math.atan2(thumb ? side * (b[0] - a[0]) : b[2] - a[2], b[1] - a[1])
  })
  loft(hand, skin, rows, {
    steps: compact ? 8 : 16,
    shape(p, a, i) {
      const [, y, z, radius] = points[i]
      const b = frames[i]
      const d = radius * (thumb ? Math.sin(a) : Math.cos(a))
      p[1] = y - d * Math.sin(b)
      if (thumb) p[0] = rows[i][5] + d * Math.cos(b)
      else p[2] = z + d * Math.cos(b)
    },
  })
}

function sculptHand(hand, side, skin, pointing = false) {
  // Close the wrist with a soft dome. The sleeve can turn independently
  // without exposing a cut end or leaving a dark gap at the cuff.
  loft(hand, skin, [
    [-56, 0, 0, 0, 0.85], [-52, 23, 12], [-45, 32, 17], [-36, 35, 20], [-24, 34, 22],
    [-12, 31, 23], [-3, 28, 23, 0, 0.95], [7, 26, 22, 0, 0.86],
    [17, 20, 18, 0, 0.76], [23, 11, 10, 0, 0.68], [25, 0, 0, 0, 0.65],
  ])
  for (const [i, length] of [85, 88, 83, 75].entries()) {
    const x = (i - 1.5) * 16.5, root = x * 0.88
    const folded = pointing && i > 0
    const bend = (i - 1) * 3
    digit(hand, skin, folded ? [
      [x, -35, -33, 0], [x, -38, -35, 6], [x, -44, -35, 8],
      [x, -55 + bend, -31, 8.5], [x, -62 + bend, -20, 9],
      [x, -59 + bend, -8, 9.6], [root, -47, -1, 10], [root, -35, 1, 10],
    ] : [
      [x, -length - 6.7, -12, 0], [x, -length - 5, -11.5, 4.8],
      [x, -length, -10, 7], [x, -length + 5, -8, 7.6],
      [x, -length + 14, -5, 8.1], [x, -54, -1, 9], [root, -42, 0, 10], [root, -33, 0, 10],
    ], side)
  }
  digit(hand, skin, pointing ? [
    [-13, -40, -23, 0], [-18, -40, -24, 7], [-25, -38, -24, 9], [-33, -32, -21, 10],
    [-35, -26, -15, 11], [-31, -21, -9, 12], [-20, -17, -5, 10],
  ] : [
    [-49, -62, -15, 0], [-48, -59, -14, 7], [-46, -53, -12, 9], [-42, -44, -10, 10.5],
    [-36, -34, -7, 12], [-29, -24, -4, 14], [-20, -16, -3, 10],
  ], side, true)
}

// Bake a single extra hand pose, just like the seated skirt. Retain one
// draw call per joint and the supplied character's original skin tone.
export function createPointGesture(hand) {
  const palm = hand.children[0]
  const target = new THREE.Group()
  target.userData.compact = hand.userData.compact
  sculptHand(target, 1, skin, true)
  batch(target, palm.material)
  const { position, normal } = target.children[0].geometry.attributes
  palm.geometry.morphAttributes = { position: [position], normal: [normal] }
  palm.updateMorphTargets()
  return amount => { palm.morphTargetInfluences[0] = amount }
}

function boot(foot, s) {
  loft(foot, ink, [
    [-90, 0, 0, 40], [-90, 61, 116, 40, 0.65], [-87, 67, 123, 40, 0.85],
    [-81, 68, 124, 40], [-60, 68, 124, 40], [-55, 65, 123, 40], [-54, 0, 0, 40],
  ])
  const bootShape = [
    [-56, 66, 122, 40, 0.7], [-51, 67, 123, 40], [-26, 66, 121, 39],
    [-9, 65, 115, 35], [4, 62, 105, 29], [16, 60, 91, 23],
    [24, 59, 75, 11], [38, 58, 68, 6], [58, 60, 68, 3],
    [83, 64, 71, 0, 0.85], [86, 62, 69], [86, 51, 58],
  ]
  loft(foot, aqua, bootShape)
  // Sample the toe box by height so the instep stripe follows the
  // arch all the way down the sides without clipping into the shell.
  const arch = Array.from({ length: 7 }, (_, i) => [i * 4 + 4, 0, 0])
  loft(foot, white, arch, {
    start: -1.19, span: 2.38, steps: 32,
    shape(p, a, i) {
      const h = p[1] - 25 * a * a
      const j = bootShape.findIndex(row => row[0] > h)
      const prev = bootShape[j - 1], next = bootShape[j]
      const w = (h - prev[0]) / (next[0] - prev[0])
      const at = axis => THREE.MathUtils.lerp(prev[axis], next[axis], w)
      p[0] = (at(1) + 1.8) * Math.sin(a)
      p[1] = h + 1.25
      p[2] = at(3) + (at(2) + 1.8) * Math.cos(a)
      if (i === 6) p[3] = 0.77
    },
  })
  loft(foot, ink, [[74, 59, 67], [84, 64, 71, 0, 0.64], [90, 65, 72], [132, 68, 76], [138, 64, 73], [138, 44, 51, 0, 0.44]])
  // Raised ankle guard with an inset for the graphite tongue.
  loft(foot, aqua, [
    [81, 65, 72, 0, 0.8], [86, 67, 74], [131, 71, 79], [137, 70, 77],
    [138, 65, 74, 0, 0.69],
  ], {
    start: 0.47, span: tau - 0.94,
    shape(p, a, i, u) {
      p[1] -= (i === 2 ? 8 : 5) * Math.min(1, 12 * Math.min(u, 1 - u))
      if (a > Math.PI * 0.5 && a < Math.PI * 1.5) p[3] *= 0.88
    },
  })
  fastener(foot, [s * 70, 94, 7], s * 1.5, 18)
  fastener(foot, [s * 67, -16, 40], s * 1.5, 19)
}

// Blend the normals of both overlapping joint caps into a continuous
// contour. The rounded caps still cover the knee when it flexes.
function kneeNormals(offset) {
  return (normal, position) => {
    const n = new THREE.Vector3()
    for (let i = 0; i < normal.count; i++) {
      const dy = position.getY(i) + offset
      const w = THREE.MathUtils.smoothstep(Math.abs(dy), 9, 35)
      if (w === 1) continue
      n.fromBufferAttribute(normal, i)
      n.y = THREE.MathUtils.lerp(-0.025, n.y, w)
      n.normalize()
      normal.setXYZ(i, n.x, n.y, n.z)
    }
  }
}

function leg(root, s, shorts, shoes) {
  const upper = joint(root, s * 78, 630)
  const lower = joint(upper, 0, -267, 12)
  const foot = joint(lower, 0, -273, -12)
  loft(upper, ink, shorts ? [
    [-175, 51, 59, 8, 0.65], [-174, 75, 86, 8, 0.9], [-168, 75, 87, 8],
    [-143, 74.5, 87, 7], [-118, 74.5, 88, 6], [-97, 75, 90, 5, 1, -s],
    [-79, 76, 93, 4, 1, -3 * s], [-60, 76, 96, 3, 1, -6 * s],
    [-40, 76, 99, 2, 1, -9 * s], [-17, 76, 101, 1, 1, -12 * s],
    [10, 75, 101, 1, 1, -15 * s], [36, 72, 99, 1, 0.97, -17 * s],
    [56, 67, 93, 1, 0.84, -19 * s], [78, 0, 0],
  ] : [
    [-130, 53, 56, 0, 0.52], [-129, 72, 80, 0, 0.78], [-126, 75, 82, 0, 0.93],
    [-103, 76, 84, 0, 0.74], [-52, 72, 79, 0, 0.49], [0, 53, 64], [40, 33, 48], [66, 0, 0],
  ], shorts ? {
    // Blend the two cylindrical hems into the flatter cloth at the hips.
    // Weight by height so both detail levels have a smooth inner seam.
    shape(p, a) {
      const inner = Math.max(0, -s * Math.sin(a))
      const rise = THREE.MathUtils.smoothstep(p[1], -152, -12)
      p[2] *= 1 + 0.6 * rise * inner ** 2
    },
    normals(normal, position) {
      const n = new THREE.Vector3()
      for (let i = 0; i < normal.count; i++) {
        const edge = Math.abs(s * 78 + position.getX(i))
        const fade = THREE.MathUtils.smoothstep(position.getY(i), -114, -22)
        const blend = fade * (1 - THREE.MathUtils.smoothstep(edge, 0, 57))
        n.fromBufferAttribute(normal, i)
        n.x *= 1 - 0.88 * blend
        n.y *= 1 - 0.55 * blend
        n.normalize()
        normal.setXYZ(i, n.x, n.y, n.z)
      }
    },
  } : undefined)
  loft(upper, skin, [
    [-317, 0, 0, 12], [-310, 24, 24, 12], [-294, 43, 43, 12], [-273, 49, 49, 12],
    [-250, 51, 53, 12], [-215, 54, 56, 9], [-172, 59, 61, 4],
    [-141, 65, 66, 1, 0.89], [-126, 66, 69, 0, 0.65], [-88, 68, 70],
  ], { normals: kneeNormals(267) })
  loft(lower, skin, [
    [-226, 45, 47, -13, 0.58], [-152, 49, 51, -14, 0.76], [-130, 50, 52, -14, 0.95],
    [-94, 51, 54, -13], [-66, 49, 52, -9], [-30, 48, 49, -3], [0, 49, 49], [24, 43, 42], [40, 29, 30], [46, 0, 0],
  ], { normals: kneeNormals(0) })
  shoes(foot, s)
  return { upper, lower, foot }
}

// Batch rigid pieces per joint so moving an arm only transforms three meshes.
function batch(group, material) {
  const parts = []
  for (const child of [...group.children]) {
    if (!child.isMesh) {
      batch(child, material)
      continue
    }
    child.updateMatrix()
    const part = child.geometry.applyMatrix4(child.matrix)
    if (!part.index) part.setIndex(Array.from({ length: part.attributes.position.count }, (_, i) => i))
    parts.push(part)
    group.remove(child)
  }
  if (parts.length) group.add(new THREE.Mesh(mergeGeometries(parts), material))
}

export function createBody({ compact = false, palette, shorts = false, shoes = boot } = {}) {
  const root = new THREE.Group()
  root.userData.compact = compact
  root.userData.palette = palette
  const torso = joint(root, 0, 720)
  jacket(torso)
  const arms = [-1, 1].map(s => arm(torso, s))
  const legs = [-1, 1].map(s => leg(root, s, shorts, shoes))
  const hem = waist(root, shorts)
  batch(root, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.68, side: THREE.DoubleSide }))
  return { root, torso, arms, legs, poseSkirt: hem ? skirtMorph(hem.children[0]) : undefined }
}

export { joint, piece, loft, box, cord, batch, sculptHand, kneeNormals }
