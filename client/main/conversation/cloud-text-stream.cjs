'use strict';

const taskMessages = require('./task-message-stream.cjs');
const protocolGuard = require('../agent-runtime/protocol-guard');
const assistantText = require('../agent-runtime/assistant-text.cjs');

function create(state, adapterId) {
  // The cloud journal already persists the raw events before applying them.
  const messages = taskMessages.create(state, () => {});
  const open = new Map(), completed = new Set(), lastSeq = new Map(), settledByCursor = new Set();
  const cleanCodex = ['codex', 'codex-harness'].includes(adapterId);

  function accumulate(item, taskId) {
    if (completed.has(item.streamId)) return;
    lastSeq.set(item.streamId, Number(item.seq));
    const previous = open.get(item.streamId)?.text || '';
    const incoming = String(item.full || item.text || '');
    let text = incoming;
    if (item.delta && !item.full) text = previous + incoming;
    else if (item.done && !incoming) text = previous;
    const entry = { item, taskId, text };
    if (item.done === true) {
      open.delete(item.streamId);
      completed.add(item.streamId);
    } else open.set(item.streamId, entry);
    return entry;
  }

  function publish({ item, taskId, text }) {
    const final = item.done === true;
    const cleaned = cleanCodex ? assistantText.cleanStream(text, final) : text;
    const visible = protocolGuard.inspect(cleaned, { final }).text;
    if (visible.trim() || final) messages.apply({ ...item, kind: 'text', full: undefined, delta: false, text: visible,
      sourceAgent: item.sourceAgent || { agentId: adapterId } }, taskId);
  }

  function applyBatch(rows) {
    let latest;
    for (const { item, taskId } of rows) latest = accumulate(item, taskId) || latest;
    if (latest) publish(latest);
  }

  const within = (item, prefix, through) => item.streamPrefix === prefix && Number(item.seq) <= through;
  function finish(prefix, through, at) {
    for (const { item, taskId } of open.values()) {
      if (!within(item, prefix, through)) continue;
      const done = accumulate({ ...item, full: '', text: '', delta: false, done: true, at }, taskId);
      settledByCursor.add(item.streamId);
      publish(done);
    }
  }

  function hasPending(prefix, through) {
    for (const { item } of open.values()) if (within(item, prefix, through)) return true;
    return false;
  }

  function needsReplay(item) {
    // A later page may extend a stream that was implicitly settled after a stop.
    return settledByCursor.has(item.streamId) || Number(item.seq) < lastSeq.get(item.streamId);
  }

  return { applyBatch, finish, hasPending, needsReplay };
}

module.exports = { create };
