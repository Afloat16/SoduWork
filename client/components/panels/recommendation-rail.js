// Shared recommendation presentation. The caller owns catalog filtering and all card actions.
(function (global) {
  'use strict';
  const tr = text => global.SoduWorkI18n?.translateText?.(text) || text;
  function button(label, path) {
    const el = document.createElement('button');
    el.type = 'button';
    el.setAttribute('aria-label', label);
    if (path) el.innerHTML = '<svg aria-hidden="true" viewBox="0 0 32 100"><path d="' + path + '"/></svg>';
    return el;
  }

  function mount(track, options = {}) {
    const cards = Array.from(track.children), count = cards.length;
    const manual = !!options.manual;
    if (count <= (manual ? 1 : 3)) return;
    const root = document.createElement('div');
    root.className = 'sw-rec' + (manual ? ' sw-rec-manual' : '');
    track.before(root);
    track.classList.add('sw-rec-track');
    const prev = button(tr('上一条推荐'), 'M22 5 11.6 43Q9.8 50 11.6 57L22 95');
    const next = button(tr('下一条推荐'), 'M10 5 20.4 43Q22.2 50 20.4 57L10 95');
    prev.className = 'sw-rec-arrow sw-rec-prev';
    next.className = 'sw-rec-arrow sw-rec-next';
    const bar = document.createElement('div'), dots = document.createElement('div');
    bar.className = 'sw-rec-bar';
    dots.className = 'sw-rec-dots';
    const play = button('');
    play.className = 'sw-rec-play';
    bar.append(dots);
    if (!manual) bar.append(play);
    root.append(track, prev, next, bar);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const motion = new Map(), slots = new Map();
    let current = 0, visible = false, clock, drag, step, width, columns;
    let paused = options.paused || reduced.matches, swallow = false, lastWheel = -Infinity;
    const indicators = cards.map((card, i) => {
      const name = card.querySelector('b')?.textContent || '';
      const dot = button((i + 1) + ' / ' + count + (name ? ' · ' + name : ''));
      dot.className = 'sw-rec-dot';
      dot.append(document.createElement('i'));
      dot.onclick = e => { if (!e.detail) go(i); };
      dots.append(dot);
      return dot;
    });
    function sync() {
      play.title = tr(paused ? '继续轮播' : '暂停轮播');
      play.setAttribute('aria-label', play.title);
      play.classList.toggle('paused', paused);
      if (!clock) return;
      if (paused || !visible || document.hidden || drag || track.matches(':hover,:focus-within') ||
          root.matches(':has(:focus-visible)') && !play.matches(':focus-visible')) clock.pause();
      else clock.play();
    }
    function mark() {
      indicators.forEach((dot, i) => dot.setAttribute('aria-current', String(i === current)));
      if (manual) return;
      clock?.cancel();
      const dot = indicators[current].firstChild;
      clock = dot.animate([
        { clipPath: 'inset(0 0 0 0 round 6px)' },
        { clipPath: 'inset(0 0 0 calc(100% - 6px) round 6px)', offset: .975 },
        { clipPath: 'inset(0 0 0 calc(100% - 6px) round 6px)' }
      ], { duration: 5500, fill: 'forwards' });
      clock.id = 'recommendation-countdown';
      clock.onfinish = event => {
        if (clock === event.target && root.isConnected && !paused) go(current + 1);
      };
      sync();
    }

    // Keep the same nodes during wraparound, including the focused action and installation state.
    function layout(animate = false, shift = 0) {
      if (!width) return;
      const depth = columns === 3 && !reduced.matches;
      function pose(pos, arc) {
        const x = 'translate3d(calc(-50% + ' + pos * step + 'px),' + (-arc * 4) + 'px,0)';
        if (!depth) return x;
        const side = Math.min(1, Math.abs(pos));
        const angle = Math.sign(pos) * (10 * side + Math.abs(arc) * 13);
        const z = width * (-.134 * side + arc * .135);
        return x + ' perspective(' + width * 2.55 + 'px) translateZ(' + z + 'px) rotateY(' + angle + 'deg)';
      }
      cards.forEach((card, i) => {
        let slot = (i - current + count) % count;
        if (slot > count / 2 || (count === 2 && current && slot)) slot -= count;
        const target = slot + shift;
        const old = slots.get(card) ?? target;
        slots.set(card, target);
        const wrap = Math.abs(old - target) > 1.01;
        const start = wrap ? target + Math.sign(target || old) : old;
        const moving = motion.get(card);
        const initial = moving?.playState === 'running' && !wrap ? getComputedStyle(card).transform : null;
        moving?.cancel();
        motion.delete(card);
        const arc = depth ? Math.sin(Math.PI * Math.abs(shift)) * (Math.abs(target) < Math.abs(slot) ? .78 : -.72) : 0;
        const before = card.style.transform;
        card.style.transform = pose(target, arc);
        card.style.zIndex = slot === 0 ? '2' : '1';
        card.classList.toggle('sw-rec-current', slot === 0);
        card.inert = Math.abs(slot) > (manual || columns === 3 ? 1 : 0);
        if (manual) {
          card.tabIndex = slot ? -1 : 0;
          card.classList.toggle('sw-rec-peek', !!slot);
        }
        if (!animate || reduced.matches || start === target || Math.min(Math.abs(start), Math.abs(target)) > 1.1) return;
        const lift = Math.abs(target) < Math.abs(start) ? .78 : -.72;
        const frames = [0, .23, .48, .74, 1].map(t => ({
          offset: t,
          transform: !t && !wrap ? initial || before : pose(start + (target - start) * t,
            depth ? Math.sin(Math.PI * t) * lift : 0)
        }));
        motion.set(card, card.animate(frames, { duration: depth ? 640 : 410, easing: 'cubic-bezier(.28,.08,.16,1)' }));
      });
    }
    const panel = manual && root.closest('.cp-mid');
    function resize() {
      if (panel) {
        const gutter = Math.max(0, (panel.clientWidth - root.parentElement.clientWidth) / 2);
        root.style.setProperty('--gutter', gutter + 'px');
      }
      const w = track.clientWidth;
      if (!w) return;
      columns = !manual && w >= 810 ? 3 : 1;
      const gap = Math.min(24, w * .019);
      width = manual ? w * .82 : (w - gap * (columns - 1)) / columns;
      step = width + gap;
      track.style.setProperty('--rec-width', width + 'px');
      layout();
    }
    function go(i, animate = true) {
      current = (i + count) % count;
      layout(animate);
      mark();
    }
    prev.onclick = () => go(current - 1);
    next.onclick = () => go(current + 1);
    play.onclick = () => { paused = !paused; options.onPause?.(paused); sync(); };
    root.onkeydown = e => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      go(current + (e.key === 'ArrowRight' ? 1 : -1));
      indicators[current].focus({ preventScroll: true });
    };
    track.addEventListener('click', event => {
      if (swallow && event.detail) {
        event.preventDefault(); event.stopImmediatePropagation(); return;
      }
      if (!manual) return;
      const i = cards.findIndex(card => card.contains(event.target));
      if (i >= 0 && i !== current) {
        event.stopImmediatePropagation(); go(i);
      }
    }, true);
    track.ondragstart = () => false;
    root.addEventListener('wheel', e => {
      const vertical = dots.contains(e.target) && Math.abs(e.deltaY) > Math.abs(e.deltaX);
      if (!vertical && Math.abs(e.deltaX) <= Math.max(3, Math.abs(e.deltaY))) return;
      e.preventDefault();
      if (e.timeStamp - lastWheel < 450) return;
      lastWheel = e.timeStamp;
      go(current + Math.sign(vertical ? e.deltaY : e.deltaX));
    }, { passive: false });
    for (const box of [dots, track]) {
      box.onpointerdown = e => {
        swallow = false;
        if (drag || e.button || box === track && e.target.closest('button')) return;
        drag = { id: e.pointerId, x: e.clientX, start: current, box };
        if (box === dots) {
          root.classList.add("scrubbing");
          drag.centers = indicators.map(dot => {
            const r = dot.getBoundingClientRect();
            return r.left + r.width / 2;
          });
          box.setPointerCapture(e.pointerId);
        }
        sync();
      };
    }
    function nearest(x) {
      return drag.centers.reduce((a, v, i, c) => Math.abs(x - v) < Math.abs(x - c[a]) ? i : a, 0);
    }
    function move(e) {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (!swallow && Math.abs(dx) < 6) return;
      swallow = true;
      if (!drag.box.hasPointerCapture(e.pointerId)) drag.box.setPointerCapture(e.pointerId);
      if (drag.box === track) layout(false, Math.max(-1, Math.min(1, dx / step)));
      else {
        const i = nearest(e.clientX);
        if (manual) {
          const centers = drag.centers;
          const left = Math.max(0, centers.findLastIndex(x => x <= e.clientX));
          const fraction = left === count - 1 ? 0 :
            Math.max(0, (e.clientX - centers[left]) / (centers[left + 1] - centers[left]));
          if (current !== i) { current = i; mark(); }
          layout(false, current - left - fraction);
        } else if (i !== current) go(i);
      }
    }
    function finish(e) {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x;
      const i = e.type !== 'pointerup' ? drag.start : drag.box === dots ? nearest(e.clientX) :
        current + (Math.abs(dx) > Math.min(40, step * .15) ? -Math.sign(dx) : 0);
      root.classList.remove("scrubbing");
      drag = null;
      if (i !== current) go(i);
      else { if (swallow) layout(true); sync(); }
    }
    const abort = new AbortController();
    const listen = (el, type, fn) => el.addEventListener(type, fn, { signal: abort.signal });
    listen(document, 'pointermove', move);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(document, type, finish);
    listen(global, 'soduwork-locale-change', sync);
    listen(document, 'visibilitychange', sync);
    listen(track, 'mouseenter', sync);
    listen(track, 'mouseleave', sync);
    listen(root, 'focusin', sync);
    listen(root, 'focusout', () => queueMicrotask(sync));
    listen(reduced, 'change', () => { if (reduced.matches) paused = true; resize(); sync(); });
    const observer = new ResizeObserver(resize);
    const removal = new MutationObserver(() => { if (!root.isConnected) dispose(); });
    for (let node = root.parentElement; node; node = node.parentElement) {
      removal.observe(node, { childList: true });
    }
    const visibility = new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      if (!root.isConnected) dispose();
      else sync();
    });
    function dispose() {
      abort.abort();
      removal.disconnect();
      observer.disconnect();
      visibility.disconnect();
      clock?.cancel(); clock = null;
      motion.forEach(animation => animation.cancel());
    }
    observer.observe(track);
    if (panel) observer.observe(panel);
    visibility.observe(track);
    resize(); mark();
    return dispose;
  }
  global.SoduWorkRecommendationRail = { mount };
})(window);
