'use strict';

const { isTrusted: trustedDesktopFrame } = require('./access-control/preferences');
const MAX_EVENTS = 512;
const MAX_TEXT = 2000;

/* Choose one existing renderer surface. This router neither opens windows nor
   uses focus, native notifications, or a second delivery after an uncertain IPC. */
function create({ getOverlay = () => null, getWorkWindows = () => [],
  petEnabled = () => false, petAvailable = () => false,
  overlayToastAvailable = () => true,
  scopeMatches = () => false, isTrusted = trustedDesktopFrame, observe = () => {} } = {}) {
  const recent = new Map();
  const report = stage => { try { observe(stage); } catch (_) {} };

  function alive(window) {
    try {
      return Boolean(window && !window.isDestroyed() && window.webContents &&
        !window.webContents.isDestroyed());
    } catch (_) { return false; }
  }
  function windows() {
    try {
      const values = getWorkWindows();
      return Array.isArray(values) ? values : [];
    } catch (_) { return []; }
  }
  function overlay() {
    try { return getOverlay(); } catch (_) { return null; }
  }
  function trusted(event) {
    try {
      return Boolean(event?.sender?.mainFrame && event.senderFrame === event.sender.mainFrame &&
        isTrusted(event));
    } catch (_) { return false; }
  }
  function targetReady(window) {
    return alive(window) && trusted({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  }
  function toastReady(window) {
    try {
      // An empty overlay can be unmapped until the toast adds a visual region.
      // Its controller owns explicit hiding, emergency state and readiness.
      if (window === overlay()) return overlayToastAvailable() === true;
      return window.isVisible?.() !== false && window.isMinimized?.() !== true;
    } catch (_) { return false; }
  }
  function sourceOf(event) {
    if (!trusted(event)) return null;
    return [overlay(), ...windows()].find(window => alive(window) && window.webContents === event.sender) || null;
  }
  function matches(scope) {
    try { return scopeMatches(scope) === true; } catch (_) { return false; }
  }
  function normalize(input) {
    if (!input || !['business', 'feedback'].includes(input.kind) || typeof input.text !== 'string' ||
      !input.text.trim() || (input.scope != null && typeof input.scope !== 'string')) return null;
    const scope = input.scope || '';
    if (scope.length > 4096 || (input.kind === 'business' && !scope)) return null;
    if (input.eventId != null && (typeof input.eventId !== 'string' || input.eventId.length > 1024)) return null;
    const duration = Number.isFinite(input.duration) ? input.duration : input.kind === 'business' ? 5000 : 2800;
    return { kind: input.kind, scope, text: input.text.slice(0, MAX_TEXT),
      duration: Math.max(1800, Math.min(10000, duration)),
      ...(input.eventId ? { eventId: input.eventId } : {}) };
  }
  function room() {
    if (recent.size < MAX_EVENTS) return true;
    for (const [key, entry] of recent) {
      // Pending calls retain their reservation so concurrent renderers cannot
      // start another presentation while the first acknowledgement is pending.
      if (!entry.pending) recent.delete(key);
      if (recent.size < MAX_EVENTS) return true;
    }
    return false;
  }

  async function route(event, packet, source) {
    const current = () => sourceOf(event) === source && (!packet.scope || matches(packet.scope));
    const outcomes = { unavailable: 'unavailable', shown: 'shown', uncertain: 'uncertain', stale: 'stale' };
    async function send(window, channel) {
      if (!current()) return outcomes.stale;
      if (!targetReady(window) || (channel === 'toast' && !toastReady(window))) return outcomes.unavailable;
      let result;
      try {
        result = await window.webContents.executeJavaScript(
          'window.SoduWorkNotifications?.receive(' + JSON.stringify(packet) + ',' + JSON.stringify(channel) + ') === true');
      } catch (_) {
        // The renderer may have displayed the message before its process or
        // acknowledgement failed. A second surface could duplicate it.
        report('renderer-execution-uncertain');
        return outcomes.uncertain;
      }
      if (!current()) return outcomes.stale;
      report(result === true ? 'shown-' + channel : result === false ? 'renderer-declined-' + channel : 'renderer-result-uncertain');
      return result === true ? outcomes.shown : result === false ? outcomes.unavailable : outcomes.uncertain;
    }
    function permittedPet() {
      try { return petEnabled() === true && petAvailable() === true; } catch (_) { return false; }
    }
    if (packet.kind === 'business' && permittedPet()) {
      const result = await send(overlay(), 'pet');
      if (result !== outcomes.unavailable) return result;
    }
    // An unscoped login/error response belongs only to its originating window.
    const candidates = !packet.scope ? [source] : packet.kind === 'feedback'
      ? [source === overlay() ? null : source, ...windows(), overlay()]
      : [...windows(), source, overlay()];
    for (const window of new Set(candidates.filter(Boolean))) {
      const result = await send(window, 'toast');
      if (result !== outcomes.unavailable) return result;
    }
    return outcomes.unavailable;
  }

  function present(event, input) {
    const packet = normalize(input), source = sourceOf(event);
    if (!packet || !source || (packet.scope && !matches(packet.scope))) {
      report(!packet ? 'invalid-packet' : !source ? 'untrusted-source' : 'account-scope-rejected');
      return Promise.resolve(false);
    }
    const key = packet.kind === 'business' && packet.eventId ? JSON.stringify([packet.scope, packet.eventId]) : '';
    if (key && recent.has(key)) { report('duplicate-event'); return recent.get(key).promise; }
    if (key && !room()) return Promise.resolve(false);
    const entry = { pending: true, promise: null };
    // Reserve before executing anything: a second window can arrive while the
    // first target is still evaluating its synchronous receive handler.
    entry.promise = Promise.resolve().then(() => route(event, packet, source)).then(outcome => {
      if (outcome !== 'shown') report('presentation-' + outcome);
      entry.pending = false;
      // Preserve uncertain attempts too; retrying that event cannot establish
      // whether the first surface already displayed it. Known refusals can retry.
      if (key && outcome !== 'shown' && outcome !== 'uncertain') recent.delete(key);
      return outcome === 'shown';
    }, () => {
      entry.pending = false;
      return false;
    });
    if (key) recent.set(key, entry);
    return entry.promise;
  }
  return { present };
}

module.exports = { create };
