import { DoubleSide, MeshStandardMaterial, Group } from './vendor/three.module.min.mjs'
import { joint, loft, box, cord, batch, sculptHand, kneeNormals } from './tianqing/Body.mjs'
import { createFace } from './tianqing/Face.mjs'
import { TianqingCharacter } from './tianqing/TianqingCharacter.mjs'
import { sweptHair } from './yaochuan-hair.mjs'

// Costume colors belong to the model, independent of the workspace theme.
const ink = 0x18223d, navy = 0x233562, cobalt = 0x395fbb, periwinkle = 0x739bfa
const orange = 0xff762f, gold = 0xffb436, ivory = 0xfff7e8, skin = 0xffd5b3
const fabric = () => new MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: DoubleSide })

function windbreaker(torso) {
  const jacket = joint(torso, 0, -720)
  loft(jacket, skin, [[928, 47, 43], [988, 43, 40, 0, 0.89], [1064, 42, 42, 0, 0.54]])
  loft(jacket, navy, [
    [606, 0, 0], [610, 131, 110, 0, 0.66], [636, 144, 114],
    [649, 153, 123, 0, 0.8], [661, 158, 127], [722, 149, 125],
    [790, 141, 119], [840, 152, 126], [897, 165, 125, 0, 0.95],
    [936, 151, 104, 0, 0.83], [958, 119, 87, 0, 0.62], [983, 45, 44, 0, 0.52],
  ], { steps: 48 })
  loft(jacket, ink, [[606, 132, 110], [609, 140, 115], [633, 145, 118], [640, 144, 117]])
  loft(jacket, orange, [[619, 144, 119], [625, 145, 119]])
  // Bright shoulder yoke with a wing-shaped lower edge.
  const peak = (p, angle, row) => {
    p[1] += Math.sin(angle) ** 2 * (row ? 0 : 50)
  }
  loft(jacket, cobalt, [
    [802, 161, 128], [897, 168, 130], [938, 154, 108], [969, 110, 85, 0, 0.72],
    [971, 65, 55, 0, 0.58],
  ], { shape: peak, steps: 48 })
  loft(jacket, ivory, [[786, 162, 129], [803, 164, 130]], {
    shape: (p, a) => peak(p, a, 0), steps: 48,
  })
  // The orange lining rises high behind the neck and rolls back at the edge.
  loft(jacket, orange, [
    [897, 64, 30, -108, 0.45], [917, 140, 48, -102, 0.8],
    [973, 156, 66, -82], [1013, 153, 68, -80], [1046, 105, 55, -75],
    [1048, 82, 44, -75, 0.75], [980, 64, 24, -81, 0.4],
  ])
  loft(jacket, orange, [
    [927, 112, 108, 0, 0.5], [937, 129, 121, 0, 0.8], [959, 142, 129], [984, 145, 131],
    [1005, 139, 127], [1015, 131, 120], [1020, 119, 109], [1018, 105, 98, 0, 0.82], [991, 54, 56, 0, 0.54],
  ], { steps: 52, shape(p, a) { p[1] -= 30 * Math.max(0, Math.cos(a)) ** 5 } })
  const zipper = [[0, 613, 118], [0, 662, 127], [0, 786, 125], [0, 813, 131], [0, 897, 130], [0, 913, 124]]
  cord(jacket, ink, 8, zipper)
  cord(jacket, periwinkle, 3, zipper.map(([x, y, z]) => [x, y, z + 6]))
  box(jacket, orange, [19, 45, 13], 5, [0, 893, 140])
  box(jacket, gold, [11, 12, 4], 2, [0, 883, 148])
  for (const s of [-1, 1]) {
    const slash = [[64 * s, 738, 112], [86 * s, 699, 106], [125 * s, 653, 80]]
    cord(jacket, ink, 8, slash)
    cord(jacket, cobalt, 4, slash.map(([x, y, z]) => [x - s * 8, y, z + 4]))
  }
  // Split sun emblem on the wearer's left.
  const crest = joint(jacket, 80, 876, 117)
  crest.rotation.y = 0.44
  for (const [x, color] of [[-14, gold], [10, ivory]]) {
    box(crest, color, [15, 39, 8], 4, [x, 0, 0]).rotation.z = -0.42
  }
}

function arm(torso, side) {
  const upper = joint(torso, 144 * side, 185)
  const lower = joint(upper, 0, -116)
  const hand = joint(lower, 0, -215)
  // Dropped shoulder and two wraparound stripes continue the chest chevron.
  loft(upper, cobalt, [
    [-157, 0, 0], [-148, 39, 39, 0, 0.6], [-118, 55, 54],
    [-84, 57, 59], [-12, 58, 69], [12, 51, 59], [33, 33, 42], [43, 0, 0],
  ])
  loft(upper, ivory, [[-90, 58, 60], [-69, 59, 63]])
  loft(upper, orange, [[-118, 56, 55], [-99, 58, 59]])
  loft(lower, navy, [
    [-195, 42, 41, 0, 0.7], [-184, 55, 54], [-170, 58, 58],
    [-160, 55, 53, 0, 0.8], [-151, 58, 58], [-83, 60, 61],
    [-28, 56, 56], [-11, 53, 53, 0, 0.8], [9, 45, 45, 0, 0.66], [36, 0, 0],
  ])
  loft(lower, ink, [[-222, 0, 0], [-220, 39, 40], [-216, 45, 45], [-189, 46, 46]])
  loft(lower, orange, [[-214, 46, 46], [-197, 47, 47]])
  sculptHand(hand, side, skin)
  return { upper, lower, hand }
}

function sneaker(foot, side) {
  loft(foot, ink, [[-90, 0, 0, 40], [-90, 66, 117, 40], [-86, 73, 125, 40], [-70, 74, 126, 40]])
  // Recessed chevrons are visible on the outsole in a seated pose.
  for (const z of [13, 51, 89]) {
    cord(foot, navy, 6, [[-44, -88, z], [0, -89, z + 15], [44, -88, z]])
  }
  box(foot, orange, [56, 5, 13], 2, [0, -90, -29])
  loft(foot, ivory, [
    [-75, 74, 125, 40], [-70, 77, 130, 40], [-47, 77, 129, 40],
    [-39, 73, 128, 40], [-36, 68, 122, 40, 0.68],
  ])
  loft(foot, cobalt, [
    [-43, 74, 128, 40], [-30, 74, 127, 40], [-16, 72, 124, 39], [-1, 67, 113, 34],
    [22, 62, 86, 18], [43, 60, 70, 6], [73, 63, 69], [84, 62, 64], [85, 45, 48, 0, 0.66],
  ])
  loft(foot, orange, [[-44, 75, 130, 40], [-27, 76, 130, 40], [-13, 72, 125, 40]], {
    start: -1.07, span: 2.14, steps: 18, shape(p, a) { p[1] -= 10 * a * a },
  })
  for (const [y, z] of [[6, 142], [21, 111], [36, 90]]) {
    cord(foot, ivory, 5, [[-44, y - 4, z - 19], [0, y, z], [44, y - 4, z - 19]])
  }
  loft(foot, orange, [[60, 64, 70], [68, 65, 71], [79, 64, 69]])
  box(foot, orange, [12, 38, 84], 5, [side * 68, -19, 14]).rotation.x = 0.38
}

function leg(root, side) {
  const upper = joint(root, side * 81, 630)
  const lower = joint(upper, 0, -267, 12)
  const foot = joint(lower, 0, -273, -12)
  loft(upper, ink, [
    [-336, 0, 0, 12], [-318, 46, 46, 12], [-293, 63, 65, 12], [-265, 68, 71, 12],
    [-233, 69, 72, 10], [-173, 73, 80, 5], [-77, 79, 86], [-18, 79, 86, 0, 0.73],
    [12, 77, 77, 0, 0.68], [64, 0, 0],
  ], { normals: kneeNormals(267) })
  const angle = side * 0.84
  box(upper, navy, [89, 108, 26], 11, [56 * side, -136, 59], angle)
  box(upper, cobalt, [96, 32, 29], 6, [58 * side, -97, 62], angle)
  box(upper, orange, [20, 40, 8], 3, [60 * side, -121, 76], angle)
  loft(lower, ink, [
    [-226, 49, 48, -12], [-197, 52, 53, -12, 0.63], [-185, 63, 61, -11],
    [-164, 67, 63, -10], [-147, 64, 64, -9, 0.77], [-134, 67, 66, -8],
    [-96, 69, 69, -6], [-45, 66, 68, -3], [0, 68, 71], [33, 58, 61], [55, 38, 43], [68, 0, 0],
  ], { normals: kneeNormals(0) })
  loft(lower, cobalt, [[-197, 56, 56, -12], [-191, 59, 58, -12]])
  sneaker(foot, side)
  return { upper, lower, foot }
}

function body({ compact }) {
  const root = new Group()
  root.userData.compact = compact
  const torso = joint(root, 0, 720)
  windbreaker(torso)
  loft(root, ink, [[540, 0, 0], [563, 132, 90], [613, 144, 104], [640, 136, 101], [695, 0, 0]])
  const arms = [-1, 1].map(side => arm(torso, side))
  const legs = [-1, 1].map(side => leg(root, side))
  batch(root, fabric())
  return { root, torso, arms, legs }
}

function face(head) {
  const paint = createFace(head, true, {
    skin: '#ffe4cf', ear: 0xffc499, rim: '#542c27', pupil: '#341b12bd', glint: '#ffde7ac8',
    cheek: '#ff744441', brow: '#283555',
    iris: [[0, '#26182e'], [0.47, '#733222'], [0.76, '#df7122'], [1, '#ffcb65']],
  })
  const headphones = joint(head, 0, 0)
  for (const side of [-1, 1]) {
    cord(headphones, navy, 13, [[side * 244, 150, 22], [side * 247, 220, 25],
      [side * 213, 307, 28], [side * 181, 364, 27]])
    const ear = joint(headphones, 216 * side, 114, 23)
    ear.rotation.z = -side * 1.39
    loft(ear, ink, [[-20, 43, 44], [0, 59, 61], [30, 60, 62], [46, 52, 52]])
    loft(ear, orange, [[28, 60, 63], [39, 61, 63], [47, 59, 61], [53, 56, 58], [56, 51, 52], [56, 45, 46]])
    loft(ear, navy, [[50, 47, 47], [59, 46, 46], [61, 38, 38], [62, 0, 0]])
    loft(ear, gold, [[61, 18, 18], [64, 16, 16], [68, 0, 0]], { steps: 16 })
  }
  batch(headphones, fabric())
  return paint
}

export class Yaochuan extends TianqingCharacter {
  constructor(options) {
    super(options, { kind: 'yaochuan', note: '曜川 · 3D', body, face, hair: sweptHair })
  }

  poseLegs(sit, lift, celebrate) {
    super.poseLegs(sit, lift, celebrate)
    const relaxed = (1 - sit) * (1 - lift) * (1 - celebrate)
    for (const [i, { upper, foot }] of this.rig.legs.entries()) {
      const tilt = (i ? 0.09 : -0.05) * relaxed
      upper.rotation.z = tilt
      foot.rotation.z = -tilt
      foot.rotation.y += (i ? 0.18 : -0.09) * relaxed
    }
  }

  poseArms(pose) {
    super.poseArms(pose)
    const relaxed = (1 - pose.sit) * (1 - pose.lift) * (1 - pose.think) * (1 - pose.celebrate)
    const [left, right] = this.rig.arms
    left.upper.rotation.z += 0.16 * relaxed * (1 - pose.wave)
    right.upper.rotation.z -= 0.06 * relaxed
    right.lower.rotation.x -= 0.44 * relaxed
    right.lower.rotation.z -= 0.47 * relaxed
    right.hand.rotation.z -= 0.22 * relaxed
  }
}
