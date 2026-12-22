import * as T from './vendor/three.module.min.mjs'
import { profile } from './tianqing/Surface.mjs'

const { PI, sin, cos } = Math
export const tint = (a, b, t) => new T.Color(a).lerp(new T.Color(b), T.MathUtils.clamp(t, 0, 1))

export function joint(parent, x = 0, y = 0, z = 0) {
  const node = new T.Group()
  node.position.set(x, y, z)
  parent.add(node)
  return node
}

// Bake every rigid part of a joint (including gradients and markings) into
// one indexed mesh. No textures, dynamic geometry or canvas work during poses.
export function pandaForms(compact) {
  const material = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.82 })
  // Anchor the fine nap to the undeformed mesh, so it travels with the fur.
  // Fade subpixel detail on small overlays instead of adding transparent shells.
  const plush = material.clone()
  plush.onBeforeCompile = shader => {
    const varying = 'varying vec3 vCoat;\n'
    shader.vertexShader = varying + shader.vertexShader.replace('#include <begin_vertex>',
      '#include <begin_vertex>\nvCoat = position * vec3(.24, .125, .24);')
    shader.fragmentShader = varying + shader.fragmentShader.replace('#include <opaque_fragment>', `
      vec3 grain = fract(floor(vCoat + .38 * vCoat.zxy) * vec3(.1031, .11369, .13787));
      grain += dot(grain, grain.yzx + 19.19);
      float strand = fract((grain.x + grain.y) * grain.z) - .5;
      float detail = 1. - smoothstep(.7, 2., length(fwidth(vCoat)));
      float rim = 1. - max(dot(normalize(vViewPosition), normal), 0.);
      outgoingLight *= 1. + .18 * detail * strand;
      outgoingLight += (.038 + .2 * diffuseColor.rgb) * rim * rim;
      #include <opaque_fragment>`)
  }
  const detail = compact ? 1 : 2
  function build(parent, sculpt, coat = false) {
    const positions = [], colors = [], indices = []
    const paint = new T.Color()
    function rings(columns, rows, sample) {
      const n = columns * detail, m = rows * detail
      const start = positions.length / 3
      for (let i = 0; i <= m; i++) {
        const section = sample(i / m)
        for (let j = 0; j < n; j++) {
          const [x, y, z, color] = section(j * 2 * PI / n)
          positions.push(x, y, z)
          paint.set(color)
          colors.push(paint.r, paint.g, paint.b)
          if (i === m) continue
          const a = start + i * n + j, b = start + i * n + (j + 1) % n
          indices.push(a, a+n, b, b, a+n, b+n)
        }
      }
    }
    function oval(color, x, y, z, w, h, d, tilt = 0, segments = 10) {
      rings(segments, Math.ceil(segments * 0.65), t => {
        const r = sin(t * PI), v = h * cos(t * PI)
        return a => {
          const u = w * r * sin(a)
          return [x + u*cos(tilt) - v*sin(tilt), y + v*cos(tilt) + u*sin(tilt), z + d*r*cos(a), color]
        }
      })
    }
    function form(controls, color, columns = 16, rows = 12) {
      rings(columns, rows, t => {
        const [y, w, d, z = 0, x = 0, tilt = 0] = profile(controls, t)
        const shade = typeof color === 'function' ? color(t) : color
        return a => [x + w*sin(a), y + tilt*sin(a), z + d*cos(a), shade]
      })
    }
    function stroke(color, r, points, segments = 8) {
      const path = new T.CatmullRomCurve3(points.map(p => new T.Vector3(...p)))
      const frames = path.computeFrenetFrames(segments * detail, false)
      rings(6, segments, t => {
        const i = Math.round(t * segments * detail)
        const p = path.getPointAt(t), n = frames.normals[i], b = frames.binormals[i]
        const radius = r * Math.min(1, 0.08 + sin(PI*t) * 2.5)
        return a => {
          const q = p.clone().addScaledVector(n, radius*cos(a)).addScaledVector(b, -radius*sin(a))
          return [q.x, q.y, q.z, color]
        }
      })
    }
    sculpt({ rings, oval, form, stroke })
    const geometry = new T.BufferGeometry()
    geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3))
    geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 3))
    geometry.setIndex(indices)
    geometry.computeVertexNormals()
    const mesh = new T.Mesh(geometry, coat ? plush : material)
    parent.add(mesh)
    return mesh
  }
  return build
}
