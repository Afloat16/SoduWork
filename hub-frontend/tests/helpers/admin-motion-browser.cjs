// Run inside the isolated renderer so the motion is sampled between paint frames.
async function checkTransition({ group, first, second, reduced }) {
  const host = document.querySelector(group)
  const start = host.querySelector(first)
  const end = host.querySelector(second)
  const tabs = end.matches('[role=tab]')
  const active = tabs ? '[role=tab][aria-selected=true]' : '[aria-current=page]'
  const axis = tabs ? 'x' : 'y'
  const center = element => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  }
  const from = center(start)[axis]
  const to = center(end)[axis]
  const progress = layer => (center(layer)[axis] - from) / (to - from)
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const current = el => host.querySelectorAll(active).length === 1 && host.querySelector(active) === el
  const evidence = { initial: current(start), reduced: matchMedia('(prefers-reduced-motion: reduce)').matches }
  end.click()
  for (let i = 0; i < 16; i++) {
    await frame()
    const layers = host.querySelectorAll('.hub-glider')
    if (!layers.length) continue
    const layer = layers[0]
    const position = progress(layer)
    const hit = center(end)
    evidence.independent = layers.length === 1 && layer.getAttribute('aria-hidden') === 'true' &&
      getComputedStyle(layer).pointerEvents === 'none' && current(end) &&
      Math.abs(hit[axis] - to) < 1 && end.contains(document.elementFromPoint(hit.x, hit.y))
    if (position > 0.15 && position < 0.95 && layer.getAnimations().length) {
      evidence.forward = position
      evidence.layerRadius = getComputedStyle(layer).borderRadius
      evidence.targetRadius = getComputedStyle(end).borderRadius
      if (!tabs) {
        evidence.layerHeight = layer.getBoundingClientRect().height
        evidence.targetHeight = end.getBoundingClientRect().height
      }
      break
    }
  }
  evidence.activated = current(end)
  // Reverse while the first animation is still running. The real tab must take keyboard focus.
  if (tabs) {
    end.focus()
    end.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
  } else {
    start.click()
  }
  await frame()
  evidence.reversed = current(start) && (!tabs || document.activeElement === start)
  const reversed = host.querySelectorAll('.hub-glider')
  evidence.single = reversed.length === (reduced ? 0 : 1)
  if (reversed.length) evidence.backward = progress(reversed[0])
  return evidence
}

async function checkAdminMotion({ win, js, waitFor, origin, results }) {
  const tools = win.webContents.debugger
  const previous = win.getContentSize()
  const cases = [
    { page: 'overview', group: '#admin-nav', first: 'a[href="#/overview"]', second: 'a[href="#/insights"]' },
    { page: 'clients', group: '.en-tabs', first: '#en-tab-devices', second: '#en-tab-runners' },
  ]
  win.setContentSize(1366, 900)
  // The standalone run needs a loaded renderer before requesting media emulation.
  if (!win.webContents.getURL()) await win.loadURL(origin + '/?screen=overview')
  tools.attach('1.3')
  try {
    for (const reduced of [false, true]) {
      await tools.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }],
      })
      for (const sample of cases) {
        await win.loadURL(origin + '/?screen=' + sample.page)
        await waitFor('!!document.querySelector(' + JSON.stringify(sample.group + ' ' + sample.first) + ')', sample.page)
        const evidence = await js('(' + checkTransition + ')(' + JSON.stringify({ ...sample, reduced }) + ')')
        await waitFor('!document.querySelector(".hub-glider, [data-hub-motion], [data-hub-anchor]")', 'temporary highlight removed')
        const restored = await js(sample.page === 'clients'
          ? 'document.activeElement === document.querySelector("#en-tab-devices[aria-selected=true]") && document.querySelector("#en-panel").getAttribute("aria-labelledby") === "en-tab-devices"'
          : 'document.querySelector(".nav-item.active")?.hash === "#/overview" && location.hash === "#/overview"')
        const animation = reduced ? evidence.independent === undefined :
          evidence.independent && evidence.forward > 0 && evidence.backward > 0 && evidence.backward < 1 &&
          evidence.layerRadius === evidence.targetRadius &&
          (sample.group !== '#admin-nav' || Math.abs(evidence.layerHeight - evidence.targetHeight) <= 2)
        results.push({
          name: sample.page + (reduced ? ' changes selection without motion' : ' moves only the highlight and reverses cleanly'),
          ok: Boolean(evidence.initial && evidence.reduced === reduced && evidence.activated && evidence.reversed && evidence.single && animation && restored),
          evidence: { ...evidence, restored },
        })
      }
    }
  } finally {
    tools.detach()
    win.setContentSize(...previous)
  }
}

module.exports = { checkAdminMotion }
