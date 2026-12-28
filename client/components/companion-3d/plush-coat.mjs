import { BufferGeometry, Float32BufferAttribute, Vector3, mergeGeometries } from './vendor/three.module.min.mjs'

// Comb the nap in model space so it follows a turn. A coarse layer stays
// visible at desktop size. Fade the finer fibres before they alias in motion.
const fibres = `
  varying vec3 vCoat;
  float tuftNoise(vec2 p, float period) {
    vec2 cell = floor(p);
    vec2 f = fract(p);
    f = f*f*(3. - 2.*f);
    vec4 x = mod(cell.x + vec4(0.,1.,0.,1.), period);
    vec4 y = cell.y + vec4(0.,0.,1.,1.);
    vec4 h = fract(x*.1031 + y*.11369);
    h = fract(h*(h+19.19)*(h+31.17) + x*.071 + y*.321);
    return mix(mix(h.x,h.y,f.x),mix(h.z,h.w,f.x),f.y)-.5;
  }
`

const finish = `
  {
  float rim = 1. - clamp(dot(normalize(vViewPosition), normal),0.,1.);
  float density = .64;
  #ifdef PLUSH_FACE
    // Sweep up from the brows and out across the cheeks. Wrapping the
    // angular coordinate keeps the two sides of the polar map continuous.
    vec2 p = vCoat.xy + vec2(.001,34.);
    vec2 comb = vec2(p.x, p.y + 33.*smoothstep(70.,230.,abs(p.x)));
    float a = atan(comb.y,comb.x) * .15915494;
    vec2 flow = vec2(248.*a, (length(comb)-.45*vCoat.z)*.052);
    density = .84*smoothstep(9.,118.,length(p));
    #ifdef USE_MAP
      // On the hamster the eyes, whiskers and mouth share the face map.
      vec2 eyes = vec2(abs(p.x)-112.,p.y) / vec2(67.,65.);
      density *= smoothstep(.88,1.22,length(eyes));
    #endif
  #else
    vec2 flow = vec2(vCoat.x + .37*vCoat.z + .09*vCoat.y, vCoat.y - .32*vCoat.z) * vec2(.19,.076);
  #endif
  float softness = 1. - smoothstep(.49,1.65,length(fwidth(flow)));
  float clump = tuftNoise(flow*vec2(.25,.48),62.);
  flow.x += clump*2.3;
  float nap = tuftNoise(flow,248.);
  float thread = tuftNoise(flow*vec2(2.,1.4),496.);
  float pile = density * (.14*clump + softness*(.4*nap + .34*thread*softness));
  outgoingLight *= 1.015 + pile;
  outgoingLight += (diffuseColor.rgb + .13) * (.066 + .4*rim*rim) * (1. + pile);
  }
  #include <opaque_fragment>
`

export function plush(material, face = false) {
  if (face) material.defines = { ...material.defines, PLUSH_FACE: 1 }
  material.onBeforeCompile = shader => {
    shader.vertexShader = 'varying vec3 vCoat;\n' + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      #ifdef PLUSH_BIND
        vCoat = vec3(uv,0.);
      #else
        vCoat = position;
      #endif`)
    shader.fragmentShader = fibres + shader.fragmentShader.replace('#include <opaque_fragment>',finish)
  }
  return material
}

// Body.batch joins the rigid parts belonging to a joint into a single
// direct child mesh. Props on nested joints keep their own material.
export function brushJoints(material, ...joints) {
  for (const joint of joints) {
    for (const child of joint.children) if (child.isMesh) child.material = material
  }
}

export function bentCoat(material) {
  const fur = plush(material.clone())
  fur.defines = { ...fur.defines, PLUSH_BIND: 1 }
  return fur
}

// Grow a sparse fringe on the curved outline of a rigid head. Each tapered
// lock shares its root's colour, normal and (on the hamster) face UV. Merge
// once, with no translucent shell, per-frame uploads or extra draw calls.
export function fringe(mesh, compact, length, hairline = Infinity) {
  const g = mesh.geometry
  const { position, normal, color, uv } = g.attributes
  const points = [], normals = [], colors = [], uvs = [], indices = []
  const p = new Vector3(), n = new Vector3(), edge = new Vector3()
  const root = new Vector3(), tip = new Vector3()
  let seed = 751
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
  const count = compact ? 2000 : 7800
  const index = g.index.array
  for (let i = 0; i < count*5 && indices.length < count*3; i++) {
    const k = 3*Math.floor(random()*index.length/3)
    const a = index[k], b = index[k+1], c = index[k+2]
    const s = Math.sqrt(random()), u = 1-s, v = s*random(), w = s-v
    const sample = (attr, dim) => attr.array[a*attr.itemSize+dim]*u +
      attr.array[b*attr.itemSize+dim]*v + attr.array[c*attr.itemSize+dim]*w
    n.set(sample(normal,0),sample(normal,1),sample(normal,2)).normalize()
    if (Math.abs(n.z) > .65) continue
    p.set(sample(position,0),sample(position,1),sample(position,2))
    if (p.y > hairline) continue
    edge.set(n.y,-n.x,0).normalize()
    const span = length*(.28 + .72*random())
    const lean = span*(.9*(random()-.5) + n.x*.4)
    root.copy(p).addScaledVector(n,-2)
    tip.copy(p).addScaledVector(n,span).addScaledVector(edge,lean)
    const width = (compact ? 2.9 : 1.65)*(.55+.8*random())
    const tint = .8+.4*random()
    for (const side of [-1,1,0]) {
      const q = side ? root : tip
      points.push(q.x+side*width*edge.x,q.y+side*width*edge.y,q.z)
      normals.push(n.x,n.y,n.z)
      const light = tint*(side ? .92 : 1.28)
      colors.push(sample(color,0)*light,sample(color,1)*light,sample(color,2)*light)
      if (uv) uvs.push(sample(uv,0),sample(uv,1))
      indices.push(indices.length)
    }
  }
  const tufts = new BufferGeometry()
  tufts.setAttribute('position', new Float32BufferAttribute(points,3))
  tufts.setAttribute('normal', new Float32BufferAttribute(normals,3))
  tufts.setAttribute('color', new Float32BufferAttribute(colors,3))
  if (uv) tufts.setAttribute('uv', new Float32BufferAttribute(uvs,2))
  tufts.setIndex(indices)
  mesh.geometry = mergeGeometries([g,tufts])
  g.dispose()
  tufts.dispose()
}
