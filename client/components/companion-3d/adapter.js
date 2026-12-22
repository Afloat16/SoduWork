// The shell and thumbnails never import Three.js or an unselected model.
(function (global) {
  'use strict'
  const supported = new Set(['soduwork-signature', 'red-panda', 'basketball-chick', 'office-hamster', 'tianqing', 'yaochuan', 'silver-boy', 'silver-girl'])
  const states = new Set(['resting', 'ready', 'working', 'complete'])
  const mounts = new WeakMap()

  // Store the most recent pose targets, never a queue of pointer events. While
  // import() is pending, the same rules apply and an expired tap will not replay.
  const neutral = Object.freeze({
    x: 0, y: 0, dragging: false, sleeping: false, speaking: false, mouth: 0, tap: null,
  })
  const clamp = n => Math.min(1, Math.max(-1, Number.isFinite(n) ? n : 0))

  function mount(container, id, options = {}) {
    if (!supported.has(id)) throw new RangeError('Unknown 3D companion')
    if (!container || container.nodeType !== 1) throw new TypeError('A companion container is required')
    mounts.get(container)?.dispose()
    const doc = container.ownerDocument
    const input = { ...neutral }
    let state = 'ready'
    let view
    let paused = false
    let disposed = false
    let visible = true
    let loading = false
    let observer

    function interact(event) {
      if (disposed || !event) return false
      if (event.type === 'reset') {
        Object.assign(input, neutral)
        view?.resetInteraction()
        return true
      }
      if (state === 'working' || state === 'complete') return false
      switch (event.type) {
        case 'look':
          if (input.sleeping || input.dragging) return false
          input.x = clamp(event.x)
          input.y = clamp(event.y)
          break
        case 'tap':
          if (input.dragging || input.speaking) return false
          input.sleeping = false
          input.tap = { start: performance.now(), repeat: event.repeat === true }
          break
        case 'drag':
          input.dragging = event.active === true
          if (input.dragging) {
            input.x = input.y = 0
            input.sleeping = false
            input.tap = null
          }
          break
        case 'sleep':
          if (state !== 'resting' || input.dragging || input.speaking) return false
          Object.assign(input, neutral, { sleeping: true })
          break
        case 'wake':
          input.sleeping = false
          break
        case 'speech':
          input.speaking = event.active === true
          input.mouth = input.speaking ? Math.max(0, clamp(event.mouth)) : 0
          if (input.speaking) {
            input.sleeping = false
            input.tap = null
          }
          break
        default:
          return false
      }
      view?.onInteraction(event)
      return true
    }

    function fail(error) {
      if (disposed) return
      dispose()
      options.onError?.(error)
    }

    function update() {
      if (disposed) return
      if (paused || !visible || doc.hidden) {
        view?.pause()
      } else if (view) {
        view.resume()
      } else if (!loading) {
        loading = true
        import('./scene.mjs').then(async ({ createScene, loadModel }) => {
          if (disposed) return
          const model = await loadModel(id)
          if (disposed) return
          view = createScene(container, model, options, fail, input)
          view.setState(state)
          update()
        }).catch(fail)
      }
    }

    function dispose() {
      if (disposed) return
      disposed = true
      Object.assign(input, neutral)
      observer?.disconnect()
      doc.removeEventListener('visibilitychange', update)
      view?.dispose()
      view = null
      mounts.delete(container)
    }

    const instance = {
      interact,
      setState(value) {
        if (disposed || !states.has(value) || state === value) return
        state = value
        if (state === 'working' || state === 'complete') Object.assign(input, neutral)
        if (state !== 'resting') input.sleeping = false
        view?.setState(state)
      },
      pause() { paused = true; update() },
      resume() { paused = false; update() },
      hitTest(x, y) {
        return Boolean(!disposed && !paused && visible && !doc.hidden && view?.hitTest(x, y))
      },
      dispose,
    }
    mounts.set(container, instance)
    doc.addEventListener('visibilitychange', update)
    if (typeof IntersectionObserver === 'function') {
      visible = false
      observer = new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting
        update()
      })
      observer.observe(container)
    } else {
      update()
    }
    return instance
  }

  global.Companion3D = Object.freeze({ mount })
})(window)
