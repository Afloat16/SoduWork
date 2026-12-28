/* Live overlay owner. The settings preview never subscribes to task events. */
(function (host) {
  'use strict';
  const node = document.getElementById('pet');
  if (!node) return;
  let active = null;
  let behavior = null;
  let id = '';
  let taskState = 'resting';
  let afterFeedback = 'resting';
  let feedbackTimer = 0;
  let blinkTimer = 0;
  // Mount on first paint so the overlay can submit its initial native shape.
  let nativeVisible = true;
  let shape = null;
  let sampler;

  // Approximate visible scanlines at desktop scale. Keep the full drawing
  // region separate from these input bands, including on Windows setShape.
  const columns = 24, rows = 24;
  function silhouette(source, cell) {
    if (!node.classList.contains('companion-active')) return;
    // The pointer already owns this gesture before crossing the 4px drag
    // threshold. Avoid a synchronous GPU read on those first frames too.
    if (source.tagName === 'CANVAS' && (node.classList.contains('dragging') ||
        (typeof petPointerId !== 'undefined' && petPointerId !== null))) return;
    if (!sampler) {
      const buffer = document.createElement('canvas');
      buffer.width = columns;
      buffer.height = rows;
      sampler = buffer.getContext('2d', { willReadFrequently: true });
    }
    const w = (source.naturalWidth || source.width) / (cell?.columns || 1);
    const h = (source.naturalHeight || source.height) / (cell?.rows || 1);
    if (!sampler || !w || !h) return;
    const aspect = node.offsetWidth / node.offsetHeight;
    const dx = columns * Math.min(1, w / h / aspect);
    const dy = rows * Math.min(1, h / w * aspect);
    let pixels;
    try {
      sampler.clearRect(0, 0, columns, rows);
      sampler.drawImage(source, (cell?.col || 0) * w, (cell?.row || 0) * h, w, h,
        (columns - dx) / 2, (rows - dy) / 2, dx, dy);
      pixels = sampler.getImageData(0, 0, columns, rows).data;
    } catch (_) {
      // Local image reads can be blocked by the platform. Do not keep a
      // tainted buffer or let a failed measurement disable desktop input.
      sampler = null;
      return;
    }
    const bands = [];
    // The basketball can be separated from the body. Retain the widest
    // transparent gap per row so clicks beside the feet can reach the desktop.
    // Two spans × 24 rows still leave space for controls in the 64-rect limit.
    const spans = [];
    function addSpan(slot, start, left, right) {
      const previous = spans[slot];
      if (previous && previous.left === left && previous.right === right && previous.end === start) {
        previous.end++;
      } else {
        spans[slot] = { left, right, start, end: start + 1 };
        bands.push(spans[slot]);
      }
    }
    for (let y = 0; y < rows; y++) {
      let left = columns, right = 0, gapStart = 0, gapEnd = 0;
      for (let x = 0; x < columns; x++) {
        if (pixels[4 * (y * columns + x) + 3] < 46) continue;
        if (right && x - right > gapEnd - gapStart) {
          gapStart = right;
          gapEnd = x;
        }
        left = Math.min(left, x);
        right = x + 1;
      }
      if (left >= right) continue;
      if (gapEnd - gapStart >= 2) {
        addSpan(0, y, left, gapStart);
        addSpan(1, y, gapEnd, right);
      } else addSpan(0, y, left, right);
    }
    if (!bands.length) return;
    // The overlay tracks moves and resizes separately. Compare only local
    // scanlines here so animation within a fixed outline skips a layout pass.
    if (shape?.length === bands.length && bands.every((band, i) => {
      const previous = shape[i];
      return band.left === previous.left && band.right === previous.right &&
        band.start === previous.start && band.end === previous.end;
    })) return;
    shape = bands;
    host.requestOverlayShapeSync?.(0);
  }

  function hitRects(rect) {
    if (!active || !rect.width || !rect.height) return null;
    const { x, y, width, height } = rect;
    if (!shape) {
      const side = Math.min(width, height);
      return [{ x: x + (width - side) / 2, y: y + (height - side) / 2, width: side, height: side }];
    }
    return shape.map(band => ({
      x: x + width * band.left / columns,
      y: y + height * band.start / rows,
      width: width * (band.right - band.left) / columns,
      height: height * (band.end - band.start) / rows
    }));
  }

  // The overlay observes #pet class changes to track geometry for 500ms.
  // Blinks affect only SVG eyelids and share the actor's visibility lifecycle.
  function scheduleBlink() {
    if (blinkTimer) return;
    const art = document.getElementById('petSvg');
    if (!art?.querySelector?.('.lid')) return;
    blinkTimer = setTimeout(() => {
      art.classList.add('blinking');
      blinkTimer = setTimeout(() => {
        art.classList.remove('blinking');
        blinkTimer = 0;
        scheduleBlink();
      }, 130);
    }, 3000 + Math.random() * 4500);
  }

  function release() {
    if (blinkTimer) {
      clearTimeout(blinkTimer); blinkTimer = 0;
      document.getElementById('petSvg')?.classList.remove('blinking');
    }
    clearTimeout(feedbackTimer);
    delete node.dataset.companionFeedback;
    behavior?.dispose();
    behavior = null;
    active?.dispose();
    active = null;
    shape = null;
    node.classList.remove('companion-active');
  }

  function apply(state) {
    // Both cues use the standing pose. Pending confirmation must keep the
    // idle controller awake, even if the desktop has been idle for hours.
    const cue = state === 'waiting' || state === 'failed';
    if (cue) node.dataset.companionFeedback = state;
    else delete node.dataset.companionFeedback;
    const activity = cue ? 'ready' : state;
    behavior?.setState(activity);
    // Only the idle controller may seat a character when no tasks are open.
    active?.setState(activity === 'resting' ? 'ready' : activity);
  }

  function sync(next = taskState, fallback = afterFeedback) {
    const changed = next !== taskState;
    afterFeedback = fallback;
    // Completed history is silent. Failures come from live notifications.
    // Neither outcome should replay when an actor is mounted again.
    const outcome = next === 'complete' || next === 'failed';
    const play = next === 'failed' ? changed : ['working', 'ready', 'waiting'].includes(taskState);
    taskState = next;
    const item = CompanionRegistry.current(cfg);
    if (id !== item.id) {
      release();
      id = item.id;
      const resized = (node.offsetWidth || parseFloat(getComputedStyle(node).width)) !== item.width ||
        (node.offsetHeight || parseFloat(getComputedStyle(node).height)) !== item.height;
      node.dataset.companionId = id;
      node.style.width = item.width + 'px';
      node.style.height = item.height + 'px';
      if (resized && typeof restorePetPos === 'function') restorePetPos();
    }
    if (!cfg.petVisible || document.hidden || !nativeVisible) { release(); return; }
    if (item.renderer === 'static') { scheduleBlink(); return; }
    behavior?.refresh();
    if (!active) {
      node.classList.add('companion-active');
      active = CompanionRegistry.mount(node, item.id, { onSilhouette: silhouette });
      host.requestOverlayShapeSync?.(200);
    } else if (!changed) return;
    if (!behavior && host.CompanionBehavior) {
      behavior = host.CompanionBehavior.desktop(node, active, item, cfg);
    }
    clearTimeout(feedbackTimer);
    apply(outcome && !play ? afterFeedback : next);
    if (outcome && play) feedbackTimer = setTimeout(() => apply(afterFeedback), 2600);
  }

  document.addEventListener('visibilitychange', () => sync());
  const stopVisibility = host.soduWorkAPI?.onCompanionVisibility?.(visible => {
    if (nativeVisible === visible) return;
    nativeVisible = visible;
    sync();
    host.SoduWorkPetSkin?.sync();
  });
  host.addEventListener('pagehide', () => {
    stopVisibility?.();
    release();
  });
  host.CompanionHost = Object.freeze({
    sync, hitRects,
    get activeId() { return active ? id : null; },
    get nativeVisible() { return nativeVisible; },
    click: () => behavior?.click(),
    resetClicks: () => behavior?.resetClicks(),
    drag: active => behavior?.drag(active),
    speech: (active, mouth) => behavior?.speech(active === true, mouth) ?? false,
  });
})(globalThis);
