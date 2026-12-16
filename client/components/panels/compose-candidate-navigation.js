/* Shared positioning and navigation for the composer choosers. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ComposeCandidateNavigation = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // Anchor to the whole composer. A bottom anchor keeps short results and
  // asynchronously loaded lists against the input without measuring rows.
  function place(menu, host, view) {
    const rect = host?.getBoundingClientRect?.();
    if (!rect || !Number.isFinite(rect.left) || !view) return;
    const viewport = view.visualViewport;
    const panel = host.closest?.('.desk-panel')?.getBoundingClientRect();
    const x = viewport?.offsetLeft || 0, y = viewport?.offsetTop || 0;
    const margin = 8, gap = 5;
    const left = Math.max(x, panel?.left ?? x) + margin;
    const top = Math.max(y, panel?.top ?? y) + margin;
    const right = Math.min(x + (viewport?.width || view.innerWidth), panel?.right ?? Infinity) - margin;
    const bottom = Math.min(y + (viewport?.height || view.innerHeight), panel?.bottom ?? Infinity) - margin;
    const width = Math.max(0, Math.min(rect.width, right - left));
    const above = Math.min(rect.top - gap, bottom) - top;
    const below = bottom - Math.max(rect.bottom + gap, top);
    const upward = above >= 210 || above >= below;
    const limit = menu.classList?.contains('cp-more-pop') ? 320 : 334;
    const height = Math.max(0, Math.min(limit, bottom - top, Math.max(100, upward ? above : below)));
    menu.classList?.toggle('wc-above', upward);
    Object.assign(menu.style, {
      width: width + 'px',
      maxHeight: height + 'px',
      left: Math.max(left, Math.min(rect.left, right - width)) + 'px',
      top: upward ? 'auto' : Math.min(bottom - height, bottom - below) + 'px',
      bottom: upward ? view.innerHeight - top - Math.max(height, above) + 'px' : 'auto',
    });
  }

  // Track changes to the surrounding workspace only while suggestions are open.
  function watch(menu, host, view, position) {
    if (!view) return;
    let frame = null;
    const schedule = event => {
      if (frame !== null || (event?.target?.nodeType && menu.contains?.(event.target))) return;
      if (!view.requestAnimationFrame) return position();
      frame = view.requestAnimationFrame(() => { frame = null; position(); });
    };
    view.addEventListener?.('resize', schedule);
    view.addEventListener?.('scroll', schedule, true);
    view.visualViewport?.addEventListener('resize', schedule);
    view.visualViewport?.addEventListener('scroll', schedule);
    const observer = view.ResizeObserver && new view.ResizeObserver(schedule);
    observer?.observe(host);
    return () => {
      view.removeEventListener?.('resize', schedule);
      view.removeEventListener?.('scroll', schedule, true);
      view.visualViewport?.removeEventListener('resize', schedule);
      view.visualViewport?.removeEventListener('scroll', schedule);
      observer?.disconnect();
      if (frame !== null) view.cancelAnimationFrame?.(frame);
    };
  }

  function move(rows, index, direction, selectable) {
    const count = rows.length;
    if (!count) return -1;
    const delta = direction < 0 ? -1 : 1;
    let next = index >= 0 && index < count ? index : (delta > 0 ? -1 : 0);
    for (let step = 0; step < count; step++) {
      next = (next + delta + count) % count;
      if (selectable(rows[next])) return next;
    }
    return -1;
  }

  function normalize(rows, index, selectable) {
    return index >= 0 && index < rows.length && selectable(rows[index])
      ? index : move(rows, -1, 1, selectable);
  }

  // Adjust only this overflow container. scrollIntoView can move the workspace
  // and interrupt transcript reading when menus sit inside nested scrollers.
  function reveal(menu, option) {
    if (!menu || !option || !menu.clientHeight) return;
    const viewport = menu.getBoundingClientRect();
    const bounds = option.getBoundingClientRect();
    const top = viewport.top + menu.clientTop;
    const bottom = top + menu.clientHeight;
    if (bounds.top < top) menu.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) menu.scrollTop += bounds.bottom - bottom;
  }

  function highlight(menu, input, selector, activeClass, index, revealActive) {
    const options = menu.querySelectorAll(selector);
    options.forEach((option, row) => {
      const active = row === index;
      option.classList.toggle(activeClass, active);
      // Skill aria-selected represents chosen chips; plugin aria-selected
      // already represents its current keyboard option.
      if (activeClass === 'is-active') option.setAttribute('aria-selected', String(active));
    });
    const option = options[index];
    if (option) input.setAttribute('aria-activedescendant', option.id);
    else input.removeAttribute('aria-activedescendant');
    if (revealActive) reveal(menu, option);
  }

  return { place, watch, move, normalize, reveal, highlight };
});
