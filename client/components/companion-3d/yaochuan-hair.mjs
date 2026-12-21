import { DoubleSide, Mesh, MeshStandardMaterial, Vector3, mergeGeometries } from './vendor/three.module.min.mjs'
import { joint } from './tianqing/Body.mjs'
import { profile, surface } from './tianqing/Surface.mjs'

// In head coordinates the crown is y = 0, the brow is around y = 260.
// Each lock follows the scalp. Its cross section rolls with the tangent to
// keep a continuous contour as it sweeps out across the brow to the temple.
// Rows give the center (x, y, z), half-width and thickness in model units.
function strand(group, material, rows) {
  const { compact } = group.userData
  const count = compact ? 14 : 31
  const p = new Vector3()
  let axis, across, center, width, thickness
  surface(group, material, compact ? 18 : 32, count, (u, v) => {
    if (u === 0) {
      const [x, y, z, w, depth] = profile(rows, v)
      center = new Vector3(x, y, z)
      width = Math.max(0, w)
      thickness = Math.max(0, depth)
      const ahead = new Vector3().fromArray(profile(rows, Math.min(1, v + 0.001)))
      const behind = new Vector3().fromArray(profile(rows, Math.max(0, v - 0.001)))
      const tangent = ahead.sub(behind).normalize()
      across = new Vector3().crossVectors(new Vector3(x, y - 212, z + 8), tangent).normalize()
      axis = new Vector3().crossVectors(tangent, across)
    }
    // Sample the visible half densely. The underside rolls under the shell.
    const turn = (u - 0.5) * 2
    const phi = (turn + turn ** 5) * Math.PI / 2
    const lift = Math.cos(phi)
    const offset = width * Math.sin(phi)
    // Bend the width gently round the dome so adjacent locks nest together.
    const rib = (Math.sin(phi) - 0.51 + 0.19 * v) / 0.15
    const groove = Math.exp(-rib * rib) * Math.max(0, lift)
    const rise = thickness * (lift - 0.13 * groove) - offset * offset / 490
    p.copy(center).addScaledVector(across, offset).addScaledVector(axis, rise)
    const band = (p.y - 86 + p.x * 0.12 - 0.0008 * p.x ** 2) / 21
    const sheen = Math.exp(-band * band)
    const shade = (0.73 + 0.27 * lift - 0.12 * groove) * (1 + 0.27 * sheen - 0.26 * v ** 3)
    return [p.x, p.y, p.z, shade]
  })
}

function cut(head, color, locks) {
  const { compact } = head.userData
  const hair = joint(head, 0, 0)
  const material = new MeshStandardMaterial({
    color, roughness: 0.43, side: DoubleSide, vertexColors: true,
  })
  // Continuous underlayer, with a rounded hairline tucked into the head.
  surface(hair, material, compact ? 44 : 88, compact ? 20 : 44, (u, v) => {
    const a = (2 * u - 1) * Math.PI
    const edge = 1.97 - 0.72 * Math.cos(a)
    const lat = edge * Math.min(1, v / 0.9)
    const roll = Math.max(0, (v - 0.9) * 10)
    const radius = Math.sin(lat) * (1 - 0.28 * roll * roll)
    return [234 * radius * Math.sin(a), 213 - 238 * Math.cos(lat) - 13 * roll,
      -10 + 229 * radius * Math.cos(a), 0.93 - 0.37 * v ** 2]
  })
  for (const s of [-1, 1]) {
    strand(hair, material, [
      [120 * s, 88, 78, 8, 3], [176 * s, 129, 128, 35, 21],
      [203 * s, 186, 119, 48, 24], [210 * s, 245, 96, 29, 15], [192 * s, 322, 86, 0, 0],
    ])
  }
  for (const rows of locks) strand(hair, material, rows)
  // All the ends share the existing animated pivot. One draw for the cut.
  const pieces = hair.children.map(mesh => mesh.geometry)
  const geometry = mergeGeometries(pieces)
  for (const piece of pieces) piece.dispose()
  hair.clear()
  hair.add(new Mesh(geometry, material))
  return hair
}

export function sweptHair(head) {
  return cut(head, 0x263d72, [
    // Right temple and a narrow comma curl just inside the parting.
    [[68, 20, 42, 10, 5], [145, 19, 75, 47, 25], [217, 75, 71, 54, 30],
     [240, 151, 53, 40, 24], [239, 225, 15, 0, 0]],
    [[59, 33, 79, 13, 7], [104, 20, 143, 49, 26], [169, 77, 165, 54, 33],
     [209, 139, 146, 40, 27], [233, 170, 125, 18, 15], [257, 183, 87, 0, 0]],
    [[82, 42, 127, 9, 4], [113, 74, 189, 32, 19], [134, 126, 202, 40, 26],
     [151, 187, 190, 30, 19], [175, 223, 172, 12, 10], [199, 254, 134, 0, 0]],
    // The long side of the cut sweeps in overlapping arcs over the left eyebrow.
    [[11, 0, 18, 13, 7], [-107, 1, 50, 53, 26], [-213, 69, 73, 62, 38],
     [-246, 159, 62, 42, 24], [-244, 221, 27, 0, 0]],
    [[-15, 18, 86, 12, 4], [-85, 59, 161, 60, 29], [-144, 123, 178, 54, 28],
     [-171, 214, 160, 29, 25], [-200, 257, 114, 0, 0]],
    [[54, 37, 100, 18, 7], [60, 98, 200, 50, 26], [29, 171, 237, 54, 27],
     [-17, 213, 234, 36, 18], [-68, 234, 220, 15, 9], [-116, 235, 189, 0, 0]],
    [[97, 30, 78, 16, 11], [45, -16, 108, 44, 25], [-61, -6, 151, 55, 31],
     [-165, 51, 157, 64, 32], [-223, 114, 129, 39, 26], [-248, 125, 110, 18, 15], [-278, 129, 90, 0, 0]],
    [[85, 28, 107, 10, 9], [52, 33, 194, 59, 31], [-10, 92, 249, 75, 34],
     [-95, 151, 239, 61, 32], [-173, 183, 189, 33, 23], [-219, 193, 147, 12, 10], [-265, 184, 113, 0, 0]],
    [[83, 54, 151, 12, 4], [97, 97, 205, 23, 15], [97, 146, 224, 20, 16],
     [110, 198, 221, 10, 10], [138, 238, 184, 0, 0]],
    [[65, 53, 169, 8, 4], [29, 14, 190, 32, 15], [-36, 23, 218, 36, 22],
     [-109, 86, 231, 29, 18], [-174, 134, 203, 17, 12], [-238, 138, 150, 0, 0]],
  ])
}

export function silverHair(head) {
  // Layered temples, a low cowlick and a central tuft curling to the right.
  const temples = [-1, 1].flatMap(s => [
    [[13 * s, -14, 36, 13, 8], [95 * s, -1, 53, 52, 29], [177 * s, 46, 82, 55, 33],
     [221 * s, 103, 71, 37, 27], [271 * s, 133, 53, 0, 0]],
    [[132 * s, 57, 30, 13, 6], [194 * s, 102, 61, 47, 26], [229 * s, 169, 60, 54, 29],
     [246 * s, 210, 39, 25, 20], [270 * s, 228, 26, 0, 0]],
    [[42 * s, 19, 84, 8, 4], [94 * s, 44, 171, 51, 30], [133 * s, 128, 204, 56, 31],
     [163 * s, 201, 182, 33, 20], [174 * s, 253, 155, 17, 11], [170 * s, 302, 125, 0, 0]],
  ])
  return cut(head, 0xc8d5f2, [
    ...temples,
    [[18, 12, 55, 6, 4], [18, -17, 47, 33, 16], [-15, -38, 55, 26, 11],
     [-52, -48, 65, 14, 8], [-121, -45, 61, 0, 0]],
    [[1, -15, 38, 8, 3], [-87, 1, 119, 35, 24], [-153, 73, 160, 64, 30],
     [-195, 139, 157, 38, 24], [-256, 175, 124, 0, 0]],
    [[-7, 7, 67, 10, 4], [-52, 63, 196, 52, 28], [-64, 151, 229, 52, 26],
     [-102, 202, 212, 27, 19], [-147, 244, 165, 0, 0]],
    [[-5, 29, 106, 10, 6], [11, 96, 197, 47, 26], [7, 166, 232, 57, 29],
     [9, 219, 229, 36, 18], [47, 259, 213, 0, 0]],
    [[-12, -21, 59, 14, 8], [74, 5, 132, 43, 27], [150, 64, 172, 66, 32],
     [196, 127, 169, 45, 32], [235, 156, 144, 18, 13], [269, 161, 125, 0, 0]],
    [[-3, -2, 72, 7, 3], [-107, 42, 194, 43, 28], [-156, 119, 210, 44, 27],
     [-193, 164, 185, 20, 16], [-243, 183, 153, 0, 0]],
    [[13, -20, 60, 11, 6], [-19, 31, 198, 55, 27], [-7, 106, 251, 65, 31],
     [38, 190, 258, 48, 28], [85, 229, 238, 25, 17], [140, 246, 195, 0, 0]],
    [[17, 3, 130, 9, 5], [51, 67, 202, 36, 24], [97, 131, 210, 41, 20],
     [109, 190, 216, 30, 18], [155, 245, 192, 0, 0]],
    [[-30, 26, 118, 9, 6], [-54, 98, 209, 27, 21], [-62, 165, 228, 37, 20],
     [-62, 226, 220, 20, 14], [-42, 259, 207, 0, 0]],
  ])
}
