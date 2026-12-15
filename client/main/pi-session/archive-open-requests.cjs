'use strict';

const { isDeepStrictEqual } = require('node:util');
const preferences = require('../access-control/preferences');
const history = require('../conversation/history-access');

// A renderer retry needs a fresh IPC reply, but starting the same archive
// twice can race the worker's session registry. Only share unfinished work.
function create(app, open) {
  const byFrame = new WeakMap();
  return function openFromRenderer(event, options) {
    if (!options?.chatId || options.appRequestId || !preferences.isTrusted(event)) return open(event, options);
    let actor;
    try { actor = history.actor(app); }
    catch { return open(event, options); }
    if (!actor.owner || !actor.readScope) return open(event, options);
    const scope = JSON.stringify([actor.owner, actor.readScope, actor.identity?.clientId, actor.epoch]);
    const frame = event.senderFrame;
    const pending = byFrame.get(frame) || new Set();
    for (const entry of pending) {
      if (entry.scope === scope && isDeepStrictEqual(entry.options, options)) return entry.reply;
    }
    const entry = { scope, options };
    entry.reply = open(event, options).finally(() => {
      pending.delete(entry);
      if (!pending.size) byFrame.delete(frame);
    });
    pending.add(entry);
    byFrame.set(frame, pending);
    return entry.reply;
  };
}

module.exports = { create };
