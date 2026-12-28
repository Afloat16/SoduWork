// Adapted from tianqing-3d-pet 1.0.0, src/scene/tianqing/Hair.js. See ../SOURCES.txt.
import * as THREE from '../vendor/three.module.min.mjs'
import { profile, surface } from './Surface.mjs'

// A hollow bob. Each row gives the downward distance, radii, centre z,
// opening around the face in radians and contact shading. The hem turns
// inwards so looking up or turning around doesn't expose a hollow shell.
const bob = [
  [4, 1, 1, -10, 0, 1], [11, 75, 71, -12, 0, 1], [37, 138, 133, -10, 0, 1],
  [88, 193, 182, -13, 0, 1], [162, 229, 208, -21, 0.44, 0.92],
  [240, 247, 226, -27, 1.12, 1], [310, 246, 228, -29, 1.45, 1],
  [385, 257, 224, -30, 1.53, 1], [445, 250, 213, -32, 1.44, 1],
  [488, 230, 196, -30, 1.26, 0.94], [519, 194, 173, -26, 1.15, 0.89],
  [532, 152, 139, -19, 1.03, 0.75], [526, 135, 123, -14, 1.04, 0.35],
  [498, 151, 135, -13, 1.16, 0.21], [423, 184, 162, -12, 1.39, 0.18],
  [320, 187, 166, -11, 1.26, 0.18], [209, 162, 138, -7, 1.01, 0.18],
]

// Each sculpted section is [x,y,z, half-width vector (dx,dy,dz), thickness].
// Varying the vector turns the broad face of a lock around the temples.
export function lock(parent, material, side, rows) {
  const { compact } = parent.userData
  const strand = surface(parent, material, compact ? 12 : 24, rows.length * (compact ? 2 : 5), (u, v) => {
    const [x, y, z, dx, dy, dz, depth] = profile(rows, v)
    const a = (u * 2 - 1) * Math.PI
    const w = Math.sin(a), h = Math.cos(a)
    const r = Math.max(1, Math.hypot(dx, dz))
    const groove = Math.exp(-(((w - .48 + .22 * v) / .16) ** 2)) * Math.max(h, 0)
    const lift = depth * (h - .11 * groove)
    const sheen = Math.exp(-(((y + dy*w - 134 + x*.1) / 26) ** 2))
    const tips = THREE.MathUtils.smoothstep(y, 225, 454)
    return [
      side * (x + dx * w - dz / r * lift),
      y + dy * w, z + dz * w + dx / r * lift,
      (.65 + h*.35 - .12*groove) * (1 + .26*sheen - .21*tips),
    ]
  })
  // Feather the roots into the crown. Mirrored locks have reversed winding.
  const { position, normal, color } = strand.geometry.attributes
  const n = new THREE.Vector3(), radial = new THREE.Vector3()
  for (let i = 0; i < position.count; i++) {
    const y = 469 - position.getY(i)
    if (y >= 135) continue
    const blend = 1 - THREE.MathUtils.smoothstep(y, 42, 135)
    radial.set(position.getX(i), 212 - y, position.getZ(i) + 12).normalize().multiplyScalar(side)
    n.fromBufferAttribute(normal, i).lerp(radial, blend).normalize()
    normal.setXYZ(i, n.x, n.y, n.z)
    const shade = THREE.MathUtils.lerp(color.getX(i), 1, blend)
    color.setXYZ(i, shade, shade, shade)
  }
}

export function createHair(parent, color = 0x81d6d6) {
  const { compact } = parent.userData
  const hair = new THREE.MeshStandardMaterial({
    color, roughness: 0.53, vertexColors: true, side: THREE.DoubleSide,
  })
  const ends = new THREE.Group()
  ends.userData.compact = compact
  parent.add(ends)
  surface(ends, hair, compact ? 48 : 96, compact ? 34 : 68, (u, v) => {
    const [y, rx, rz, z, opening, shade] = profile(bob, v)
    const a = opening + u * (2 * Math.PI - 2 * opening)
    const hem = THREE.MathUtils.smoothstep(y, 286, 530)
    const groove = Math.abs(Math.sin((u - 0.5) * 5 * Math.PI)) ** 12
    const inset = groove * hem * 15
    return [(rx - inset) * Math.sin(a), y - inset,
      z + (rz - inset) * Math.cos(a), shade * (1 - 0.19 * groove * hem)]
  })
  for (const side of [-1, 1]) {
    // Outer flipped ends and a fine loose strand on each side.
    lock(ends, hair, side, [
      [180, 162, -6, 5, 0, -12, 4], [192, 258, -30, 30, 0, -58, 18],
      [213, 362, -27, 26, 0, -52, 21], [203, 454, 6, 36, 0, -65, 27],
      [169, 506, 52, 31, 16, -51, 23], [103, 529, 116, 0, 0, 0, 0],
    ])
    lock(ends, hair, side, [
      [222, 226, -16, 1, 0, -1, 1], [244, 307, -5, 11, 0, -6, 10],
      [262, 387, 5, 9, 0, -5, 9], [258, 449, 17, 8, 3, -3, 7],
      [243, 481, 34, 5, 4, -3, 5], [201, 504, 71, 0, 0, 0, 0],
    ])
    // Side swept fringe, underneath the longer face-framing lock.
    lock(parent, hair, side, [
      [0, 16, 57, 4, 1, -5, 4], [60, 61, 144, 43, -21, -29, 25],
      [108, 138, 162, 64, -23, -46, 32], [131, 202, 158, 53, -24, -51, 32],
      [160, 271, 139, 34, -23, -44, 20], [182, 317, 120, 0, 0, 0, 0],
    ])
    lock(parent, hair, side, [
      [-7, 25, 36, 6, -4, -13, 6], [37, 35, 65, 6, -11, -35, 19],
      [110, 64, 105, 13, -29, -55, 28], [166, 119, 113, 23, -27, -59, 31],
      [196, 220, 113, 29, -15, -62, 29], [201, 329, 102, 27, 0, -57, 29],
      [184, 398, 120, 27, 6, -47, 21], [154, 422, 143, 17, 9, -26, 12],
      [124, 426, 158, 0, 0, 0, 0],
    ])
  }
  // Three asymmetric tips form the central fringe.
  lock(parent, hair, 1, [
    [-8, 10, 43, 3, 0, 0, 6], [18, 82, 171, 41, 5, -7, 22],
    [40, 187, 199, 31, 0, -6, 24], [52, 255, 203, 18, 0, -5, 16],
    [72, 289, 208, 0, 0, 0, 0],
  ])
  lock(parent, hair, 1, [
    [-5, 13, 46, 4, 0, 0, 2], [-40, 90, 176, 35, 0, 5, 19],
    [-54, 187, 199, 22, 0, 5, 18], [-53, 253, 208, 15, 0, 3, 12],
    [-23, 304, 208, 0, 0, 0, 0],
  ])
  lock(parent, hair, 1, [
    [0, 15, 44, 9, 0, 0, 5], [-6, 80, 178, 40, 0, 3, 29],
    [-6, 174, 211, 53, 0, 2, 30], [3, 246, 217, 40, 0, 2, 21],
    [16, 282, 214, 21, -7, 1, 13], [45, 300, 204, 0, 0, 0, 0],
  ])
  return ends
}
