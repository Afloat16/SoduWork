/* Interaction is transient. Only the five explicit preferences are saved.
   The desktop owns the one input sampler, previews use local events only. */
(function (host) {
  'use strict';

  const defaults = Object.freeze({ enabled: true, follow: 'gaze', click: true, idle: true, idleMinutes: 5 });
  // A quick second tap upgrades the greeting. Let the resulting animation play
  // through even if more clicks arrive, without queuing extra work.
  const repeatWindow = 700, cheerDuration = 900;
  const restSeconds = 10, previewRestMs = 1200;
  // Reach a full turn just inside the visible frame, on desktop and in preview.
  const gazeReach = 0.42;
  const clock = () => host.performance?.now() ?? Date.now();
  const clamp = value => Math.max(-1, Math.min(1, value));
  function preferences(config) {
    const input = config?.petBehavior;
    const result = { ...defaults };
    for (const key of ['enabled', 'click', 'idle']) {
      if (typeof input?.[key] === 'boolean') result[key] = input[key];
    }
    if (input?.follow === 'fixed') result.follow = 'fixed';
    if ([1, 5, 10, 30].includes(input?.idleMinutes)) result.idleMinutes = input.idleMinutes;
    return result;
  }

  function bind(node, actor, item, config, preview, onSleepChanged) {
    let prefs, dragging = false, disposed = false;
    let phase = 'ready', idleSince = clock(), previewTimer;
    let lookX = 0, lookY = 0, lastTap = null, lastCheer = null, speaking = false;
    // Task feed: resting = no open tasks, ready = pending work. Only the
    // former can enter the independent ready -> resting -> sleep sequence.
    let state = 'resting', sampleTimer, generation = 0;
    const reduced = host.matchMedia?.('(prefers-reduced-motion: reduce)');
    const dynamic = item.renderer !== 'static';
    const enabled = () => !disposed && dynamic && prefs.enabled;
    const moving = () => enabled() && !reduced?.matches;
    const pose = () => preview ? actor.state : state;
    const available = () => !['working', 'complete'].includes(pose()) && !dragging && !speaking;
    const gaze = () => moving() && prefs.follow === 'gaze' && item.capabilities?.gaze !== 'none';
    const send = event => actor.interact?.(event);

    function look(x, y) {
      if (lookX === x && lookY === y) return;
      lookX = x;
      lookY = y;
      send({ type: 'look', x, y });
    }
    function point(x, y) {
      if (!gaze() || !available() || phase !== 'ready') return;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return look(0, 0);
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) return look(0, 0);
      const dx = x - r.left - r.width / 2;
      const dy = r.top + r.height / 2 - y;
      // Measure from the displayed bounds so the whole character responds at
      // every scale. The preview already stops at pointerleave.
      let strength = 1;
      if (!preview) {
        const gap = Math.hypot(Math.max(0, Math.abs(dx) - r.width / 2),
          Math.max(0, Math.abs(dy) - r.height / 2));
        const side = Math.min(r.width, r.height);
        if (gap >= side * 0.75) return look(0, 0);
        // Fade across the outer half-width. PetMotion smooths sudden exits.
        const t = Math.max(0, (gap / side - 0.25) / 0.5);
        strength = 1 - t * t * (3 - 2 * t);
      }
      const horizontal = dx / (r.width * gazeReach);
      const vertical = dy / (Math.min(r.height, r.width * 1.4) * gazeReach);
      const distance = Math.max(1, Math.hypot(horizontal, vertical));
      const rounded = n => Math.round(40 * strength * clamp(n / distance)) / 40;
      look(rounded(horizontal), rounded(vertical));
    }
    function transition(next) {
      if (phase === next || disposed) return;
      if (next !== 'ready' && (!enabled() || !prefs.idle || !available())) return;
      const wasSleeping = phase === 'sleep';
      phase = next;
      resetClicks();
      look(0, 0);
      if (wasSleeping) send({ type: 'wake' });
      if (next === 'sleep') send({ type: 'sleep' });
      else actor.setState(next);
      onSleepChanged?.(next !== 'ready', next);
    }
    function wake() {
      clearTimeout(previewTimer);
      idleSince = clock();
      transition('ready');
    }
    function toggleSleep() {
      if (!preview || !enabled() || !prefs.idle || !available()) return false;
      if (phase !== 'ready') {
        wake();
        return false;
      }
      // Demonstrate both phases locally without changing the desktop timer.
      transition('resting');
      previewTimer = setTimeout(() => transition('sleep'), previewRestMs);
      return true;
    }
    function resetClicks() {
      lastTap = lastCheer = null;
    }
    function click() {
      if (!enabled() || !available()) return;
      wake();
      // The appearance tab may have selected the seated pose explicitly.
      if (preview && actor.state === 'resting' && prefs.click) {
        actor.setState('ready');
        onSleepChanged?.(false, 'ready');
      }
      if (!prefs.click || !moving()) return;
      const now = Date.now();
      const repeat = lastTap !== null && now >= lastTap && now - lastTap <= repeatWindow;
      lastTap = now;
      if (repeat && lastCheer !== null && now - lastCheer < cheerDuration) return;
      lastCheer = repeat ? now : null;
      send({ type: 'tap', repeat });
    }
    function stopSampling() {
      ++generation;
      clearTimeout(sampleTimer);
    }
    function schedule(ms) {
      if (preview || !enabled() || !available() || !host.soduWorkAPI?.getCompanionInput) return;
      if (!gaze() && !(prefs.idle && state === 'resting')) return;
      sampleTimer = setTimeout(sample, ms);
    }
    async function sample() {
      const token = generation;
      let input;
      try { input = await host.soduWorkAPI.getCompanionInput(); } catch (_) { /* Overlay may have closed. */ }
      if (token !== generation || disposed) return;
      if (!input) { look(0, 0); schedule(1000); return; }
      const idle = Number.isFinite(input.idleSeconds) ? Math.max(0, input.idleSeconds) : 0;
      if (prefs.idle && state === 'resting') {
        // OS inactivity can predate the end of work, a local click or the
        // current mount. Neither clock alone can start a nap prematurely.
        const elapsed = Math.min(idle, (clock() - idleSince) / 1000);
        const wait = prefs.idleMinutes * 60;
        if (elapsed < wait) transition('ready');
        else {
          if (phase === 'ready') transition('resting');
          if (elapsed >= wait + restSeconds) transition('sleep');
        }
      }
      if (idle >= 3 || phase !== 'ready') look(0, 0);
      else point(input.x, input.y);
      // Bound IPC while moving, then back off on a stationary or sleeping desktop.
      schedule(phase !== 'ready' ? 350 : !gaze() ? 1000 : idle >= 3 ? 220 : 65);
    }
    function reset() {
      stopSampling();
      resetClicks();
      wake();
      dragging = speaking = false;
      lookX = lookY = 0;
      send({ type: 'reset' });
    }
    function refresh(force = false) {
      if (disposed) return;
      const next = preferences(config);
      if (!force && prefs && Object.keys(next).every(key => prefs[key] === next[key])) return;
      if (prefs) reset();
      prefs = next;
      schedule(0);
    }
    function setState(next) {
      if (disposed || state === next) return;
      reset();
      state = next;
      schedule(0);
    }
    function drag(active) {
      if (!enabled() || active === dragging || (active && ['working', 'complete'].includes(pose()))) return;
      if (active && speaking) speech(false);
      resetClicks();
      stopSampling();
      wake();
      look(0, 0);
      dragging = active;
      if (moving()) send({ type: 'drag', active });
      if (!active) schedule(0);
    }
    // Reserved for a future trusted voice player. No audio, permission or task changes here.
    function speech(active, mouth = 0) {
      if (!moving() || !item.capabilities?.speech || dragging || (active && !speaking && !available())) return false;
      if (!active && !speaking) return false;
      if (!speaking) {
        resetClicks();
        stopSampling();
        wake();
        look(0, 0);
      }
      const accepted = send({ type: 'speech', active, mouth: active && Number.isFinite(mouth) ? Math.max(0, clamp(mouth)) : 0 });
      speaking = active && !!accepted;
      if (!speaking) {
        wake();
        schedule(0);
      }
      return !!accepted;
    }
    const pointer = e => {
      if (!enabled()) return;
      wake();
      point(e.clientX, e.clientY);
    };
    const leave = () => look(0, 0);
    const motionChanged = () => refresh(true);
    const listeners = preview ? { pointermove: pointer, pointerleave: leave, click }
      : { pointerenter: wake, pointerdown: wake };
    if (dynamic) {
      for (const [key, fn] of Object.entries(listeners)) node.addEventListener(key, fn);
      reduced?.addEventListener('change', motionChanged);
    }
    refresh();
    return {
      refresh, setState, click, resetClicks, drag, speech, wake, toggleSleep,
      dispose() {
        if (disposed) return;
        disposed = true;
        reset();
        for (const [key, fn] of Object.entries(listeners)) node.removeEventListener(key, fn);
        reduced?.removeEventListener('change', motionChanged);
      }
    };
  }

  host.CompanionBehavior = Object.freeze({
    preferences, restSeconds,
    desktop: (node, actor, item, cfg) => bind(node, actor, item, cfg, false),
    preview: (node, actor, item, cfg, onSleepChanged) => bind(node, actor, item, cfg, true, onSleepChanged),
  });
})(globalThis);
