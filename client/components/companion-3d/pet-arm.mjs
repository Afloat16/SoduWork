import { Color, Float32BufferAttribute, Group, MathUtils, Vector3 } from './vendor/three.module.min.mjs'
import { joint, loft } from './tianqing/Body.mjs'
import { oval, graphite, silver } from './office-pet-face.mjs'

export function otterArm(body, side) {
  const hand = joint(body,0,0)
  oval(hand,graphite,0,0,0,58,56,51,20)
  // Pads face inward in the neutral pose and rotate out as a single unit.
  const pads = joint(hand,0,0)
  oval(pads,0xffa39c,0,5,49,27,21,6,14)
  for (let i=-1;i<=1;i++) {
    const y = -40+Math.abs(i)*9
    oval(hand,graphite,i*32,y,9,23,29,37,16)
    oval(pads,0xffb6ac,i*29,y-6,45,11,14,6,12)
  }

  return sweep(body,side,hand,new Vector3(side*154,267,92),silver,graphite,1.78)
}

export function hamsterArm(body,side,hand,fur,cream) {
  return sweep(body,side,hand,new Vector3(side*181,314,105),fur,cream,1.5)
}

// Fur runs continuously from shoulder to paw. Precompute topology, colors
// and ring samples once so waving never rebuilds the geometry.
function sweep(body,side,hand,shoulder,coat,paw,curve) {
  const compact = body.userData.compact
  const cols = compact?16:30, count = compact?14:25
  const rings = []
  for (let i=0;i<=5;i++) {
    const a = Math.PI*.1*i
    rings.push({s:0, distance:-68*Math.cos(a), radius:68*Math.sin(a), slope:Math.cos(a)/Math.max(.01,Math.sin(a))})
  }
  for (let i=1;i<=count;i++) {
    const s = i/count
    // Taper the last ring inside even the smaller hamster palm.
    rings.push({s, distance:0, radius:68+2*s-39*s**3, slope:2-117*s*s})
  }
  const shell = new Group()
  const arm = loft(shell,silver,rings.map((_,i) => [i,1,1]),{steps:cols})
  const {color,position,normal} = arm.geometry.attributes
  if (globalThis.WebGL2RenderingContext) {
    position.setUsage(WebGL2RenderingContext.DYNAMIC_DRAW)
    normal.setUsage(WebGL2RenderingContext.DYNAMIC_DRAW)
  }
  // Include the whole reach of a wave, so animated wrists remain pickable.
  arm.geometry.computeBoundingSphere()
  arm.geometry.boundingSphere.set(new Vector3(side*193,336,145),440)
  const fur = new Color(coat), tip = new Color(paw), tint = new Color()
  const circle = Array.from({length:cols},(_,j) => {
    const a = 2*Math.PI*j/cols
    return [Math.sin(a),Math.cos(a)]
  })
  // Bind the coat to ring coordinates, not the changing world-space bend.
  const uv = []
  for (const [i,{s,distance,radius}] of rings.entries()) {
    tint.copy(fur).lerp(tip,MathUtils.smoothstep(s,.38,.93))
    for (let j=0;j<cols;j++) {
      color.setXYZ(i*cols+j,tint.r,tint.g,tint.b)
      uv.push(radius*circle[j][0],s*235+distance+radius*circle[j][1]*.36)
    }
  }
  arm.geometry.setAttribute('uv',new Float32BufferAttribute(uv,2))
  const elbow = joint(body,0,0)
  const arc = new Vector3(), offset = new Vector3(), control = new Vector3()
  const center = new Vector3(), tangent = new Vector3(), radial = new Vector3()
  const first = new Vector3(1,0,0), across = new Vector3(), around = new Vector3()
  function bend(x,y,z,hx,hy,hz) {
    elbow.position.set(x,y,z)
    hand.position.set(hx,hy,hz)
    control.lerpVectors(shoulder,hand.position,.5).lerp(elbow.position,curve)
    arc.subVectors(control,shoulder)
    offset.subVectors(hand.position,control)
    across.copy(first)
    for (let i=0;i<rings.length;i++) {
      const {s,distance,radius,slope} = rings[i]
      tangent.lerpVectors(arc,offset,s)
      const length = Math.max(.01,tangent.length())
      tangent.multiplyScalar(1/length)
      center.copy(shoulder).addScaledVector(arc,s*(2-s)).addScaledVector(offset,s*s)
        .addScaledVector(tangent,distance)
      // Parallel transport keeps the foreleg from twisting across a gesture.
      if (Math.abs(tangent.dot(across))>.999) {
        if (Math.abs(tangent.y)<.8) across.set(0,1,0)
        else across.set(0,0,1)
      }
      around.crossVectors(across,tangent).normalize()
      across.crossVectors(tangent,around)
      if (!i) first.copy(across)
      const slopeY = s ? slope/(2*length) : slope
      for (let j=0;j<cols;j++) {
        const [a,b] = circle[j]
        const k = i*cols+j
        radial.copy(across).multiplyScalar(a).addScaledVector(around,b)
        position.setXYZ(k,center.x+radius*radial.x,center.y+radius*radial.y,center.z+radius*radial.z)
        radial.addScaledVector(tangent,-slopeY).normalize()
        normal.setXYZ(k,radial.x,radial.y,radial.z)
      }
    }
    position.needsUpdate = normal.needsUpdate = true
  }
  return {arm,elbow,hand,bend}
}
