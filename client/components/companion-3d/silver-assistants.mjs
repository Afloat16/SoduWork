import { DoubleSide, MeshStandardMaterial } from './vendor/three.module.min.mjs'
import { TianqingCharacter } from './tianqing/TianqingCharacter.mjs'
import { batch, box, cord, createBody, joint, loft } from './tianqing/Body.mjs'
import { createFace } from './tianqing/Face.mjs'
import { createHair } from './tianqing/Hair.mjs'
import { silverHair } from './yaochuan-hair.mjs'

const white = 0xf1f7ff, blue = 0x508ad6, basalt = 0x384762
const palette = {
  [0xfffcfa]: white, [0x62cacc]: 0x87baf4, [0x444b5a]: 0x344467,
  [0xf3f669]: blue, [0x2c878e]: 0x688ec1, [0x535867]: 0x474f64,
  [0xffe0ca]: 0xffe8da, [0xa5992c]: basalt,
}

function trainers(foot, side) {
  loft(foot, basalt, [[-90, 0, 0, 40], [-90, 66, 117, 40], [-87, 73, 125, 40], [-78, 74, 126, 40]])
  for (const z of [12, 50, 88]) {
    box(foot, blue, [86, 5, 12], 2, [0, -90, z], 0, 0)
  }
  box(foot, 0x6ce2fc, [52, 5, 15], 2, [0, -90, -32], 0, 0)
  loft(foot, white, [[-80, 74, 126, 40, 0.85],
    [-72, 74, 126, 40], [-51, 74, 127, 40], [-46, 70, 126, 40]])
  loft(foot, blue, [
    [-50, 72, 126, 40], [-39, 73, 127, 40], [-18, 68, 121, 39], [-1, 65, 110, 33],
    [22, 62, 86, 18], [43, 60, 70, 6], [73, 63, 69], [84, 62, 64], [85, 44, 48, 0, 0.66],
  ])
  loft(foot, white, [[-48, 73, 128, 40], [-30, 74, 129, 40], [-22, 71, 125, 40]], {
    start: -1.04, span: 2.08, steps: 18, shape(p, a) { p[1] -= 16 * a * a },
  })
  for (const [y, z] of [[5, 140], [22, 111], [39, 86]]) {
    cord(foot, white, 6, [[-44, y - 4, z - 19], [0, y, z], [44, y - 4, z - 19]])
  }
  box(foot, 0x9ef6f0, [11, 20, 82], 4, [side * 68, -22, 19]).rotation.x = 0.37
  loft(foot, white, [[68, 51, 54, 0, 0.62], [111, 53, 55], [116, 50, 54], [116, 44, 48]])
}

// An octagonal illuminated core on both sides of the jacket. The shared
// emissive material pulses without adding any lights or post-processing passes.
function chestLight(torso) {
  const light = joint(torso, 0, 116, 0)
  for (const side of [-1, 1]) {
    const gem = loft(light, 0x79ffee, [
      [-10, 54, 64, 0, 0.42], [0, 60, 68, 0, 0.65], [5, 56, 64, 0, 1.2],
      [6, 50, 58, 0, 0.58], [7, 44, 52, 0, 1.35], [9, 40, 47, 0, 0.58],
      [11, 21, 25], [15, 14, 17, 0, 3.3], [16, 0, 0, 0, 4],
    ], { steps: 8 })
    gem.rotation.x = side * Math.PI / 2
    gem.position.z = side === 1 ? 122 : -127
  }
  const material = new MeshStandardMaterial({
    vertexColors: true, side: DoubleSide, emissive: 0x30fff7, roughness: 0.25,
  })
  batch(light, material)
  return material
}

function scout(root) {
  // Keep the rotors behind the hand's arc, even in the two-arm cheer.
  const drone = joint(root, 462, 1080, -235)
  const rotors = []
  box(drone, white, [129, 100, 92], 32, [0, 2, 0])
  box(drone, basalt, [107, 77, 36], 17, [0, 0, 40])
  for (const side of [-1, 1]) {
    box(drone, 0x70ffff, [15, 27, 5], 2, [side * 20, 4, 59], 0, 0)
    box(drone, white, [68, 22, 32], 9, [side * 76, 18, 0]).rotation.z = side * 0.28
    box(drone, basalt, [25, 27, 26], 8, [side * 102, 35, 0])
    box(drone, basalt, [17, 48, 21], 6, [side * 39, -57, 0]).rotation.z = side * 0.21
    box(drone, blue, [27, 15, 56], 7, [side * 45, -76, 0])
    const rotor = joint(drone, side * 102, 53)
    box(rotor, basalt, [119, 7, 17], 3, [0, 0, 0])
    box(rotor, blue, [17, 8, 119], 3, [0, 0, 0])
    rotors.push(rotor)
  }
  batch(drone, new MeshStandardMaterial({ vertexColors: true, roughness: 0.52 }))
  return (t, work, listen, cheer, sleep) => {
    const bob = Math.sin(t * 2.8)
    drone.position.x = 462 + 17 * Math.sin(t * 1.2) + 19 * cheer
    drone.position.y = 1080 + 26 * bob - 164 * work - 220 * listen * (1 - cheer) + 118 * cheer - 405 * sleep
    drone.rotation.set(0.12 + 0.07 * bob + 0.32 * work, -0.23 - 0.13 * work, 0.08 * Math.sin(t * 1.8))
    rotors[0].rotation.y = t * 12
    rotors[1].rotation.y = -t * 12
  }
}

class SilverAssistant extends TianqingCharacter {
  constructor(options, boy) {
    super(options, {
      kind: boy ? 'silver-boy' : 'silver-girl',
      note: boy ? '银蓝助手 · 男' : '银蓝助手 · 女',
      body: quality => createBody({ ...quality, palette, shorts: boy, shoes: trainers }),
      hair: boy ? silverHair : head => createHair(head, 0xcedcf7),
      face: head => createFace(head, boy, {
        skin: '#fff0e7', ear: 0xffdfd2, cheek: boy ? '#ff695542' : '#ff695564', brow: boy ? '#465979' : '#7787a4',
        eyeHeight: boy ? 0.91 : 1, browTilt: boy ? 0.18 : 0,
        iris: boy
          ? [[0, '#0f1b35'], [0.42, '#214e80'], [0.73, '#228fca'], [1, '#6ce2fc']]
          : [[0, '#102438'], [0.38, '#175762'], [0.69, '#21b0ae'], [1, '#7ee4dc']],
      }),
    })
    this.core = chestLight(this.rig.torso)
    this.scout = scout(this.rig.root)
  }

  update(dt, pose = {}) {
    super.update(dt, pose)
    if (!this.scout) return
    const work = this.weights.think
    this.core.emissiveIntensity = 0.42 + 0.16 * Math.sin(this.time * 3) + 0.16 * work
    this.scout(this.time, work, this.weights.listen, Math.max(pose.wave ?? 0, pose.cheer ?? 0), pose.sleep ?? 0)
  }
}

export class SilverBoy extends SilverAssistant {
  constructor(options) { super(options, true) }
}

export class SilverGirl extends SilverAssistant {
  constructor(options) { super(options, false) }
}
