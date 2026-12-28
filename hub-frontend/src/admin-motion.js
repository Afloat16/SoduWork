// Watch committed single selections, including keyboard, history and asynchronous
// changes. Multi-select chips and independent switches intentionally stay separate.
const groups = [
  '.plugin-catalog-type-tabs', '.cap-admin-tabs', '.cap-admin-access', '.hubtabs', '.en-tabs',
  '.qm-tabs', '.ugc-detail-tabs', '.ugc-chart-tabs', '.oi-trend-tabs', '.at-counts', '.legal-switch', '.legal-tabs',
  '.rc-filters', '.pg-tabs', '.pg-subtabs', '.plugin-detail-tabs', '.plugin-activity-tools > nav',
  '.at-rhythm', '.seg', '.binding-route-choice', '.rb-summary', '.user-status-summary', '[role="tablist"]',
].join(',')
const selected = ':scope > button:is([aria-selected="true"], [aria-pressed="true"], [aria-checked="true"], [aria-current="page"])'
const curve = 'cubic-bezier(.22,.8,.2,1)'
const treeAnimations = new WeakMap()

// Keep the original tree's immediate DOM removal, search and selection semantics.
// Only the changed branch occupies animated space. A reversal starts at its current size.
export function animateTreeChange(event) {
  const button = event.target.closest('button.og-tree-toggle, .og-tree-tools button')
  if (!button || button.disabled || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const branch = button.closest('.og-tree-node')
  const nodes = branch ? [branch] : [...event.currentTarget.querySelectorAll('.og-tree > .og-tree-node')]
  for (const node of nodes) {
    const before = node.getBoundingClientRect().height
    requestAnimationFrame(() => {
      if (!node.isConnected || !node.animate) return
      treeAnimations.get(node)?.cancel()
      const after = node.getBoundingClientRect().height
      if (Math.abs(after - before) < 1) return
      const opening = after > before
      const timing = opening ? { duration: 470, easing: curve } : { duration: 280, easing: 'cubic-bezier(.4,0,.24,1)' }
      const animation = node.animate([{ height: before + 'px' }, { height: after + 'px' }], timing)
      treeAnimations.set(node, animation)
      if (opening) {
        node.querySelector(':scope > .og-tree-children')?.animate([
          { opacity: 0, translate: '0 -6px' }, { opacity: 1, translate: '0 0' },
        ], { duration: 390, easing: curve })
      }
    })
  }
}

function panelFor(button, group) {
  const id = button.getAttribute('aria-controls')
  if (id) return document.getElementById(id)
  if (group.matches('.cap-admin-tabs, .cap-admin-access')) return group.closest('.cap-admin')?.querySelector('.cap-admin-workspace')
  if (group.matches('.at-counts')) return group.closest('.at-page')?.querySelector('.at-list')
  if (group.matches('.rc-filters')) return group.closest('.rc-page')?.querySelector('.rc-list')
  if (group.matches('.legal-tabs')) return group.closest('.legal-main')?.querySelector('.legal-fields')
  if (group.matches('.hubtabs, .pg-tabs, .pg-subtabs, .plugin-detail-tabs, [role="tablist"]')) return group.nextElementSibling
  return group.closest('.oi-panel, .ugc-panel')?.querySelector('svg[role="img"], [role="img"]')
}

// Sample once per switch. Only the decorative surface moves, leaving text, focus,
// pointer targets and scroll positions under the control of the original widgets.
function glassFrames(from, to) {
  const dx = from.left - to.left + (from.width - to.width) / 2
  const dy = from.top - to.top + (from.height - to.height) / 2
  const distance = Math.hypot(dx, dy) || 1
  const horizontal = Math.abs(dx) / distance
  const vertical = Math.abs(dy) / distance
  return Array.from({ length: 33 }, (_, i) => {
    const t = i / 32
    const spring = Math.exp(-5 * t) * (Math.cos(5 * t) + Math.sin(5 * t))
    const remaining = t === 1 ? 0 : Math.max(-2 / distance, spring)
    const stretch = Math.sin(Math.PI * Math.min(1, t / .5)) ** 2
    // Bound the stretch in pixels to keep the original silhouette on wide layouts.
    const sx = 1 + ((from.width - to.width) * Math.max(0, remaining) + 3 * stretch * horizontal) / to.width
    const sy = 1 + ((from.height - to.height) * Math.max(0, remaining) + 1.2 * stretch * vertical) / to.height
    const transform = 'translate(' + dx * remaining + 'px,' + dy * remaining + 'px) scale(' + sx + ',' + sy + ')'
    return { transform }
  })
}

function slide(group, previous, next, running) {
  const current = running.get(group)
  const from = (current?.layer || previous).getBoundingClientRect()
  current?.stop()
  const to = next.getBoundingClientRect()
  if (!from.width || !from.height || !to.width || !to.height ||
      previous.closest('[aria-hidden="true"]') || next.closest('[aria-hidden="true"]')) return

  const solid = group.matches('#admin-nav, .legal-switch')
  const layer = document.createElement('span')
  layer.className = 'hub-glider'
  layer.setAttribute('aria-hidden', 'true')
  const box = group.getBoundingClientRect()
  Object.assign(layer.style, {
    left: to.left - box.left - group.clientLeft + group.scrollLeft + 'px',
    top: to.top - box.top - group.clientTop + group.scrollTop + 'px',
    width: to.width + 'px', height: to.height + 'px',
    borderRadius: getComputedStyle(next).borderRadius,
  })
  // Preserve sticky tabs and the mobile navigation drawer's own positioning.
  if (getComputedStyle(group).position === 'static') group.dataset.hubAnchor = ''
  group.dataset.hubMotion = solid ? 'solid' : 'soft'
  group.append(layer)
  const animations = []
  function stop() {
    if (running.get(group)?.layer !== layer) return
    running.delete(group)
    layer.remove()
    delete group.dataset.hubMotion
    delete group.dataset.hubAnchor
    for (const animation of animations) animation.cancel()
  }
  running.set(group, { layer, stop })
  try {
    const duration = solid ? 540 : 480
    const glide = layer.animate(glassFrames(from, to), { duration })
    animations.push(glide)
    glide.onfinish = glide.oncancel = stop
    if (solid) {
      const ink = getComputedStyle(previous).color
      // Exchange the text contrast as the edge crosses each label.
      const steps = Math.max(1, Math.hypot((from.top - to.top) / to.height, (from.left - to.left) / to.width))
      const leave = 105 / Math.sqrt(steps)
      const arrive = 105 + 135 * (1 - 1 / steps)
      animations.push(previous.animate([{ color: 'white' }, { color: ink }], { duration: 32, delay: leave - 16, fill: 'backwards' }))
      animations.push(next.animate([{ color: ink }, { color: 'white' }], { duration: 32, delay: arrive - 16, fill: 'backwards' }))
    }
    const panel = panelFor(next, group)
    if (panel && !panel.contains(group)) {
      animations.push(panel.animate([
        { opacity: .92, translate: '0 2px' },
        { opacity: 1, translate: '0 0' },
      ], { duration: 260, easing: curve }))
    }
  } catch {
    // A missing animation capability must never leave the selected background hidden.
    stop()
  }
}

export function observeSelections() {
  if (!window.MutationObserver || !window.Element?.prototype.animate || !window.matchMedia) return
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const running = new Map()
  const previous = new WeakMap()
  const observer = new MutationObserver(records => {
    if (reduced.matches) return
    const changed = new Set()
    for (const { target, oldValue } of records) {
      const group = target.matches('a.nav-item') ? target.closest('#admin-nav')
        : target.matches('button') && target.parentElement?.matches(groups) ? target.parentElement : null
      if (!group?.isConnected) continue
      if (oldValue === 'true' || oldValue === 'page') previous.set(group, target)
      changed.add(group)
    }
    for (const group of changed) {
      const next = group.querySelector(group.id === 'admin-nav' ? '.nav-item[aria-current="page"]' : selected)
      const from = previous.get(group)
      // A reload can temporarily clear both options. Wait for the confirmed value.
      if (!next) {
        running.get(group)?.stop()
        continue
      }
      previous.delete(group)
      if (from && from !== next && group.contains(from)) slide(group, from, next, running)
    }
  })
  function stopAll() {
    for (const motion of running.values()) motion.stop()
  }
  // Dialogs can live in portals outside the main content.
  observer.observe(document.body, {
    subtree: true, attributes: true, attributeOldValue: true,
    attributeFilter: ['aria-current', 'aria-selected', 'aria-pressed', 'aria-checked'],
  })
  reduced.addEventListener('change', stopAll)
  window.addEventListener('resize', stopAll)
  return () => {
    observer.disconnect()
    reduced.removeEventListener('change', stopAll)
    window.removeEventListener('resize', stopAll)
    stopAll()
  }
}
