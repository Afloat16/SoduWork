/*
 * Pet interaction, speech, animation, dragging, and cleanup. Throttle high-frequency work
 * with requestAnimationFrame and avoid transition: all.
 */

/* Convert exceptions to readable messages; retain raw error objects in the console only. */
function _humanErr(e, fallback) {
  try { console.error('[SoduWork]', e); } catch (_e) {}
  const m = String((e && e.message) || e || '');
  const detail = String((e && e.detail) || '').trim();
  if (/failed to fetch|networkerror|econn|network|fetch/i.test(m)) return fallback || '网络不太顺，稍后再试';
  if (/\b(401|403)\b|unauthor|forbid/i.test(m)) return '没权限或登录过期了';
  if (/\b404\b|not.?found/i.test(m)) return fallback || '没找到，可能已被改动';
  if (/\b413\b|too large/i.test(m)) return '文件太大了';
  if (detail) return detail.slice(0, 240);
  const rawMessage = e && typeof e.message === 'string' ? e.message.trim() : '';
  const message = rawMessage.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
  if (message && !/^HTTP\s+\d+$/i.test(message) &&
      ((e && e.status) || /系统安全存储不可用|本地模型配置|本地 Agent 默认模型存储|自动化本地模型选择|能力检测记录/.test(message))) {
    return message.slice(0, 240);
  }
  return fallback || '操作没成功，稍后再试';
}

/* Speech bubbles. */
let bubbleTimer = null;
let bubbleUndoTimer = null;
let bubbleVisible = false;
let bubbleEventId = '';
function hidePetBubble() {
  bubbleVisible = false;
  if (bubbleEventId) {
    bubbleEventId = '';
    globalThis.syncPetAction?.();
  }
  const bubble = document.getElementById('petBubble');
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  if (bubbleUndoTimer) { clearTimeout(bubbleUndoTimer); bubbleUndoTimer = null; }
  if (!bubble) return;
  if (bubble._undoHandler) { bubble.removeEventListener('click', bubble._undoHandler); bubble._undoHandler = null; }
  if (bubble._openHandler) { bubble.removeEventListener('click', bubble._openHandler); bubble._openHandler = null; }
  bubble.classList.remove('show', 'undoable');
  bubble.textContent = '';
}

function canShowPetNotice() {
  if (typeof cfg === 'undefined' || cfg.petVisible !== true ||
      typeof pet === 'undefined' || !pet || pet.isConnected === false ||
      !document.getElementById('petBubble')) return false;
  const style = getComputedStyle(pet), rect = pet.getBoundingClientRect();
  return style.display !== 'none' && style.visibility !== 'hidden' &&
    style.visibility !== 'collapse' && style.opacity !== '0' && rect.width > 0 && rect.height > 0 &&
    rect.left < window.innerWidth && rect.top < window.innerHeight && rect.left + rect.width > 0 && rect.top + rect.height > 0;
}

function _petViewportIntersection(area) {
  if (!area || ![area.x, area.y, area.width, area.height, window.innerWidth, window.innerHeight].every(Number.isFinite)) return null;
  const x = Math.max(0, area.x), y = Math.max(0, area.y);
  const right = Math.min(window.innerWidth, area.x + area.width), bottom = Math.min(window.innerHeight, area.y + area.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

function showPetNotice(msg, dur = 5000, eventId = '') {
  if (!canShowPetNotice()) { hidePetBubble(); return false; }
  const shown = _showPetBubble(msg, dur);
  if (shown && bubbleVisible && typeof eventId === 'string' && eventId) {
    bubbleEventId = eventId;
    const target = globalThis.syncPetAction?.();
    // A newly assigned reviewer may get the invitation without a task update.
    // The store coalesces reads and only publishes the current account's tasks.
    if (!target && eventId.startsWith('review:') && typeof Store !== 'undefined') {
      void Store.refreshTasks?.();
    }
  }
  return shown;
}

function _showPetBubble(msg, dur) {
  const bubble = document.getElementById('petBubble');
  if (!bubble) return false;
  hidePetBubble();
  if (typeof document.createElement === 'function' && typeof bubble.replaceChildren === 'function') {
    const text = document.createElement('span');
    text.className = 'pet-bubble-text';
    text.textContent = msg;
    bubble.replaceChildren(text);
  } else bubble.textContent = msg;
  bubbleVisible = true;
  bubble.classList.add('show');
  positionPetBubble();
  bubbleTimer = setTimeout(() => { hidePetBubble(); }, dur);
  return true;
}

/* Reuse this placement while the existing expiry timer owns the notice lifetime. */
function positionPetBubble() {
  if (!bubbleVisible || typeof pet === 'undefined' || !pet) return;
  const bubble = document.getElementById('petBubble');
  if (!bubble) return;
  const pr = pet.getBoundingClientRect();
  const fallback = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const candidate = typeof getOverlayWorkArea === 'function'
    ? getOverlayWorkArea(pr.left, pr.top, pr.width, pr.height, true) : fallback;
  const area = _petViewportIntersection(candidate);
  if (!area) { hidePetBubble(); return; }
  const margin = Math.min(8, area.width / 4, area.height / 4), gap = 12;
  const maxWidth = Math.max(1, area.width - margin * 2), maxHeight = Math.max(1, area.height - margin * 2);
  // Reset a previous small-display constraint before measuring on another screen.
  bubble.style.maxWidth = '';
  bubble.style.maxHeight = '';
  const content = bubble.querySelector?.('.pet-bubble-text');
  if (content) content.style.maxHeight = '';
  const style = getComputedStyle(bubble);
  const normalMax = parseFloat(style.maxWidth);
  bubble.style.maxWidth = Math.min(maxWidth, Number.isFinite(normalMax) ? normalMax : maxWidth) + 'px';
  const chromeHeight = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
    .reduce((total, key) => total + (parseFloat(style[key]) || 0), 0);
  const constrainHeight = limit => {
    bubble.style.maxHeight = Math.max(1, limit) + 'px';
    if (content) content.style.maxHeight = Math.max(0, limit - chromeHeight) + 'px';
    return Math.min(bubble.offsetHeight, Math.max(1, limit));
  };
  let height = constrainHeight(maxHeight);
  const above = Math.max(0, pr.top - gap - area.y - margin);
  const below = Math.max(0, area.y + area.height - margin - pr.bottom - gap);
  let placement = 'above';
  if (height > above) placement = height <= below || below > above ? 'below' : 'above';
  const space = placement === 'above' ? above : below;
  if (space > 0 && height > space) height = constrainHeight(space);
  const width = Math.min(bubble.offsetWidth, maxWidth);
  let left = pr.left + pr.width / 2 - width / 2;
  left = Math.max(area.x + margin, Math.min(left, area.x + area.width - margin - width));
  let top = placement === 'above' ? pr.top - gap - height : pr.bottom + gap;
  top = Math.max(area.y + margin, Math.min(top, area.y + area.height - margin - height));
  bubble.style.right = 'auto';
  bubble.style.transform = 'none';
  bubble.style.left = left + 'px';
  bubble.style.top = top + 'px';
  if (bubble.dataset) bubble.dataset.placement = placement;
  const tailMargin = Math.min(10, width / 2);
  const tail = Math.max(tailMargin, Math.min(pr.left + pr.width / 2 - left, width - tailMargin)) + 'px';
  if (typeof bubble.style.setProperty === 'function') bubble.style.setProperty('--pet-bubble-tail-left', tail);
}

/* Ordinary operation feedback uses the shared toast route in either window. */
function petSay(msg, dur = 2800) {
  const notifications = window.SoduWorkNotifications;
  return typeof notifications?.feedback === 'function' ? notifications.feedback(msg, dur) : false;
}

/*
 * Keep undo available through the local toast even when the pet is disabled. A visible
 * pet bubble is only a compatibility fallback for hosts without the shared helper.
 */
function petSayUndo(msg, onUndo, dur = 6000) {
  const notifications = window.SoduWorkNotifications;
  if (typeof notifications?.undo === 'function') return notifications.undo(msg, onUndo, dur);
  if (!showPetNotice(msg, dur)) return false;
  const bubble = document.getElementById('petBubble');
  bubble.classList.add('undoable');
  const handler = (e) => {
    e.stopPropagation();
    hidePetBubble();
    if (typeof onUndo === 'function') onUndo();
  };
  bubble._undoHandler = handler;
  bubble.addEventListener('click', handler);
  /* The bubble's hide timer also clears this compatibility action on expiry. */
  bubbleUndoTimer = setTimeout(() => {
    bubbleUndoTimer = null;
    if (bubble._undoHandler === handler) {
      bubble.removeEventListener('click', handler);
      bubble._undoHandler = null;
    }
    bubble.classList.remove('undoable');
  }, dur + 60);
  return true;
}

/* Reaction animation. */
function petReact(type) {
  const valid = ['bounce', 'shake'];
  if (!valid.includes(type)) return;
  pet.classList.remove('bounce', 'shake');
  void pet.offsetWidth; /* Force reflow to restart the animation. */
  pet.classList.add(type);
  setTimeout(() => pet.classList.remove(type), 650);
}

/*
 * Synthesize a notification sound with a noise burst and rising triangle-wave chime.
 * cfg.mute disables playback.
 */
let _audioCtx = null;
function _actx() {
  if (!_audioCtx) {
    try { _audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { _audioCtx = null; }
  }
  return _audioCtx;
}
/* Unlock the audio context on the first user gesture for autoplay-policy compatibility. */
function _unlockAudioOnce() {
  const ctx = _actx();
  if (ctx && ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
}
if (typeof document !== 'undefined') {
  ['pointerdown', 'keydown'].forEach(ev =>
    document.addEventListener(ev, _unlockAudioOnce, { capture: true, passive: true }));
}
/* Synthesize the sound only after the audio context is running. */
function _synthOpenBox(ctx) {
  const t = ctx.currentTime;
  /* Opening sound: a short high-pass noise burst. */
  const len = Math.floor(ctx.sampleRate * 0.08);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const dat = buf.getChannelData(0);
  for (let i = 0; i < len; i++) dat[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2);
  const ns = ctx.createBufferSource(); ns.buffer = buf;
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1100;
  const ng = ctx.createGain();
  ng.gain.setValueAtTime(0.22, t); ng.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
  ns.connect(hp).connect(ng).connect(ctx.destination); ns.start(t); ns.stop(t + 0.1);
  /* Two-note rising chime from C5 to G5. */
  [[523.25, 0.02], [783.99, 0.11]].forEach(([f, dly]) => {
    const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = f;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t + dly);
    g.gain.exponentialRampToValueAtTime(0.2, t + dly + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dly + 0.28);
    o.connect(g).connect(ctx.destination); o.start(t + dly); o.stop(t + dly + 0.3);
  });
}
function playOpenBox() {
  if (typeof cfg !== 'undefined' && cfg && cfg.mute) return;
  const ctx = _actx();
  if (!ctx) return;
  try {
    /*
     * Await resume before scheduling notes; a suspended audio timeline cannot play them.
     */
    if (ctx.state === 'suspended') {
      const p = ctx.resume();
      if (p && p.then) p.then(() => { try { _synthOpenBox(ctx); } catch (e) {} }).catch(() => {});
      else _synthOpenBox(ctx);
    } else {
      _synthOpenBox(ctx);
    }
  } catch (e) { /* Continue silently when audio is unavailable. */ }
}

/* Task reminder: two sets of three chimes, longer and louder than a notification. */
function _synthRemind(ctx) {
  const t = ctx.currentTime;
  [0, 0.55].forEach(rep => {
    [[880, 0], [659.25, 0.14], [880, 0.28]].forEach(([f, dly]) => {
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + rep + dly);
      g.gain.exponentialRampToValueAtTime(0.3, t + rep + dly + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + rep + dly + 0.4);
      o.connect(g).connect(ctx.destination); o.start(t + rep + dly); o.stop(t + rep + dly + 0.45);
    });
  });
}
function playRemindChime() {
  if (typeof cfg !== 'undefined' && cfg && cfg.mute) return;
  const ctx = _actx();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      const p = ctx.resume();
      if (p && p.then) p.then(() => { try { _synthRemind(ctx); } catch (e) {} }).catch(() => {});
      else _synthRemind(ctx);
    } else {
      _synthRemind(ctx);
    }
  } catch (e) { /* Continue silently when audio is unavailable. */ }
}

/* Stable layout dimensions also work while the pet is display:none. Reserve its
   full awake size rather than clamping against a transient idle animation. */
function _petPositionSize() {
  const rootStyle = getComputedStyle(document.documentElement);
  const scale = parseFloat(rootStyle.getPropertyValue?.('--ui-scale')) || 1;
  const style = getComputedStyle(pet);
  const baseWidth = pet.offsetWidth || parseFloat(style.width) || 72;
  const baseHeight = pet.offsetHeight || parseFloat(style.height) || 72;
  // Persist all styles relative to the original 72px box. Switching to a
  // portrait keeps the bottom center fixed, including across window sync.
  const shiftX = pet.dataset?.companionId ? (72 - baseWidth) / 2 : 0;
  const shiftY = pet.dataset?.companionId ? (72 - baseHeight) * (1 + scale) / 2 : 0;
  return { width: baseWidth * scale, height: baseHeight * scale, shiftX, shiftY,
    insetX: shiftX + (baseWidth - baseWidth * scale) / 2,
    insetY: shiftY + (baseHeight - baseHeight * scale) / 2 };
}

function _petPositionDisplay(x, y, size) {
  if (typeof getOverlayDisplay === 'function') return getOverlayDisplay(x + size.insetX, y + size.insetY, size.width, size.height, true);
  const area = typeof getOverlayWorkArea === 'function'
    ? getOverlayWorkArea(x, y, size.width, size.height, true)
    : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  return { ...area, workArea: area, id: null, scaleX: 1, scaleY: 1 };
}

/* Automatic geometry repairs are device-local facts, not a new preference
   choice. Merge only those fields into the latest mirror without setting the
   Store's revision/pending markers or publishing stale configuration to Hub. */
function _persistPetPlacementLocally(patch) {
  try {
    const storage = window.localStorage;
    if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return;
    const key = typeof LS_CFG === 'string' ? LS_CFG : 'soduwork_work_cfg_v5';
    const raw = storage.getItem(key), latest = raw ? JSON.parse(raw) : {};
    if (!latest || typeof latest !== 'object' || Array.isArray(latest)) return;
    let changed = false;
    for (const field of ['hubX', 'hubY', 'petAnchor', 'docked']) {
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
      if (JSON.stringify(latest[field]) === JSON.stringify(patch[field])) continue;
      changed = true;
      if (patch[field] === undefined) delete latest[field];
      else latest[field] = patch[field];
    }
    if (changed) storage.setItem(key, JSON.stringify(latest));
  } catch (_) { /* Keep safe in-memory placement when the local mirror is unavailable. */ }
}

function _validPetPositionAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return false;
  const id = anchor.displayId;
  if (!(typeof id === 'string' && id.length || typeof id === 'number' && Number.isFinite(id))) return false;
  if (![anchor.offsetX, anchor.offsetY, anchor.displayX, anchor.displayY].every(Number.isFinite)) return false;
  if (!(anchor.savedX === undefined && anchor.savedY === undefined) &&
      ![anchor.savedX, anchor.savedY].every(Number.isFinite)) return false;
  return [anchor.scaleX, anchor.scaleY].every(value => value === undefined || Number.isFinite(value) && value > 0);
}

function _placePetPosition(x, y, display, size, persist) {
  let area = display.workArea || display;
  const clamped = target => ({
    x: Math.round(Math.max(target.x - size.insetX, Math.min(x, target.x - size.insetX + Math.max(0, target.width - size.width)))),
    y: Math.round(Math.max(target.y - size.insetY, Math.min(y, target.y - size.insetY + Math.max(0, target.height - size.height)))),
  });
  let point = clamped(area);
  const rounding = 0.51;
  if (point.x + size.insetX < -rounding || point.y + size.insetY < -rounding ||
      point.x + size.insetX + size.width > window.innerWidth + rounding || point.y + size.insetY + size.height > window.innerHeight + rounding) {
    const visible = _petViewportIntersection(area);
    if (visible && visible.width >= size.width && visible.height >= size.height) {
      area = visible;
      point = clamped(area);
    } else hidePetBubble();
    // A delayed native resize must never move the pet onto another display or
    // turn temporary viewport clipping into a saved position.
    persist = false;
  }
  const nx = point.x, ny = point.y;
  if (dragging) {
    // Move the existing layer directly. The independent translate property
    // composes with the pet's UI scale and bypasses its transform transition.
    const delta = (nx + size.shiftX - _dragLeft) + 'px ' + (ny + size.shiftY - _dragTop) + 'px';
    if (pet.style.translate !== delta) pet.style.translate = delta;
    // Only a visible notice needs layout. Coalesce its measurement separately
    // so the pointer never waits for a frame or forces a synchronous reflow.
    if (bubbleVisible && _dragBubbleFrame === null) {
      _dragBubbleFrame = requestAnimationFrame(() => {
        _dragBubbleFrame = null;
        positionPetBubble();
      });
    }
    return;
  }
  if (pet.style.translate) pet.style.translate = '';
  const left = (nx + size.shiftX) + 'px', top = (ny + size.shiftY) + 'px';
  if (pet.style.right !== 'auto') pet.style.right = 'auto';
  if (pet.style.bottom !== 'auto') pet.style.bottom = 'auto';
  if (pet.style.left !== left) pet.style.left = left;
  if (pet.style.top !== top) pet.style.top = top;
  if (persist) {
    const anchor = display.id != null ? { displayId: display.id, offsetX: nx - area.x, offsetY: ny - area.y,
      displayX: display.x, displayY: display.y, scaleX: display.scaleX || 1, scaleY: display.scaleY || 1,
      savedX: nx, savedY: ny } : null;
    const changed = cfg.hubX !== nx || cfg.hubY !== ny || JSON.stringify(cfg.petAnchor || null) !== JSON.stringify(anchor);
    cfg.hubX = nx; cfg.hubY = ny;
    if (anchor) cfg.petAnchor = anchor;
    else delete cfg.petAnchor;
    if (persist === 'user') { if (changed) saveCfg('hubX', 'hubY'); }
    else _persistPetPlacementLocally({ hubX: nx, hubY: ny, petAnchor: anchor || undefined });
  }
  positionPetBubble();
}

/* Save only primary work-area positions; pointer capture and drag thresholds stay
   with the existing gesture handlers. Gaps and taskbars are not resting places. */
function setPetPos(x, y, commit = true) {
  if (!pet || !Number.isFinite(x) || !Number.isFinite(y)) return;
  // Drag frames only paint. Measure again on release before saving the final anchor.
  const size = commit ? _petPositionSize() : (_dragSize ??= _petPositionSize());
  const display = _petPositionDisplay(x, y, size);
  const persist = commit && (typeof hasOverlayDisplayInfo !== 'function' || hasOverlayDisplayInfo());
  _placePetPosition(x, y, display, size, persist ? 'user' : false);
}

function clampPetIntoView() {
  restorePetPos();
}

/*
 * Shift the pet temporarily inward when the expanded ring would cross the screen edge.
 * Clear the transform on mouseleave; the invisible bridge preserves hover across the gap.
 */
function _keepRingOnScreen() {
  if (!pet) return;
  const btns = pet.querySelectorAll('.ring-btn');
  if (!btns.length || !btns[0].getClientRects().length) return;
  /*
   * Compute final button centers from layout coordinates and scaled ring offsets. Measuring
   * during the opening animation would underestimate their final extent.
   */
  const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1;
  const pcx = pet.offsetLeft + pet.offsetWidth / 2;
  const pcy = pet.offsetTop + pet.offsetHeight / 2;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  btns.forEach(b => {
    const bs = getComputedStyle(b);
    const rx = parseFloat(bs.getPropertyValue('--rx')) || 0;
    const ry = parseFloat(bs.getPropertyValue('--ry')) || 0;
    const bcx = pcx + rx * scale, bcy = pcy + ry * scale;
    if (bcx < minX) minX = bcx; if (bcy < minY) minY = bcy;
    if (bcx > maxX) maxX = bcx; if (bcy > maxY) maxY = bcy;
  });
  const PAD = 22 * scale, M = 10;   /* Scale the 18px button radius and margin with ui-scale. */
  minX -= PAD; minY -= PAD; maxX += PAD; maxY += PAD;
  let dx = 0, dy = 0;
  if (minX < M) dx = M - minX; else if (maxX > window.innerWidth - M) dx = (window.innerWidth - M) - maxX;
  if (minY < M) dy = M - minY; else if (maxY > window.innerHeight - M) dy = (window.innerHeight - M) - maxY;
  pet.style.transform = (dx || dy)
    ? 'translate(' + Math.round(dx) + 'px,' + Math.round(dy) + 'px) scale(var(--ui-scale,1))'
    : '';
  positionPetBubble();
}

/* Dragging. */
let dragging = false;
let petPointerId = null;
let releasePetPointer = null;
let dragOX = 0, dragOY = 0;       /* Initial pointer coordinates. */
let dragPX = 0, dragPY = 0;       /* Initial pet coordinates. */
let _dragLeft = 0, _dragTop = 0;  /* Fixed layout origin until release. */
let _dragBubbleFrame = null;
let _dragSize = null;
let _pendX = 0, _pendY = 0;
let _downOnRing = false;   /* Track whether pointerdown targeted a ring action. */
let _pressedPetAction = null;

function _isPetControlClick(e) {
  return e.ctrlKey && /Mac/.test(globalThis.navigator?.platform || '');
}

function _onPetPointerDown(e) {
  if (e.button !== 0 || petPointerId !== null || _isPetControlClick(e)) return;
  if (e.target?.closest?.('#petUnreadBadge')) return;
  if (e.target?.closest?.('#petActionBadge')) {
    _pressedPetAction = globalThis.CompanionActivity?.action(bubbleEventId);
    return;
  }
  petPointerId = e.pointerId;
  dragOX = e.clientX;
  dragOY = e.clientY;
  _dragLeft = pet.offsetLeft;
  _dragTop = pet.offsetTop;
  if (pet.dataset?.companionId && typeof _petPositionSize === 'function') {
    _dragSize = _petPositionSize();
    dragPX = _dragLeft - _dragSize.shiftX;
    dragPY = _dragTop - _dragSize.shiftY;
  } else {
    const rect = pet.getBoundingClientRect();
    dragPX = rect.left;
    dragPY = rect.top;
  }
  dragging = false;
  _downOnRing = !!(e.target && e.target.closest && e.target.closest('#petRing'));
  /*
   * Capture the original pressed element so fast movement stays attached without
   * redirecting ring clicks to the pet container. Expand only after the threshold.
   */
  document.addEventListener('pointermove', _onPetPointerMove);
  document.addEventListener('pointerup', _onPetPointerUp);
  document.addEventListener('pointercancel', _onPetPointerUp);
  window.addEventListener('blur', _onPetPointerBlur);
  if (typeof captureOverlayPointer === 'function') releasePetPointer = captureOverlayPointer(e, _onPetPointerBlur);
  /* Use the default hover cursor and switch to grabbing only while pressed.
   Functional ring buttons retain click behavior instead of starting a drag. */
  if (!_downOnRing && typeof armGrabCursor === 'function') armGrabCursor(false);
  e.preventDefault();
}

function _onPetPointerMove(e) {
  if (petPointerId === null || e.pointerId !== petPointerId) return;
  if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
    _onPetPointerUp(e);
    return;
  }
  const dx = e.clientX - dragOX;
  const dy = e.clientY - dragOY;
  if (!dragging) {
    if (dx * dx + dy * dy < 16) return; /* Ignore movement below the 4px drag threshold. */
    dragging = true;
    expandForOverlay(); /* Disable mouse passthrough when dragging starts so document continues receiving pointer events. */
    /*
     * Enter drag mode before per-frame movement to avoid rebuilding the native window region
     * every frame.
     */
    if (typeof beginOverlayDrag === 'function') beginOverlayDrag();
    pet.classList.add('dragging');
    globalThis.CompanionHost?.drag(true);
    if (typeof armGrabCursor === 'function') armGrabCursor(true);   /* Activate the drag cursor immediately once dragging starts. */
    pet.classList.remove('ring-open'); /* Hide the action ring while dragging. */
    pet.style.transform = '';          /* Clear the temporary ring offset before moving the pet. */
  }
  _pendX = dragPX + dx;
  _pendY = dragPY + dy;
  setPetPos(_pendX, _pendY, false);
}

/*
 * Task-area visibility participates in Electron's existing interactive hit-testing; avoid
 * unpaired overlay-depth changes for simple clicks.
 */
function _onPetPointerUp(e) {
  if (petPointerId === null || (e && e.pointerId !== petPointerId)) return;
  // Chromium can deliver the release ahead of the last move. A cancellation,
  // blur or missing button must still use the last known pressed position.
  if (dragging && e?.type === 'pointerup' && e.button === 0 &&
      Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
    const x = dragPX + (e.clientX - dragOX), y = dragPY + (e.clientY - dragOY);
    if (x !== _pendX || y !== _pendY) {
      _pendX = x;
      _pendY = y;
      setPetPos(x, y, false);
    }
  }
  petPointerId = null;
  const wasDragging = dragging;
  if (_dragBubbleFrame !== null) { cancelAnimationFrame(_dragBubbleFrame); _dragBubbleFrame = null; }
  _dragSize = null;
  dragging = false;
  dragOX = dragOY = 0;
  pet.classList.remove('dragging');
  document.removeEventListener('pointermove', _onPetPointerMove);
  document.removeEventListener('pointerup', _onPetPointerUp);
  document.removeEventListener('pointercancel', _onPetPointerUp);
  window.removeEventListener('blur', _onPetPointerBlur);
  if (releasePetPointer) { releasePetPointer(); releasePetPointer = null; }
  if (typeof disarmGrabCursor === 'function') disarmGrabCursor();
  /*
   * Shrink only after an actual drag to balance expandForOverlay. Shrinking before a click
   * would reenable passthrough and swallow ring actions.
   */
  if (wasDragging) {
    if (typeof endOverlayDrag === 'function') endOverlayDrag();
    shrinkFromOverlay();
    globalThis.CompanionHost?.drag(false);
    // Replace the temporary translation with the saved layout position once.
    setPetPos(_pendX, _pendY);
  } else if (!_downOnRing && e?.type === 'pointerup' && e.button === 0) {
    globalThis.CompanionHost?.click();
  }
}

function _onPetPointerBlur() {
  _onPetPointerUp();
}

function _onPetContextMenu(e) {
  e.preventDefault();
  e.stopPropagation();
  if (petPointerId !== null || dragging || ((e.buttons & 1) && !_isPetControlClick(e)) ||
      e.target?.closest?.('#petRing, #petUnreadBadge, #petActionBadge')) return;
  globalThis.CompanionHost?.resetClicks?.();
  globalThis.CompanionMenu?.open(e);
}

function _onPetBadgeClick(e) {
  e.stopPropagation();
  if (e.currentTarget.hidden || e.detail > 1 || petPointerId !== null || dragging) return;
  globalThis.CompanionHost?.resetClicks?.();
  if (typeof openNoticeEntry === 'function') openNoticeEntry();
  else if (typeof openNoticePanel === 'function') openNoticePanel();
}

function syncPetAction() {
  const badge = document.getElementById('petActionBadge');
  if (!badge) return;
  const target = globalThis.CompanionActivity?.action(bubbleEventId);
  if (badge.hidden !== !target) badge.hidden = !target;
  if (!target) return;
  const label = target.kind === 'review' ? '查看待验收需求' : target.kind === 'chat' ? '打开待确认会话' : '查看待办';
  const title = globalThis.SoduWorkI18n?.translateText(label) || label;
  if (badge.title !== title) {
    badge.title = title;
    badge.setAttribute('aria-label', title);
  }
  return target;
}

function _onPetActionClick(e) {
  e.stopPropagation();
  const pressed = _pressedPetAction;
  _pressedPetAction = null;
  if (e.currentTarget.hidden || e.detail > 1 || petPointerId !== null || dragging) return;
  const target = globalThis.CompanionActivity?.action(bubbleEventId);
  // A new delivery can replace the pending review without changing the task ID.
  if (!target || (e.detail && (pressed?.kind !== target.kind || pressed.id !== target.id ||
      pressed.reviewRequestId !== target.reviewRequestId || pressed.reviewArtifactId !== target.reviewArtifactId))) return;
  globalThis.CompanionHost?.resetClicks?.();
  if (target.kind === 'chat') return void globalThis.openPiChatEntry?.(target.id);
  const route = { requirementId: target.id, focusApproval: true };
  if (target.reviewRequestId) route.reviewRequestId = target.reviewRequestId;
  if (target.reviewArtifactId) route.reviewArtifactId = target.reviewArtifactId;
  if (!globalThis.WinSync?.routeToWorkWindow('history', route)) globalThis.openDetailEntry?.(target.id);
}

/* Update pet state. */
function updatePet() {
  if (!pet) return;
  const unfinished = tasks.filter(t => t.status === 'todo' || t.status === 'doing');
  const doing = tasks.some(t => t.status === 'doing' && globalThis.CompanionActivity?.canReportTaskWork(t) !== false);
  const allDone = tasks.length > 0 && unfinished.length === 0;

  const remind = cfg.remind && cfg.remind !== 'off' && unfinished.length > 0;
  const desired = new Set([allDone ? 'floaty' : 'idle']);
  if (remind) desired.add(cfg.remind === 'strong' ? 'remind-strong' : 'remind-light');
  for (const name of ['idle','floaty','bounce','shake','remind-light','remind-strong']) {
    if (pet.classList.contains(name) !== desired.has(name)) pet.classList.toggle(name, desired.has(name));
  }

  /* Rebuild the SVG when character or gender changes. */
  renderPetSVG(cfg.gender);

  /* Static orbs keep their existing task and reminder behavior. */
  const soduWorkState = allDone ? 'complete' : (doing ? 'working' : (unfinished.length ? 'ready' : 'resting'));
  if (globalThis.CompanionActivity) globalThis.CompanionActivity.sync(tasks);
  else globalThis.CompanionHost?.sync(soduWorkState);
  if (typeof SoduWorkPetSkin !== 'undefined' && SoduWorkPetSkin.setState) {
    SoduWorkPetSkin.setState(soduWorkState);
  }

  /* Update the shadow color. */
  const ds = getPetShadowColor ? getPetShadowColor(cfg.gender) : 'rgba(0,0,0,.22)';
  const shadow = pet.querySelector('.pet-shadow');
  if (shadow && shadow.style.getPropertyValue('--remind-color') !== ds) shadow.style.setProperty('--remind-color', ds);
}

/* The task ring action toggles the task UI and sidebar while keeping the pet visible. */
function _toggleTasks() {
  cfg.dockVisible = !(cfg.dockVisible === true && cfg.tasksOn !== false);
  cfg.tasksOn = true;
  saveCfg('dockVisible', 'tasksOn');

  _syncSidebar();
  if (typeof petSay === 'function') petSay(!cfg.dockVisible ? '桌面快捷栏已隐藏' : '桌面快捷栏已显示');
}
/* Restore saved position and visibility state. */
function restorePetPos() {
  if (!pet) return;
  // A resize, style change or late startup restore must keep the live drag point
  // and remeasure its bounds without restoring or saving stale coordinates.
  if (dragging) {
    _dragSize = null;
    setPetPos(_pendX, _pendY, false);
    return;
  }
  /* Clear obsolete cfg.docked state so legacy edge docking cannot hide the pet. */
  if (cfg.docked) { cfg.docked = false; _persistPetPlacementLocally({ docked: false }); }
  const size = _petPositionSize(), saved = Number.isFinite(cfg.hubX) && Number.isFinite(cfg.hubY);
  let x = saved ? cfg.hubX : 0, y = saved ? cfg.hubY : 0;
  let anchor = saved && _validPetPositionAnchor(cfg.petAnchor) ? cfg.petAnchor : null;
  // A late Hub config can replace coordinates without carrying an anchor. The
  // local anchor must describe this same point before it can select a display.
  if (anchor && anchor.savedX !== undefined && (anchor.savedX !== x || anchor.savedY !== y)) anchor = null;
  const display = _petPositionDisplay(x, y, size), area = display.workArea || display;
  const sameDisplay = anchor && display.id != null && String(anchor.displayId) === String(display.id);
  if (saved && sameDisplay) {
    const sx = display.scaleX || 1, sy = display.scaleY || 1;
    const oldSx = anchor.scaleX ?? 1, oldSy = anchor.scaleY ?? 1;
    const frameChanged = display.x !== anchor.displayX || display.y !== anchor.displayY || sx !== oldSx || sy !== oldSy;
    if (anchor.savedX === undefined && !frameChanged &&
        (Math.abs(display.workArea.x + anchor.offsetX - x) > .001 || Math.abs(display.workArea.y + anchor.offsetY - y) > .001)) {
      anchor = null;
    } else if (frameChanged) {
      x = display.workArea.x + anchor.offsetX * sx / oldSx;
      y = display.workArea.y + anchor.offsetY * sy / oldSy;
    }
  }
  const rounding = 0.51;
  const inside = x + size.insetX >= area.x - rounding && y + size.insetY >= area.y - rounding &&
    x + size.insetX + size.width <= area.x + area.width + rounding &&
    y + size.insetY + size.height <= area.y + area.height + rounding;
  // Legacy secondary-screen locations and invalid points use the same friendly
  // primary-screen default as first launch. Valid primary positions stay put.
  const canClampPortrait = size.shiftY && x >= area.x && y >= area.y &&
    x < area.x + area.width && y < area.y + area.height;
  if (!saved || anchor && !sameDisplay || (!inside && !canClampPortrait)) {
    x = area.x + area.width - 24 - size.width - size.insetX;
    y = area.y + area.height - 24 - size.height - size.insetY;
  }
  _placePetPosition(x, y, display, size, typeof hasOverlayDisplayInfo !== 'function' || hasOverlayDisplayInfo() ? 'local' : false);
  /* _syncSidebar() owns shortcut-dock visibility and placement. */
}

/* Bind events. */
function _bindPetEvents() {
  if (!pet) return;
  if (window.soduWorkAPI && soduWorkAPI.onOverlayWindowBlur && !window.__taskBlurBound) {
    window.__taskBlurBound = true;
    soduWorkAPI.onOverlayWindowBlur(() => {

      closeDockMore();
      globalThis.CompanionMenu?.close();
      const menu = document.querySelector('.ctx-menu.show');
      if (menu) menu.classList.remove('show');
      if (typeof _syncSidebar === 'function') _syncSidebar();
      /*
       * After blur parks the transparent window, report all still-visible pet and dock regions
       * so they do not remain clipped to 1x1.
       */
      if (typeof requestOverlayShapeSync === 'function') requestOverlayShapeSync(240, true);
    });
  }
  pet.addEventListener('pointerdown', _onPetPointerDown);
  /*
   * Register document pointer listeners on pointerdown so dragging continues outside the
   * pet's bounds.
   */
  pet.addEventListener('contextmenu', _onPetContextMenu);
  document.getElementById('petUnreadBadge')?.addEventListener('click', _onPetBadgeClick);
  document.getElementById('petActionBadge')?.addEventListener('click', _onPetActionClick);
  /* Prevent native image and selection dragging. */
  pet.addEventListener('dragstart', e => e.preventDefault());
  pet.addEventListener('transitionend', positionPetBubble);
  pet.addEventListener('animationend', positionPetBubble);
  /*
   * Use mouseenter, mouseleave, and ring-open because CSS hover is unreliable during
   * transparent-window passthrough.
   */
  pet.addEventListener('mouseenter', () => {
    if (!dragging) { pet.classList.add('ring-open'); _keepRingOnScreen(); }
  });
  pet.addEventListener('mouseleave', () => {
    pet.classList.remove('ring-open');
    pet.style.transform = '';   /* Reset the temporary offset used to keep the expanded ring on screen. */
    positionPetBubble();
  });
}

/* Global dragend cleanup removes stale drag styles. */
document.addEventListener('dragend', () => {
  if (petPointerId !== null) {
    _onPetPointerBlur();
    return;
  }
  document.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
  shrinkFromOverlay();
});

/*
 * Recheck bounds after startup because HiDPI viewport dimensions may settle after
 * restoration without a resize event. Valid positions remain unchanged.
 */
window.addEventListener('load', () => {
  [150, 600, 1500].forEach(ms => setTimeout(() => {
    try { clampPetIntoView(); } catch (e) {}
    /* Reposition the dock after viewport dimensions settle so edge alignment remains correct. */
    try { if (typeof _syncSidebar === 'function') _syncSidebar(); } catch (e) {}
  }, ms));
});

window.addEventListener('resize', clampPetIntoView);
window.addEventListener('overlay-displays-changed', clampPetIntoView);

/* Initialize after DOM readiness. */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    _bindPetEvents();
    _syncSidebar();
    restorePetPos();
  });
} else {
  _bindPetEvents();
  _syncSidebar();
  restorePetPos();
}
