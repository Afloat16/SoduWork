'use strict';
const catalog = require('../agent-runtime/runtime-catalog');

// Local requirement creation already applies system preferences; only backend dispatch without explicit permissions uses the standard fallback.
// Restored sessions retain recorded policy; runtimes without unified permissions keep native authorization.
function withTaskAccessDefault(options) {
  const opts = options || {};
  if (!opts.taskRef || !opts.taskSession || opts.chatId || opts.accessMode) return opts;
  if (opts.mode === 'readonly') return { ...opts, accessMode: 'readonly' };
  const access = catalog.runtime(opts.adapterId || 'pi')?.accessControl;
  return access?.supported && access.modes.includes('standard')
    ? { ...opts, accessMode: 'standard' } : opts;
}

// Changes between already authorized writable modes do not invalidate a
// delivery. A pending readonly policy or a different runtime still does.
function supportsBotSession(handle, adapterId) {
  const access = catalog.runtime(adapterId)?.accessControl;
  if (!access?.supported || !access.modes.includes('standard') || handle?.adapterId !== adapterId) return false;
  const snapshot = handle.snapshot?.();
  const live = snapshot?.accessControl;
  const writable = mode => (mode === 'standard' || mode === 'full') &&
    access.modes.includes(mode) && live.modes.includes(mode);
  return live?.supported === true && Array.isArray(live.modes) &&
    (!snapshot.adapterId || snapshot.adapterId === adapterId) && writable(snapshot.accessPolicy?.mode) &&
    (!snapshot.nextAccessPolicy || writable(snapshot.nextAccessPolicy.mode));
}

module.exports = { withTaskAccessDefault, supportsBotSession };
