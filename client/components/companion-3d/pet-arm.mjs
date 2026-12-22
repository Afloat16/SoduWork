import { Color, Group, MathUtils, Vector3 } from './vendor/three.module.min.mjs'
import { joint, loft } from './tianqing/Body.mjs'
import { oval, graphite, silver } from './office-pet-face.mjs'

// A single continuous sleeve follows the shoulder, elbow and wrist. Precompute
// topology, fur colours and the ring samples once. No per-pose geometry rebuild.
export function otterArm(body, side) {
  const hand = joint(body,0,0)
  oval(hand,graphite,0,0,0,54,51,47,20)
  for (let i=-1;i<=1;i++) oval(hand,graphite,i*27,-26+3*Math.abs(i),26,20,27,25,16)
  oval(hand,graphite,-side*36,5,21,21,29,23,16)

  return sweep(body,side,hand,new Vector3(side*177,419,59))
}

export function shirtSleeve(body,side,hand,suit,cuff) {
  return sweep(body,side,hand,new Vector3(side*211,463,43),suit,cuff)
}

function sweep(body,side,hand,shoulder,suit,cuff) {
  const compact = body.userData.compact
  const cols = compact?16:30, count = compact?14:25
  const rings = []
  for (let i=0;i<=5;i++) {
    const a = Math.PI*.1*i
    rings.push({s:0, distance:-68*Math.cos(a), radius:68*Math.sin(a), slope:Math.cos(a)/Math.max(.01,Math.sin(a))})
  }
  // The turned-back cuff is part of the sweep. Its edge stays perpendicular
  // to the wrist when the animal raises a paw to its cheek.
  if (suit) {
    for (let i=1;i<=count;i++) {
      const s=.764*i/count
      rings.push({s,distance:0,radius:68-8*s*s,slope:-16*s})
    }
    for (const [s,radius,slope,shade] of [
      [.775,62,-10,.86],[.78,62,120,.75],[.783,64,185,.93],[.794,65,32,1],
      [.808,65,0,1],[.902,61,-29,1],[.925,59,-60,1],[.94,55,-300,.96],
      [.942,41,-700,.83],[.941,35,-700,.68],[.941,1,-700,.5],
    ]) rings.push({s,distance:0,radius,slope,shade})
  } else for (let i=1;i<=count;i++) {
    const s = i/count
    rings.push({s, distance:0, radius:68+2*s-29*s**3, slope:2-87*s*s})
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
  const fur = new Color(suit || silver), dark = new Color(cuff || graphite), tint = new Color()
  const circle = Array.from({length:cols},(_,j) => {
    const a = 2*Math.PI*j/cols
    return [Math.sin(a),Math.cos(a)]
  })
  for (const [i,{s}] of rings.entries()) {
    if (suit) tint.copy(s<.783 ? fur : dark).multiplyScalar(rings[i].shade ?? 1)
    else tint.copy(fur).lerp(dark,MathUtils.smoothstep(s,.57,.97))
    for (let j=0;j<cols;j++) color.setXYZ(i*cols+j,tint.r,tint.g,tint.b)
  }
  const elbow = joint(body,0,0)
  const arc = new Vector3(), offset = new Vector3(), control = new Vector3()
  const center = new Vector3(), tangent = new Vector3(), radial = new Vector3()
  const first = new Vector3(1,0,0), across = new Vector3(), around = new Vector3()
  function bend(x,y,z,hx,hy,hz) {
    elbow.position.set(x,y,z)
    hand.position.set(hx,hy,hz)
    control.lerpVectors(shoulder,hand.position,.5).lerp(elbow.position,suit ? 1.5 : 1.78)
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
      // Parallel transport keeps the sleeve from twisting across a gesture.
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
