// Adapted from tianqing-3d-pet 1.0.0, src/scene/tianqing/Surface.js. See ../SOURCES.txt.
import * as THREE from '../vendor/three.module.min.mjs'

// Cross sections use the character sheet's pixel scale. A head-local y of 0
// is the crown, 469 is the neck joint. Transform into Three's Y-up space here.
export function surface(parent, material, columns, rows, sample) {
  const positions = [], colors = [], uvs = [], indices = []
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      const u = i / columns, v = j / rows
      const [x, y, z, shade = 1, s = u, t = v] = sample(u, v)
      positions.push(x, 469 - y, z)
      colors.push(shade, shade, shade)
      uvs.push(s, t)
      if (!i || !j) continue
      const a = (j - 1) * (columns + 1) + i - 1
      const b = a + columns + 1
      indices.push(a, b, a + 1, b, b + 1, a + 1)
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  const mesh = new THREE.Mesh(geometry, material)
  parent.add(mesh)
  return mesh
}

// Uniform Catmull-Rom interpolation of the whole profile, including the
// changing width, depth and curvature of a lock of hair.
export function profile(sections, t) {
  const x = t * (sections.length - 1)
  const i = Math.min(sections.length - 2, Math.floor(x))
  const a = sections[i - 1] || sections[i], b = sections[i]
  const c = sections[i + 1], d = sections[i + 2] || c
  const f = x - i
  return b.map((v, k) => {
    const inSlope = (c[k] - a[k]) / 2, outSlope = (d[k] - v) / 2
    return v + f * (inSlope + f * (3 * (c[k] - v) - 2 * inSlope - outSlope +
      f * (2 * (v - c[k]) + inSlope + outSlope)))
  })
}
