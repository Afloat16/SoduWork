// A common sculpting space for the chick, its jersey and the ball.
// Profiles are rings, with no split at the back seam or per-frame geometry work.
import * as T from './vendor/three.module.min.mjs'
import { profile } from './tianqing/Surface.mjs'
import { plush } from './plush-coat.mjs'

const { PI, sin, cos, sign, abs } = Math
export const ballRadius = 104
// Character colors stay consistent across desktop themes and exported cards.
export const kit = {
  cream: 0xfff6e1, orange: 0xff6222, navy: 0x152d59, blue: 0x2462cb,
  down: 0xffd447, gold: 0xffb625, ink: 0x14111e
}
export const round = (n, power) => sign(n) * abs(n) ** power
export function group(parent, x = 0, y = 0, z = 0) {
  const node = new T.Group()
  node.position.set(x, y, z)
  parent.add(node)
  return node
}

export function shapes(compact) {
  const unit = new T.SphereGeometry(1, compact ? 16 : 36, compact ? 11 : 24)
  const detail = new T.SphereGeometry(1, compact ? 10 : 20, compact ? 7 : 14)
  const materials = new Map()
  function mesh(parent, geometry, color, x = 0, y = 0, z = 0) {
    const painted = !!geometry.attributes.color
    const key = painted ? color + '-tint' : color
    if (!materials.has(key)) {
      const material = new T.MeshStandardMaterial({
        color, vertexColors: painted, roughness: color === kit.ink ? 0.34 : 0.68
      })
      if (painted && color === kit.down) plush(material)
      materials.set(key, material)
    }
    const node = new T.Mesh(geometry, materials.get(key))
    parent.add(node)
    node.position.set(x, y, z)
    return node
  }
  function oval(parent, color, x, y, z, w, h, d) {
    const node = mesh(parent, Math.max(w, h, d) <= 36 ? detail : unit, color, x, y, z)
    node.scale.set(w, h, d)
    return node
  }
  function line(parent, color, width, controls, closed = false) {
    const path = new T.CatmullRomCurve3(controls.map(v => new T.Vector3(...v)), closed)
    const segments = (compact ? 2 : 5) * controls.length
    return mesh(parent, new T.TubeGeometry(path, segments, width, compact ? 5 : 9, closed), color)
  }
  function surface(parent, color, coords, indices, shades) {
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.Float32BufferAttribute(coords, 3))
    if (shades) geometry.setAttribute('color', new T.Float32BufferAttribute(shades, 3))
    geometry.setIndex(indices)
    geometry.computeVertexNormals()
    return mesh(parent, geometry, color)
  }
  // Section order goes from top to bottom, around from the front to the right.
  function loft(parent, color, steps, segments, section) {
    const coords = [], shades = [], indices = []
    const n = compact ? segments : segments * 2
    const m = compact ? steps : steps * 2
    for (let i = 0; i <= m; i++) {
      const ring = section(i / m)
      for (let j = 0; j < n; j++) {
        const [x, y, z, shade = 1] = ring(j * 2 * PI / n)
        coords.push(x, y, z)
        shades.push(shade, shade, shade)
        if (i === m) continue
        const a = i * n + j, b = i * n + (j + 1) % n
        indices.push(a, a + n, b, b, a + n, b + n)
      }
    }
    return surface(parent, color, coords, indices, shades)
  }
  function form(parent, color, controls, { steps = 14, segments = 20, power = 1, tilt = 0 } = {}) {
    return loft(parent, color, steps, segments, t => {
      const [y, w, d, z = 0, shade = 1] = profile(controls, t)
      return a => {
        const x = round(sin(a), power) * w
        return [x, y + tilt * x, z + d * round(cos(a), power), shade]
      }
    })
  }
  // Slice a flat design at each corner, then fit the strips to the fabric.
  // Even-odd filling also handles the open centre of the jersey's zero.
  function print(parent, color, points, project) {
    const coords = [], indices = []
    const levels = [...new Set(points.map(p => p[1]))].sort((a, b) => a - b)
    for (let i = 1; i < levels.length; i++) {
      const low = levels[i-1], high = levels[i]
      const edges = []
      for (let j = 0; j < points.length; j++) {
        const [x, y] = points[j], [u, v] = points[(j+1) % points.length]
        if (Math.min(y,v) <= low && Math.max(y,v) >= high) {
          edges.push(r => x + (u-x) * (r-y) / (v-y))
        }
      }
      const mid = (low + high) / 2
      edges.sort((a,b) => a(mid) - b(mid))
      for (let j = 0; j < edges.length; j += 2) {
        const k = coords.length / 3
        for (const y of [low, high]) {
          coords.push(...project(edges[j](y), y), ...project(edges[j+1](y), y))
        }
        indices.push(k, k+1, k+2, k+2, k+1, k+3)
      }
    }
    return surface(parent, color, coords, indices)
  }
  return { surface, oval, line, loft, form, print }
}
