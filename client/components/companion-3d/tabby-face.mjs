import * as T from './vendor/three.module.min.mjs'
import { profile } from './tianqing/Surface.mjs'
import { joint, tint } from './tabby-forms.mjs'
import { fringe, plush } from './plush-coat.mjs'

const { smoothstep } = T.MathUtils
const lidColor = new T.Color(0x5c2517)
const { PI, sin, cos, sqrt, max } = Math
const ginger = 0xffaf5b, cocoa = 0x5c251c
const cheek = v => 301 * (1 - 0.113*v + 0.032*v*v + .012*v**4)
const depth = (x, y) => 246 * sqrt(max(0, 1 - (x / cheek(y/229))**2 - (y/229)**2))

// Draw the stripes and blaze directly in head space. They stay smooth on the
// compact mesh, with no decal shells, texture transfers or per-frame painting.
function tabbyPattern(head) {
  const face = plush(head.material.clone(),true)
  const applyCoat = face.onBeforeCompile
  face.onBeforeCompile = shader => {
    applyCoat(shader)
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      vec2 p = vec2(abs(vCoat.x), vCoat.y);
      float front = smoothstep(-120., 80., vCoat.z);
      vec2 center = (p - vec2(0., 231.)) / vec2(27., 102.);
      vec2 outer = (p - vec2(66. + .25*(p.y-122.), 216.)) / vec2(22., 81.);
      float crown = min(length(center), length(outer));
      vec2 flank = vec2((p.x-309.)/106., (p.y + 26. - .19*(p.x-240.))/20.);
      float cheeks = min(length(flank), length(flank + vec2(.15, 3.05)));
      float band = min(crown, cheeks);
      float edge = max(.09, fwidth(band)*.65);
      diffuseColor.rgb *= mix(vec3(1.), vec3(.66, .37, .24), front*(1.-smoothstep(1.-edge,1.+edge,band)));
      float muzzle = -98. - .06*p.x + 91.*exp(-p.x*p.x/6250.) + 12.*exp(-pow(abs(p.x-110.)/77.,2.));
      float white = front * (1. - smoothstep(muzzle-23., muzzle+23., p.y));
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1., .94, .88), white);
      float blush = length((p - vec2(170.,-82.)) / vec2(65.,34.));
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1., .25, .22), .59*front*(1.-smoothstep(.12,1.2,blush)));
      vec2 socket = (p-vec2(110.,-25.))/vec2(72.,71.);
      diffuseColor.rgb *= 1.-.18*front*(1.-smoothstep(.66,1.25,length(socket)));
    `)
  }
  head.material = face
}

function ear(head, side, build) {
  const pivot = joint(head, side*181, 151, -6)
  pivot.rotation.y = side*.17
  const edge = new T.CatmullRomCurve3([
    [94,-107], [96,-8], [76,98], [45,135], [6,131],
    [-65,98], [-121,30], [-121,-49], [-18,-98]
  ].map(([x,y]) => new T.Vector3(side*x,y,0)), true)
  const shell = [
    [.01,35,0xff947e], [.46,55,0xffae92], [.61,67,0xffb3a7],
    [.68,74,0xffd395], [.77,79,0xffbf73], [.94,62,ginger],
    [1,31,0xf79446], [.96,-18,0xf59447], [.72,-60,ginger], [.01,-78,ginger]
  ]
  build(pivot, ({ rings }) => {
    rings(28, shell.length-1, t => {
      const k = t*(shell.length-1), i = Math.min(shell.length-2, Math.floor(k))
      const [r,z,color] = shell[i], [r2,z2,color2] = shell[i+1]
      const scale = r + (r2-r)*(k-i)
      const shade = tint(color, color2, k-i)
      return a => {
        const p = edge.getPoint(side > 0 ? a/(2*PI) : 1-a/(2*PI))
        return [p.x*scale, p.y*scale, z + (z2-z)*(k-i), shade]
      }
    })
  }, true)
  return pivot
}

export function tabbyFace(body, build, compact) {
  const head = joint(body, 0, 675, 12)
  const ears = [-1,1].map(side => ear(head, side, build))
  const face = build(head, ({ rings }) => {
    rings(52, 33, t => {
      const v = cos(PI*t), r = sin(PI*t)
      const color = tint(0xffbc72, 0xf89146, t)
      return a => [cheek(v)*r*sin(a), 229*v, 246*r*cos(a), color]
    })
  }, true)
  tabbyPattern(face)
  fringe(face,compact,14)
  build(head, ({ form, oval, stroke }) => {
    // Pink rounded triangle at the end of the raised ivory muzzle.
    form([[-42,1,1,252], [-45,18,11,250], [-54,21,13,248],
      [-65,13,11,248], [-71,1,1,246]], 0xf87771, 16, 10)
    oval(0xffd4bd, -6,-48,260, 6,3,2)
    stroke(cocoa, 3.1, [[0,-63,245],[0,-76,236],[0,-87,231]])
    for (const side of [-1,1]) {
      const path = [[0,-84],[16,-96],[36,-99],[56,-86]]
      stroke(cocoa, 3.4, path.map(([x,y]) => [side*x,y,depth(x,y)+3]), 12)
      const arch = [[72,65],[95,80],[117,79],[136,64]]
      stroke(0xc47234, 5.1, arch.map(([x,y]) => [side*x,y,depth(x,y)+2]), 10)
    }
  })

  const eyes = [], lids = joint(head), mouth = joint(head, 0, -88, 227)
  for (const side of [-1,1]) {
    const eye = joint(head, side*110, -25, depth(110,-25)-2)
    eye.rotation.y = side*.27
    build(eye, ({ oval, rings }) => {
      // A single corneal dome with an amber lower iris and a dark upper lid.
      // The continuous rim avoids the rings of intersecting spheres on turns.
      rings(32, 15, t => {
        const sections = [[.01,33],[.38,31],[.6,27],[.73,23],[.79,20],
          [.84,18],[.91,14],[.97,8],[1,3],[.94,-12],[.01,-18]]
        const [r,z] = profile(sections,t)
        return a => {
          const u = r*cos(a), v = r*sin(a)
          const glint = smoothstep(-v,-.45,.95)
          const iris = tint(0x311c25,0xb56632,glint**2)
          const shade = tint(0x22151b,0x351c1b,glint).lerp(iris,smoothstep(r,.48,.68))
          const rim = tint(0xffebcd,0x612411,smoothstep(v,-.08,.46))
          shade.lerp(rim, smoothstep(r,.78-.08*v,.87-.08*v)).lerp(lidColor,smoothstep(r,.9,.99)*smoothstep(v,-.42,.22))
          return [u*57-side*7*(1-r*r), v*57 - 2*(1-r*r), z*.68 - 1, shade]
        }
      })
      oval(0xffffff,-15,17,21,11,11,4,0,12)
      oval(0xffddb4,16,-18,19,5.5,5.5,3,0,8)
    })
    eyes.push(eye)
  }
  build(lids, ({ stroke }) => {
    for (const side of [-1,1]) {
      const arc = [[62,-15],[86,-27],[117,-30],[153,-10]]
      stroke(cocoa, 6.8, arc.map(([x,y]) => [side*x,y,depth(x,y)+5]), 12)
    }
  })
  build(mouth, ({ oval }) => {
    oval(cocoa, 0,-19,-3, 35,29,12, 0,16)
    oval(0xfa7773, 0,-30,6, 24,14,6, 0,12)
  })
  return { head, eyes, lids, mouth, ears }
}
