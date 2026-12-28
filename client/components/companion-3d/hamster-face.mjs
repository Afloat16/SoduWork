// As in Tianqing's face, the features are painted directly onto a sculpted
// surface. Model units use the centre of the cheeks as the local origin.
import { CanvasTexture, Color, MathUtils, MeshStandardMaterial, SRGBColorSpace } from './vendor/three.module.min.mjs'
import { joint, loft } from './tianqing/Body.mjs'
import { profile, surface } from './tianqing/Surface.mjs'
import { fringe, plush } from './plush-coat.mjs'

const { abs, sin, cos, exp, max, PI, pow, sign } = Math
const { smoothstep } = MathUtils

// Height, half-width, front, back. The crown rounds into two full, low
// cheek pouches that overlap the shoulders throughout the head turn.
const sections = [
  [232,1,0,-1], [224,85,73,-79], [191,169,144,-143], [140,229,190,-189],
  [74,269,223,-224], [14,289,238,-235], [-42,307,243,-239],
  [-85,309,235,-236], [-137,290,225,-222], [-171,252,212,-210],
  [-199,194,193,-185], [-217,134,169,-152], [-232,71,120,-78], [-238,1,25,24],
]

function sculpt(u, v) {
  const [y, radius, front, back] = profile(sections, v)
  const angle = PI*(2*u-1), c = cos(angle)
  const x = radius*sin(angle)
  const relief = (a,b,w,h) => exp(-(((abs(x)-a)/w)**2 + ((y-b)/h)**2))
  const turn = sign(c)*pow(abs(c),.86)
  const muzzle = 30*relief(0,-85,93,67) + 12*relief(0,-76,25,23)
  const cheeks = 23*relief(163,-99,102,81) - 7*relief(105,-28,62,43)
  const z = (front+back+(front-back)*turn)/2 + smoothstep(c,0,.45)*(muzzle+cheeks)
  // Wrap into the uniform edge of the swatch before reaching the temples.
  // Interpolating directly from a cheek texel to the back stretches whiskers.
  const fade = smoothstep(c,0,.42)
  const tx = sign(x)*(319+(abs(x)-319)*fade)
  return [x,469-y,z,1,.5+tx/640,.5+y/640]
}

function oval(ctx, fill, x, y, w, h) {
  ctx.fillStyle = fill
  ctx.beginPath()
  ctx.ellipse(x,y,w,h,0,0,2*PI)
  ctx.fill()
}

function wash(ctx, x, y, w, h, color, core=0) {
  ctx.save()
  ctx.translate(x,y)
  ctx.scale(w,h)
  const brush = ctx.createRadialGradient(0,0,core,0,0,1)
  brush.addColorStop(0,color)
  brush.addColorStop(1,color.slice(0,7)+'00')
  oval(ctx,brush,0,0,1,1)
  ctx.restore()
}

function stroke(ctx, path, color, width) {
  ctx.lineWidth = width
  ctx.strokeStyle = color
  ctx.stroke(new Path2D(path))
}

// Paint the ginger cap, cheek markings and fine guard hairs once. This
// background is cached separately from the blinking/looking expression.
function undercoat(ctx) {
  ctx.fillStyle = '#eaa261'
  ctx.fillRect(-320,-320,640,640)
  wash(ctx,0,-65,311,274,'#ffca88',.46)
  wash(ctx,0,-195,118,116,'#cc6d276e')
  wash(ctx,0,180,318,132,'#fff5e4',.68)
  wash(ctx,0,129,101,87,'#fff9ee',.71)
  for (const s of [-1,1]) {
    wash(ctx,s*166,145,162,90,'#fff4e3',.65)
    wash(ctx,s*174,91,79,54,'#ff8278ba',.22)
    wash(ctx,s*174,95,60,33,'#ff82789c')
    wash(ctx,s*116,25,77,71,'#ad5d3347')
    wash(ctx,s*213,-49,74,178,'#ffda9d73')
  }
  wash(ctx,0,71,45,35,'#ff978988')
  let seed = 42
  const rand = () => ((seed=seed*16807%2147483647)-1)/2147483646
  for (let i=0;i<2100;i++) {
    const top = i<750
    const side = rand() < .5 ? -1 : 1
    const x = (top ? rand()*156 : 70+rand()*221) * side
    const y = top ? -237+rand()*119 : -55+rand()*213
    const length = 4+rand()*20
    const dx = top ? .18*length*side : length*side
    const dy = top ? length : length*(.33-y*.003)
    ctx.strokeStyle = rand()<.7 ? '#fff7e817' : '#b472430f'
    ctx.lineWidth = .6+rand()*1.5
    ctx.beginPath()
    ctx.moveTo(x,y)
    ctx.quadraticCurveTo(x+dx*.48,y+dy*.4-1,x+dx,y+dy)
    ctx.stroke()
  }
  for (const s of [-1,1]) {
    ctx.save()
    ctx.scale(s,1)
    stroke(ctx,'M191 99 Q237 78 281 79 M195 112 Q243 106 276 118','#fff9eec7',3)
    stroke(ctx,'M153 96 l4 -8 M169 96 l4 -8','#ffe6d6bb',4)
    ctx.restore()
  }
  const crown = ctx.createLinearGradient(0,-231,0,-171)
  crown.addColorStop(0,'#eaa261')
  crown.addColorStop(1,'#eaa26100')
  ctx.fillStyle=crown
  ctx.fillRect(-320,-320,640,149)
}

function eye(ctx, side, x, y, blink, smile, work) {
  ctx.save()
  ctx.scale(side,1)
  ctx.translate(112,29)
  // Both corners of the upper lid gradually meet the lower arc. The iris
  // keeps its shape even when only a sliver of it is visible.
  const open = 1-blink
  const inner = 3*blink-8*open, outer = 2+4*work*open
  const arch = (-52+work*28)*open+blink*(21-45*smile)
  const upper = () => ctx.bezierCurveTo(-39,arch,38,arch,43,outer)
  if (open>.05) {
    ctx.beginPath()
    ctx.moveTo(-41,inner)
    upper()
    // Both curves converge on the same arc when the eye shuts. Stroke it
    // before drawing the iris, since canvas restore does not restore paths.
    const lower=arch*blink+open*59
    ctx.bezierCurveTo(38,lower,-39,lower,-41,inner)
    ctx.strokeStyle='#5c342d'
    ctx.lineWidth=2.6
    ctx.stroke()
    ctx.save()
    ctx.clip()
    const white = ctx.createLinearGradient(0,-34,0,43)
    white.addColorStop(0,'#ddc2b0')
    white.addColorStop(.48,'#fffdf4')
    ctx.fillStyle = white
    ctx.fillRect(-58,-55,120,120)
    const ix = -3+x*side, iy=-y+6*work
    const iris = ctx.createLinearGradient(0,iy-21,0,iy+41)
    iris.addColorStop(0,'#190e1b')
    iris.addColorStop(.62,'#2d1822')
    iris.addColorStop(1,'#ab6332')
    oval(ctx,'#34171d',ix,iy,41,43)
    oval(ctx,iris,ix,iy,39,41)
    oval(ctx,'#180f1b',ix,iy-4,29,31)
    oval(ctx,'#ffffff',ix-13*side,iy-10+7*work,10.5,11)
    oval(ctx,'#ffebcc',ix+12*side,iy+16,4.6,4.6)
    ctx.restore()
  }
  ctx.strokeStyle = '#48242a'
  ctx.lineWidth=6
  ctx.beginPath()
  ctx.moveTo(-41,inner)
  upper()
  ctx.stroke()
  ctx.translate(0,-4*smile+7*work)
  stroke(ctx,'M-32 -65 Q-22 -71 5 -67','#b06435',7)
  ctx.restore()
}

function muzzle(ctx, smile, mouth) {
  ctx.save()
  ctx.translate(0,76)
  wash(ctx,0,7,40,28,'#df736d80')
  stroke(ctx,'M0 12 L0 27','#8c4740',4)
  const w=32+smile*4, y=31-smile*10
  const base=34+mouth*54
  const lips = new Path2D('M-'+w+' '+y+' Q-16 40 0 26 Q16 40 '+w+' '+y)
  if (mouth>.08) {
    lips.bezierCurveTo(18,y,34,base,-1,base)
    lips.bezierCurveTo(-26,base,-16,y,-w,y)
    ctx.fillStyle='#762c32'
    ctx.fill(lips)
    ctx.save()
    ctx.clip(lips)
    oval(ctx,'#f38784',1,base-7,27,20)
    ctx.restore()
  }
  ctx.strokeStyle='#743237'
  ctx.lineWidth=5
  ctx.stroke(lips)
  const nose=ctx.createLinearGradient(0,-13,0,14)
  nose.addColorStop(0,'#ffada7')
  nose.addColorStop(.6,'#f08783')
  nose.addColorStop(1,'#c05250')
  ctx.fillStyle=nose
  ctx.fill(new Path2D('M0 -10 C-37 -19 -28 4 0 16 C28 4 37 -19 0 -10'))
  oval(ctx,'#ffdfd6ce',-10,-5,6,2.5)
  ctx.restore()
}

function ear(head,s) {
  const pivot=joint(head,191*s,179,35)
  pivot.scale.setScalar(1.09)
  const rows=[[-43,1,1],[-32,50,54],[-12,70,73],[12,73,75],[24,66,68],
    [29,59,61],[25,54,55],[16,53,54],[-3,39,40],[-9,1,1]]
  const n=head.userData.compact?15:33
  const cup=loft(pivot,0xf6ad6c,Array.from({length:n+1},(_,i)=>profile(rows,i/n)),{steps:52})
  cup.rotation.x=PI/2
  pivot.rotation.y=.44*s
  const {color}=cup.geometry.attributes
  const tint=new Color(), edge=new Color(0xf6b876), inner=new Color(0xc57862), blush=new Color(0xf4a192)
  for(let i=0;i<color.count;i++){
    const v=Math.floor(i*(n+1)/color.count)/n
    tint.set(0xa35a38).lerp(edge,smoothstep(v,.1,.45))
      .lerp(inner,smoothstep(v,.52,.73)).lerp(blush,smoothstep(v,.73,1))
    color.setXYZ(i,tint.r,tint.g,tint.b)
  }
  return pivot
}

export function makeHamsterHead(body) {
  const head = joint(body,0,702,20)
  const ears = [-1,1].map(side=>ear(head,side))
  // Keep the head surface outside the untextured body batch, preserving UVs.
  function attachFace() {
    const compact = head.userData.compact
    const size = compact ? 256 : 768
    function layer() {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const ctx = canvas.getContext('2d')
      ctx.scale(size/640,size/640)
      ctx.translate(320,320)
      ctx.lineCap = ctx.lineJoin = 'round'
      return ctx
    }
    const base = layer(), ctx = layer()
    undercoat(base)
    const map = new CanvasTexture(ctx.canvas)
    map.colorSpace = SRGBColorSpace
    const mat = new MeshStandardMaterial({
      map, emissiveMap: map, color: 0xbebebe, emissive: 0xb8b8b8, roughness: .92,
    })
    const mesh = surface(head,plush(mat,true),compact?64:136,compact?39:84,sculpt)
    fringe(mesh,compact,16)
    mesh.name='hamster-cheeks'
    let last = ''
    return (t,x,y,blink,smile,talk,work,sleep) => {
      for (const [i,ear] of ears.entries()) {
        ear.rotation.z = (i?1:-1)*(-.28+.052*sin(t*4+i)+.22*smile-.17*sleep)
      }
      const mouth = max(work*max(0,-sin(t*1.3))**6*.86,smile*.62,talk)
      const ix=Math.round(x*10), iy=Math.round(y*6)
      const key=[ix,iy,blink,smile,mouth,work].map(v=>Math.round(v*28)).join(',')
      if (last===key) return
      last=key
      ctx.drawImage(base.canvas,-320,-320,640,640)
      for (const s of [-1,1]) eye(ctx,s,ix,iy,blink,smile,work)
      muzzle(ctx,smile,mouth)
      map.needsUpdate=true
    }
  }
  return {head,attachFace}
}
