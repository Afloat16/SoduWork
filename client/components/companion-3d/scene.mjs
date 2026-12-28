// Lighting, framing and picking adapted from tianqing-3d-pet 1.0.0 src/index.js.
// The host owns pointer capture, window dragging, IPC and the authoritative status.
import {
  DirectionalLight, HemisphereLight, PerspectiveCamera, PointLight, Raycaster,
  Scene, Vector2, WebGLRenderer,
} from './vendor/three.module.min.mjs'
import { PetMotion } from './tianqing/PetMotion.mjs'

// Only bundled, explicitly named modules can supply executable model code.
const models = new Map([
  ['tianqing', { aspect: 340 / 560, canSit: true, load: async () => (await import('./tianqing/TianqingCharacter.mjs')).TianqingCharacter }],
  ['soduwork-signature', { aspect: 144 / 152, canSit: true, load: async () => (await import('./otter.mjs')).Otter }],
  ['office-hamster', { aspect: 144 / 152, canSit: true, load: async () => (await import('./office-pets.mjs')).Hamster }],
  ['red-panda', { aspect: 136 / 152, canSit: true, load: async () => (await import('./pudding-tabby.mjs')).PuddingTabby }],
  ['silver-boy', { aspect: 120 / 152, canSit: true, load: async () => (await import('./silver-assistants.mjs')).SilverBoy }],
  ['silver-girl', { aspect: 120 / 152, canSit: true, load: async () => (await import('./silver-assistants.mjs')).SilverGirl }],
  ['yaochuan', { aspect: 340 / 560, canSit: true, load: async () => (await import('./yaochuan.mjs')).Yaochuan }],
  ['basketball-chick', { aspect: 136 / 152, canSit: true, load: async () => (await import('./basketball-chick.mjs')).BasketballChick }],
])

export async function loadModel(id) {
  const definition = models.get(id)
  if (!definition) throw new RangeError('Unknown 3D companion')
  return { Model: await definition.load(), aspect: definition.aspect, canSit: definition.canSit }
}

function lightScene(scene) {
  // Separate the warm key and cool rim across the silhouette. Keep the
  // shadow side readable on dark desktops without a shadow-map pass.
  const key = new DirectionalLight(0xfff1e6, 2.38)
  key.position.set(-3.3, 3.8, 3.6)
  const rim = new DirectionalLight(0xbadfff, 2.1)
  rim.position.set(2.9, 1.9, -3.3)
  const teal = new PointLight(0x77d4dd, 0.42, 8)
  teal.position.set(-1.4, 1.2, 1.2)
  const fill = new DirectionalLight(0xe4f2ff, 0.48)
  fill.position.set(0.5, 0.2, 3)
  scene.add(new HemisphereLight(0xf4fbff, 0xe0c4c0, 1.29), key, rim, teal, fill)
}

// Portrait exports use the same lens, lighting and framing as live characters.
export function createStage(aspect) {
  const scene = new Scene()
  const camera = new PerspectiveCamera(13, 1, 0.1, 100)
  camera.position.set(0, 1.02, 10)
  camera.lookAt(0, 1, 0)
  lightScene(scene)
  function fit(width, height) {
    camera.aspect = width / height
    camera.zoom = Math.min(1, camera.aspect / aspect)
    camera.updateProjectionMatrix()
  }
  return { scene, camera, fit }
}

export function disposeScene(scene) {
  const resources = new Set()
  scene.traverse(node => {
    if (!node.isMesh) return
    resources.add(node.geometry)
    for (const material of [].concat(node.material)) {
      resources.add(material)
      resources.add(material.map)
      resources.add(material.emissiveMap)
    }
  })
  for (const resource of resources) resource?.dispose()
  scene.clear()
}

// Keep the fractional remainder when the display rate is not a multiple of
// the target. A late frame drops missed ticks instead of scheduling a burst.
export function createFrameClock() {
  let deadline = 0, previousRate = 0
  return (now, rate) => {
    const period = 1000 / rate
    if (rate !== previousRate || now - deadline >= period) deadline = now
    if (now + 0.75 < deadline) return false
    previousRate = rate
    deadline += period
    return true
  }
}

// Continuous work (especially dribbling and typing) is active animation
// even after the short transition and pointer activity have finished.
export function frameRate(state, input, active) {
  if (active || input.dragging || input.speaking || state === 'working') return 60
  if (input.sleeping) return 10
  return state === 'ready' ? 30 : 20
}

export function createScene(host, model, options, onError, input) {
  const preview = Boolean(options.preview)
  const sample = !preview && typeof options.onSilhouette === 'function' ? options.onSilhouette : null
  const canvas = host.ownerDocument.createElement('canvas')
  canvas.style.cssText = 'display:block;width:100%;height:100%;background:transparent;pointer-events:none'
  canvas.setAttribute('aria-hidden', 'true')
  const { scene, camera, fit } = createStage(model.aspect)
  const raycaster = new Raycaster()
  const ndc = new Vector2()
  const motion = new PetMotion()
  const frameDue = createFrameClock()
  let renderer, character, observer
  let state, poseState
  let paused = true
  let disposed = false
  let frame, previous, hasSize = false
  let nextSample = 0
  let activeUntil = 0
  let rendererWidth = 0, rendererHeight = 0, pixelRatio = 0

  function animateFor(duration) {
    activeUntil = Math.max(activeUntil, performance.now() + duration)
  }

  function onInteraction(event) {
    if (event.type === 'drag' && !event.active) nextSample = 0
    // Keep the entire jump shot and the return to the seated pose smooth.
    if (event.type === 'tap') animateFor(event.repeat ? 3000 : 1600)
    else animateFor(event.type === 'look' ? 450 : event.type === 'drag' ? 850 : 1300)
  }

  function setState(next) {
    if (next === state || disposed) return
    if (next === 'complete') animateFor(2300)
    else animateFor(1000)
    state = next
    nextSample = 0
    poseState = state === 'working' ? 'thinking' : state === 'ready' ? 'listening' : 'idle'
    motion.setState(state)
  }

  function resetInteraction() {
    if (disposed) return
    motion.resetInteraction()
    nextSample = 0
  }

  function draw(now) {
    if (paused || disposed || !hasSize) return
    try {
      const elapsed = previous == null ? 0 : now - previous
      const rate = frameRate(state, input, now < activeUntil)
      if (frameDue(now, rate) || previous == null) {
        previous = now
        const dt = Math.min(elapsed / 1000, 0.1)
        const pose = motion.update(dt, input, model.canSit, now)
        character.update(dt, { ...pose, state: poseState })
        renderer.render(scene, camera)
        // The default WebGL drawing buffer can be cleared after compositing.
        // Sample synchronously, only when the overlay needs a native hit region.
        if (sample && now >= nextSample) {
          sample(canvas)
          // A GPU readback can block, especially during the first frame.
          // Pace from completion so slow samples never bunch up.
          nextSample = performance.now() + 400
        }
      }
      if (!paused && !disposed) frame = requestAnimationFrame(draw)
    } catch (error) {
      onError(error)
    }
  }

  function resize() {
    if (disposed || paused) return
    cancelAnimationFrame(frame)
    previous = null
    nextSample = 0
    rendererWidth = canvas.clientWidth
    rendererHeight = canvas.clientHeight
    hasSize = rendererWidth > 0 && rendererHeight > 0
    if (!hasSize) return
    // Give small overlays a 2x buffer even at fractional OS scaling. Only
    // supersample further on the single preview, capped for larger panes.
    pixelRatio = window.devicePixelRatio || 1
    const ratio = preview
      ? Math.min(3, Math.max(2, pixelRatio * 2), Math.max(pixelRatio, 740 / Math.max(rendererWidth, rendererHeight)))
      : 2
    renderer.setDrawingBufferSize(rendererWidth, rendererHeight, ratio)
    fit(rendererWidth, rendererHeight)
    draw(performance.now())
  }

  function pause() {
    paused = true
    cancelAnimationFrame(frame)
  }

  function resume() {
    if (!disposed && paused) {
      paused = false
      resize()
    }
  }

  function hitTest(x, y) {
    if (paused || disposed || !hasSize || !Number.isFinite(x) || !Number.isFinite(y)) return false
    const r = canvas.getBoundingClientRect()
    if (!r.width || !r.height || x < r.left || x >= r.right || y < r.top || y >= r.bottom) return false
    ndc.set(2 * (x - r.left) / r.width - 1, 1 - 2 * (y - r.top) / r.height)
    raycaster.setFromCamera(ndc, camera)
    return raycaster.intersectObject(character.object3D, true).some(({ object }) => {
      for (let part = object; part; part = part.parent) if (!part.visible) return false
      return true
    })
  }

  function contextLost() { onError(new Error('Companion WebGL context lost')) }

  function dispose() {
    if (disposed) return
    disposed = true
    pause()
    observer?.disconnect()
    canvas.removeEventListener('webglcontextlost', contextLost)
    disposeScene(scene)
    renderer?.dispose()
    renderer?.forceContextLoss()
    canvas.remove()
  }

  try {
    renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true })
    renderer.setClearColor(0, 0)
    const detail = { compact: !preview }
    character = new model.Model(detail)
    scene.add(character.object3D)
    canvas.addEventListener('webglcontextlost', contextLost)
    host.appendChild(canvas)
    observer = new ResizeObserver(() => {
      if (canvas.clientWidth !== rendererWidth || canvas.clientHeight !== rendererHeight ||
          (window.devicePixelRatio || 1) !== pixelRatio) resize()
    })
    observer.observe(canvas)
  } catch (error) {
    dispose()
    throw error
  }
  return { setState, resetInteraction, onInteraction, hitTest, pause, resume, dispose }
}
