// As in Tianqing's face, the features are painted directly onto a sculpted
// surface. Model units use the centre of the cheeks as the local origin.
import { CanvasTexture, Color, MathUtils, MeshStandardMaterial, SRGBColorSpace } from './vendor/three.module.min.mjs'
import { joint, loft } from './tianqing/Body.mjs'
import { profile, surface } from './tianqing/Surface.mjs'

const { abs, sin, cos, exp, max, PI, pow, sign } = Math
const { smoothstep } = MathUtils

// Height, half-width, front, back. Full, low cheek pouches overlap the
// shoulders, leaving only a short cream bib at the opening of the collar.
const sections = [
  [232,1,0,-1], [223,82,72,-78], [187,160,143,-137], [135,214,185,-182],
  [68,250,214,-207], [14,282,229,-229], [-39,305,233,-239],
  [-86,309,229,-235], [-131,292,216,-226], [-162,261,211,-210],
  [-193,200,197,-191], [-212,130,180,-147], [-229,66,148,-93], [-238,1,76,75],
]

function sculpt(u, v) {
  const [y, radius, front, back] = profile(sections, v)
  const angle = PI*(2*u-1), c = cos(angle)
  const x = radius*sin(angle)
  const relief = (a,b,w,h) => exp(-(((abs(x)-a)/w)**2 + ((y-b)/h)**2))
  const turn = sign(c)*pow(abs(c),.86)
  const muzzle = 42*relief(0,-65,93,67) + 27*relief(0,-185,147,73) + 11*relief(0,-51,25,23)
  const cheeks = 16*relief(160,-69,82,62) - 7*relief(105,36,62,43)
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
  ctx.fillStyle = '#e9a263'
  ctx.fillRect(-320,-320,640,640)
  wash(ctx,0,-65,311,255,'#ffc689',.4)
  wash(ctx,0,-189,99,130,'#a75322a0')
  wash(ctx,0,187,321,127,'#fff6e9',.47)
  wash(ctx,0,124,119,101,'#fff9ee',.49)
  for (const s of [-1,1]) {
    wash(ctx,s*138,117,164,103,'#fff4e3',.22)
    wash(ctx,s*148,53,111,76,'#ed723cb9',.08)
    wash(ctx,s*163,62,82,48,'#ff8974ac')
    wash(ctx,s*108,-17,78,58,'#c271485e')
    wash(ctx,s*213,-49,74,178,'#ffda9d73')
  }
  wash(ctx,0,68,79,58,'#ff9789b5')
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
    stroke(ctx,'M94 59 Q185 31 273 29 M105 71 Q204 59 280 72 M98 83 Q177 84 244 106','#fff9eebd',2.6)
    ctx.restore()
  }
  const crown = ctx.createLinearGradient(0,-231,0,-171)
  crown.addColorStop(0,'#e9a263')
  crown.addColorStop(1,'#e9a26300')
  ctx.fillStyle=crown
  ctx.fillRect(-320,-320,640,149)
}

function eye(ctx, side, x, y, blink, smile) {
  ctx.save()
  ctx.scale(side,1)
  ctx.translate(106,-38)
  ctx.scale(.91,.8)
  // Both corners of the upper lid gradually meet the lower arc. The iris
  // keeps its shape even when only a sliver of it is visible.
  const open = 1-blink
  const inner = -12*open+7*blink, outer = -2*open+5*blink
  const arch = 9+blink*(17-38*smile)-smile*6
  const upper = () => ctx.bezierCurveTo(-26,arch,15,arch,47,outer)
  if (open>.05) {
    ctx.beginPath()
    ctx.moveTo(-41,inner)
    upper()
    ctx.bezierCurveTo(43,outer+60*open,-33,inner+74*open,-41,inner)
    ctx.save()
    ctx.clip()
    const white = ctx.createLinearGradient(0,-6,0,40)
    white.addColorStop(0,'#ddc2b0')
    white.addColorStop(.48,'#fffdf4')
    ctx.fillStyle = white
    ctx.fillRect(-58,-36,120,106)
    const ix = -9+x*side, iy=10-y
    const iris = ctx.createLinearGradient(0,iy-15,0,iy+34)
    iris.addColorStop(0,'#190e1b')
    iris.addColorStop(.62,'#2d1822')
    iris.addColorStop(1,'#935232')
    oval(ctx,'#34171d',ix,iy,29,31)
    oval(ctx,iris,ix,iy,27,29)
    oval(ctx,'#180f1b',ix,iy,18,22)
    oval(ctx,'#ffffff',ix-10*side,iy+4.5,6.5,7)
    oval(ctx,'#ffebcc',ix+10*side,iy+15,3,3)
    ctx.restore()
    ctx.strokeStyle='#733420'
    ctx.lineWidth=2.6
    ctx.stroke()
  }
  ctx.fillStyle = '#50221e'
  ctx.beginPath()
  ctx.moveTo(-41,inner)
  upper()
  ctx.lineTo(58,outer-6)
  ctx.bezierCurveTo(19,arch-10,-24,arch-9,-41,inner-6)
  ctx.fill()
  ctx.translate(0,-4*smile)
  ctx.fillStyle='#9a4d27'
  ctx.fill(new Path2D('M-48 -37 Q-49 -15 -22 -9 Q-58 -7 -48 -37'))
  ctx.restore()
}

function muzzle(ctx, smile, mouth) {
  ctx.save()
  ctx.translate(0,52)
  wash(ctx,0,7,40,28,'#df736d80')
  stroke(ctx,'M0 12 Q-2 27 0 42','#8c4740',3.8)
  const w=36+smile*4, y=57-smile*22-mouth*16
  const base=42+mouth*60
  const lips = new Path2D('M-'+w+' '+y+' Q-10 '+(y-3)+' 0 40 Q10 '+(y-3)+' '+w+' '+y)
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
  ctx.lineWidth=4.6
  ctx.stroke(lips)
  const nose=ctx.createLinearGradient(0,-13,0,14)
  nose.addColorStop(0,'#ffada7')
  nose.addColorStop(.6,'#f08783')
  nose.addColorStop(1,'#c05250')
  ctx.fillStyle=nose
  ctx.fill(new Path2D('M0 -10 C-42 -21 -32 3 0 16 C32 3 42 -21 0 -10'))
  oval(ctx,'#ffdfd6ce',-10,-5,6,2.5)
  ctx.restore()
}

function ear(head,s) {
  const pivot=joint(head,171*s,176,34)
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
    const mesh = surface(head,mat,compact?64:136,compact?39:84,sculpt)
    mesh.name='hamster-cheeks'
    let last = ''
    return (t,x,y,blink,smile,talk,work,sleep) => {
      for (const [i,ear] of ears.entries()) {
        ear.rotation.z = (i?1:-1)*(-.28+.052*sin(t*4+i)+.22*smile-.17*sleep)
      }
      const mouth = max(work*max(0,-sin(t*1.3))**6*.86,smile*.62,talk)
      const ix=Math.round(x*10), iy=Math.round(y*6)
      const key=[ix,iy,blink,smile,mouth].map(v=>Math.round(v*28)).join(',')
      if (last===key) return
      last=key
      ctx.drawImage(base.canvas,-320,-320,640,640)
      for (const s of [-1,1]) eye(ctx,s,ix,iy,blink,smile)
      muzzle(ctx,smile,mouth)
      map.needsUpdate=true
    }
  }
  return {head,attachFace}
}
