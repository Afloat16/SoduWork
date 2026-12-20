'use strict';

// Optional local measurements. The writer accepts durations and closed enums only.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');

function create({ directory, clock = Date.now, monotonic = () => performance.now(), limit = 5 * 1024 * 1024 } = {}) {
  const enabled = typeof directory === 'string' && path.isAbsolute(directory);
  const file = enabled ? path.join(directory, 'conversation-timing-' + process.pid + '.jsonl') : '';
  const salt = enabled && crypto.randomBytes(32);
  let writes = Promise.resolve(), size, pending = 0;
  function record(metric, adapter, attempt, ms) {
    if (!enabled || typeof attempt !== 'string' || !attempt || pending >= 100 ||
        !Number.isFinite(ms) || ms < 0 || ms > 86400000 || size >= limit) return;
    const row = { at: new Date(clock()).toISOString(), metric, runtime: adapter === 'pi' ? 'pi' : 'runner',
      attempt: crypto.createHmac('sha256', salt).update(attempt).digest('hex').slice(0, 20), ms: Math.round(ms) };
    const line = JSON.stringify(row) + '\n';
    pending++;
    writes = writes.then(async () => {
      if (size === undefined) {
        await fs.mkdir(directory, {recursive: true, mode: 0o700});
        size = (await fs.stat(file).catch(error => error.code === 'ENOENT' ? {size: 0} : Promise.reject(error))).size;
      }
      if (size + line.length > limit) { size = limit; return; }
      await fs.appendFile(file, line, {mode: 0o600});
      size += line.length;
    }).catch(() => {}).finally(() => { pending--; });
  }
  function durable(adapter, attempt, requestedAt) {
    if (enabled && Number.isSafeInteger(requestedAt)) record('click_to_durable', adapter, attempt, clock() - requestedAt);
  }
  function observeDispatch(handle, attempt, requestedAt) {
    if (!enabled || !attempt || typeof handle?.on !== 'function') return undefined;
    const submitted = monotonic();
    let off;
    return phase => {
      if (phase === 'end') { off?.(); off = undefined; return; }
      let finished = false;
      try {
        const started = monotonic();
        if (Number.isSafeInteger(requestedAt))
          record('click_to_dispatch', handle.adapterId, attempt, clock() - requestedAt);
        record('submission_to_dispatch', handle.adapterId, attempt, started - submitted);
        const snap = handle.snapshot();
        const baseline = Number(snap.history?.messageStart || 0) + (snap.messages?.length || 0);
        off = handle.on((_event, value) => {
          const messages = value?.messages;
          if (finished || !Array.isArray(messages)) return;
          const start = Math.max(0, baseline - Number(value.history?.messageStart || 0));
          for (let index = start; index < messages.length; index++) {
            const message = messages[index];
            if (message?.role !== 'assistant' || !(message.text ||
                message.blocks?.some(block => ['text', 'thinking'].includes(block.kind) && block.text))) continue;
            finished = true; off?.(); off = undefined;
            record('dispatch_to_first_output', handle.adapterId, attempt, monotonic() - started);
            break;
          }
        });
        if (finished) { off?.(); off = undefined; }
      } catch (_) { /* Diagnostics cannot change a turn outcome. */ }
    };
  }
  return { enabled, durable, observeDispatch, flush: () => writes, file };
}
module.exports = { create, ...create({directory: process.env.SODUWORK_CONVERSATION_TIMINGS_DIR}) };
