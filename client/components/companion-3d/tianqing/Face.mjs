// Adapted from tianqing-3d-pet 1.0.0, src/scene/tianqing/Face.js. See ../SOURCES.txt.
import * as THREE from '../vendor/three.module.min.mjs'
import { surface, profile } from './Surface.mjs'

// The nose, cheeks and eye sockets are part of the head mesh. The painted
// features use a planar UV on its front half, with the seam behind the ears.
const headProfile = [ // y, half width, front, back
  [32, 1, 0, -1], [52, 95, 84, -84], [109, 153, 144, -144],
  [176, 191, 185, -171], [253, 209, 198, -177], [320, 208, 196, -164],
  [370, 203, 202, -136], [407, 192, 204, -116], [440, 165, 195, -91],
  [465, 123, 179, -65], [481, 66, 158, -30], [490, 1, 93, 92],
]

function sculpt(u, v) {
  const [y, radius, front, back] = profile(headProfile, v)
  const theta = Math.PI * (u * 2 - 1)
  const x = radius * Math.sin(theta)
  const cos = Math.cos(theta)
  const dz = Math.sign(cos) * Math.abs(cos) ** 0.8
  let z = (front + back + (front - back) * dz) / 2
  if (cos > 0) {
    const relief = (cx, cy, w, h) => Math.exp(-(((Math.abs(x) - cx) / w) ** 2 + ((y - cy) / h) ** 2))
    z += 9 * relief(0, 382, 15, 12) + 5 * relief(0, 371, 23, 32)
      + 3 * relief(106, 396, 56, 28) - 3 * relief(89, 342, 61, 39)
  }
  return [x, y, z, 1, 0.5 + x / 512, cos > 0 ? 1 - y / 512 : 0]
}

function oval(ctx, fill, x, y, rx, ry) {
  ctx.fillStyle = fill
  ctx.beginPath()
  ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2)
  ctx.fill()
}

function blush(ctx, x, y, width, height, color) {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(width, height)
  const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  gradient.addColorStop(0, color)
  gradient.addColorStop(1, color.slice(0, 7) + '00')
  oval(ctx, gradient, 0, 0, 1, 1)
  ctx.restore()
}

// Draw in a mirrored frame with the outer corner to the right. Clip the
// iris against the eyelids so a blink occludes the pupil without squashing it.
function eye(ctx, side, x, y, blink, smile, worry, boy, palette) {
  ctx.save()
  ctx.scale(side, 1)
  ctx.translate(89, boy ? 335 : 349)
  ctx.scale(1, palette.eyeHeight ?? 1)
  ctx.fillStyle = palette.brow ?? (boy ? '#18233a' : '#448c8d')
  ctx.save()
  ctx.translate(0, (boy ? -74 : -92) - 12 * worry + 4 * smile)
  ctx.rotate(0.33 * worry - (palette.browTilt ?? (boy ? 0.10 : 0)))
  ctx.fill(new Path2D('M-49 1 Q-5 -14 44 10 Q6 0 -47 10 Z'))
  ctx.restore()

  if (blink > 0.88) {
    ctx.fillStyle = '#3e2020'
    ctx.fill(new Path2D('M-38 13 Q-5 -17 43 1 L54 -4 L49 3 L57 3 L47 11 Q2 -1 -38 18 Z'))
    ctx.restore()
    return
  }
  const shut = 9 - 13 * smile, open = 1 - blink
  const top = -41 * open + shut * blink, bottom = 41 * open + shut * blink
  const inner = -12 * open + (shut + 5) * blink
  const outer = -3 * open + (shut + 8) * blink + 6 * worry
  const arch = (ctx) => ctx.bezierCurveTo(-33, top - 7, 25, top - 12, 53, outer)
  ctx.beginPath()
  ctx.moveTo(-37, inner)
  arch(ctx)
  ctx.bezierCurveTo(55, bottom - 17 * open, 32, bottom, 0, bottom)
  ctx.bezierCurveTo(-28, bottom, -39, bottom - 23 * open, -37, inner)
  ctx.save()
  ctx.clip()
  const white = ctx.createLinearGradient(0, top, 0, bottom)
  white.addColorStop(0, '#bba3a5')
  white.addColorStop(0.44, '#fff6f1')
  white.addColorStop(1, '#fffbf4')
  ctx.fillStyle = white
  ctx.fillRect(-60, -70, 130, 130)
  const ix = side * x, iy = 2 - y
  const iris = ctx.createLinearGradient(0, iy - 43, 0, iy + 42)
  const tones = palette.iris ?? (boy
    ? [[0, '#071426'], [0.45, '#123345'], [0.76, '#16757d'], [1, '#69cab4']]
    : [[0, '#101b2a'], [0.36, '#005567'], [0.65, '#0fb1b3'], [1, '#80dcca']])
  for (const [stop, color] of tones) {
    iris.addColorStop(stop, color)
  }
  oval(ctx, palette.rim ?? '#12323b', ix, iy, 34, 43)
  oval(ctx, iris, ix, iy, 31, 41)
  oval(ctx, palette.pupil ?? '#022636bb', ix, iy - 4, 16, 23)
  // Keep the darker iris rim and a soft reflected arc at desktop size.
  blush(ctx, ix, iy + 27, 27, 14, palette.glint ?? '#b2f8cfbe')
  oval(ctx, '#ffffff', ix - 10 * side, iy - 20, 9.8, 10.4)
  oval(ctx, '#ffffffee', ix + 16 * side, iy + 12, 4.3, 4.3)
  ctx.restore()

  ctx.fillStyle = '#341b1b'
  ctx.beginPath()
  ctx.moveTo(-37, inner)
  arch(ctx)
  ctx.quadraticCurveTo(50, outer + 5, 44, outer + 15 * open)
  ctx.lineTo(boy ? 53 : 63, outer - 3)
  ctx.bezierCurveTo(44, outer - 1, 38, top - 19, 4, top - 10)
  ctx.quadraticCurveTo(-30, top - 11, -37, inner)
  ctx.fill()
  ctx.lineWidth = 2.3
  ctx.strokeStyle = '#442321'
  const lashes = boy ? [] : [[17, 1], [32, 7], [45, 20]]
  for (const [a, b] of lashes) {
    const base = top - 6 + b * open
    ctx.beginPath()
    ctx.moveTo(a, base + 2)
    ctx.lineTo(a + a / 6, base - 6)
    ctx.stroke()
  }
  ctx.strokeStyle = '#a65b464d'
  ctx.beginPath()
  ctx.moveTo(-31, top - 5)
  ctx.quadraticCurveTo(-15, top - 21, 8, top - 14)
  ctx.stroke()
  ctx.restore()
}

function lips(ctx, mouth, smile, worry) {
  const w = 27 + smile * 8 - worry * 5 - mouth * 3
  const corner = 424 - smile * 5 + worry * 4 - mouth * 11
  const center = 434 + smile * 2 - worry * 18 - mouth * 25
  ctx.beginPath()
  ctx.moveTo(-w, corner)
  ctx.bezierCurveTo(-w * 0.63, center - 6 * mouth, w * 0.63, center - 6 * mouth, w, corner)
  ctx.bezierCurveTo(w * 0.6, center + mouth * 50, -w * 0.6, center + mouth * 50, -w, corner)
  ctx.fillStyle = '#882f33'
  ctx.fill()
  ctx.strokeStyle = '#a14d37'
  ctx.lineWidth = 3.7
  ctx.stroke()
  if (mouth > 0.15) {
    ctx.save()
    ctx.clip()
    oval(ctx, '#ff8c82', 0, center + mouth * 35, w, mouth * 17)
    oval(ctx, '#fff6ee', 0, center - 6, w * 0.84, mouth * 9)
    ctx.restore()
  }
}

export function createFace(parent, boy = false, palette = {}) {
  const { compact } = parent.userData
  const canvas = document.createElement('canvas')
  // Keep the same 512-unit drawing coordinates and eye/mouth motion. At desktop
  // scale the face occupies a fraction of the 72 or 96 CSS pixel wide canvas.
  canvas.width = canvas.height = compact ? 256 : 768
  const ctx = canvas.getContext('2d')
  ctx.scale(canvas.width / 512, canvas.height / 512)
  ctx.translate(256, 0)
  ctx.lineCap = 'round'
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  // Retain trilinear minification. At desktop size the eyelids and brows
  // are only a few pixels high even though the source is up to 768 px.
  surface(parent, new THREE.MeshStandardMaterial({
    map, roughness: 0.86, color: 0xb5b5b5, emissiveMap: map, emissive: 0xbdbdbd,
  }), compact ? 48 : 128, compact ? 32 : 78, sculpt)
  // Form the outer rim and warm recessed ear in one mesh per side.
  const skin = new THREE.MeshStandardMaterial({ color: palette.ear ?? 0xffd4ba, vertexColors: true })
  const cup = [[0, 3, .5], [.43, 7, .59], [.57, 15, .82], [.7, 21, 1],
    [.88, 16, 1], [1, 2, .96], [.89, -13, .84], [.54, -24, .73], [0, -27, .69]]
  for (const side of [-1, 1]) {
    const mesh = surface(parent, skin, compact ? 12 : 24, compact ? 8 : 16, (u, v) => {
      const [radius, z, shade] = profile(cup, v)
      const a = 2 * Math.PI * u
      return [38 * radius * Math.cos(a), 469 - 48 * radius * Math.sin(a), z, shade]
    })
    mesh.position.set(side * 205, 112, 24)
    mesh.rotation.y = side * .69
    mesh.rotation.z = -side * 0.37
  }
  let last = ''
  return ({ lookX, lookY, blink, mouth, smile, worry }) => {
    // Reuse the uploaded texture between changes, including most idle frames.
    const x = Math.round(lookX * 16), y = Math.round(lookY * 12)
    const key = [x, y, blink, mouth, smile, worry].map(n => Math.round(n * 32)).join(',')
    if (key === last) return
    last = key
    ctx.fillStyle = palette.skin ?? '#ffe7d6'
    ctx.fillRect(-256, 0, 512, 512)
    blush(ctx, 0, 124, 330, 208, '#af574541')
    for (const side of [-1, 1]) {
      blush(ctx, side * 129, 397, 72, 40, palette.cheek ?? '#ff69555c')
      blush(ctx, side * 100, 307, 83, 39, '#c864503c')
      eye(ctx, side, x, y, blink, smile, worry, boy, palette)
    }
    blush(ctx, 0, 387, 17, 14, '#e589687d')
    lips(ctx, mouth, smile, worry)
    map.needsUpdate = true
  }
}
