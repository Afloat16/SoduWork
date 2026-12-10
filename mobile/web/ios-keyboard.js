(function (global) {
  'use strict';
  const device = global.navigator;
  const ios = /iP(?:hone|ad|od)/.test(device.userAgent) ||
    (device.platform === 'MacIntel' && device.maxTouchPoints > 1);
  const viewport = global.visualViewport;
  if (!ios || !viewport) return;

  // Flutter consumes the keyboard inset. Correct Safari's additional outer pan,
  // without resizing Flutter or scrolling the conversation itself.
  let editing = false, closing = false, frame = 0, until = 0, lastPan = '';
  let notifying = false, dismissalPending = false;
  const geometry = () => [viewport.height, viewport.width,
    global.document.documentElement.clientHeight,
    global.document.documentElement.clientWidth].join(':');
  let reported = '';
  const managedElement = node => /^(INPUT|TEXTAREA)$/.test(node?.tagName || '') &&
    node.classList?.contains('flt-text-editing');
  const managedInput = event =>
    (event.composedPath?.() || [event.target]).some(managedElement);
  function repair() {
    frame = 0;
    if (!editing && !dismissalPending) return;
    if (Math.abs((viewport.scale || 1) - 1) <= .05) {
      // Ending the input connection also changes Flutter's inset calculation,
      // even while Safari still reports the old visual height. Re-evaluate on
      // the first frame after blur, once Flutter has handled the closed input.
      // Refocusing another Flutter field must not trigger this dismissal path.
      const dismissed = dismissalPending && !managedElement(global.document.activeElement);
      dismissalPending = false;
      // Safari can update the visual bounds before delivering resize on keyboard
      // dismissal. Notify Flutter from the measured bounds, never a guessed inset.
      if (closing || dismissed) {
        const current = geometry();
        if (dismissed || current !== reported) {
          reported = current;
          notifying = true;
          try { viewport.dispatchEvent(new global.Event('resize')); }
          finally { notifying = false; }
        }
      }
      if (!editing) return;
      const left = viewport.offsetLeft || 0, top = viewport.offsetTop || 0;
      const x = global.scrollX || 0, y = global.scrollY || 0;
      if (Math.max(Math.abs(left), Math.abs(top), Math.abs(x), Math.abs(y)) < 1) lastPan = '';
      else {
        // A changing keyboard height alone must not scroll the page again.
        const pan = [left, top, x, y].join(':');
        if (pan !== lastPan) {
          lastPan = pan;
          global.scrollTo(0, 0);
        }
      }
    }
    if (closing) {
      if (global.performance.now() < until) schedule();
      else { editing = false; closing = false; lastPan = ''; }
    }
  }
  function schedule() {
    if ((editing || dismissalPending) && !frame) frame = global.requestAnimationFrame(repair);
  }
  function settle() {
    // Only dismissal needs to sample silent, delayed final metrics. Opening
    // follows native viewport events instead of polling through the animation.
    until = global.performance.now() + 700;
    schedule();
  }
  global.document.addEventListener('focusin', event => {
    // Flutter's safeRemove transfers focus to its view before removing the
    // editor. Keep the dismissal active through Safari's later pan and resize.
    if (closing && event.target?.tagName === 'FLUTTER-VIEW') {
      schedule();
      return;
    }
    editing = managedInput(event);
    closing = false;
    if (editing) dismissalPending = false;
    lastPan = '';
    schedule();
  }, true);
  global.document.addEventListener('focusout', event => {
    if (!editing || !managedInput(event)) return;
    closing = true;
    dismissalPending = true;
    settle();
  }, true);
  viewport.addEventListener('resize', () => {
    if (notifying) return;
    if (closing) reported = geometry();
    schedule();
  });
  viewport.addEventListener('scroll', schedule);
  global.addEventListener('scroll', schedule, {passive: true});
})(window);
