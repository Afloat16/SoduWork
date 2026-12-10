'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { epoch } = require('./message-time');
const { resolveToolPath } = require('../access-control/policy');
const { portablePath } = require('./portable-workspace');
const { publishedDirectory } = require('./delivery-workspace.cjs');

// v1.13.19 did not persist Pi's workspace journal. A completed native write
// supplies the exact expected bytes, even for an explicitly selected project.
// Only completed calls in the current workspace can supply file identities.
function evidence(entries, row, revision, turns) {
  let cwd = entries[0].cwd, moved = false, lastMessage, turn;
  const calls = new Map(), tools = new Map(), written = new Map(), completedWrites = [];
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === 'soduwork.workspace.moved' &&
        entry.data?.version === 1 && entry.data.cwd) {
      cwd = entry.data.cwd;
      moved = true;
      calls.clear();
      tools.clear();
      written.clear();
      completedWrites.length = 0;
      turn = undefined;
    }
    if (entry.type === 'custom' && entry.customType === 'soduwork.turn.outcome' && turn &&
        ['stopped', 'interrupted'].includes(entry.data?.kind) &&
        (!entry.data.submissionId || entry.data.submissionId === turn.owner?.turnId)) turn.interrupted = true;
    if (entry.type !== 'message' || !entry.message) continue;
    const message = entry.message;
    lastMessage = entry;
    if (message.role === 'user') {
      calls.clear();
      tools.clear();
      turn = { owner: turns.get(entry), startedAt: epoch(entry.timestamp), toolSequence: 0, pending: new Set() };
    }
    if (turn) turn.lastMessage = entry;
    if (message.role === 'assistant' && !['error', 'aborted', 'length'].includes(message.stopReason)) {
      for (const call of Array.isArray(message.content) ? message.content : []) {
        if (call?.type !== 'toolCall' || !call.id) continue;
        if (turn) { turn.toolSequence++; turn.pending.add(call.id); }
        tools.set(call.id, { turn, sequence: turn?.toolSequence, name: call.name });
        if (call.name !== 'write') continue;
        const { path: target, content } = call.arguments || {};
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || typeof target !== 'string' || !target ||
            target.split(/[\\/]/).includes('..') || typeof content !== 'string') continue;
        try {
          const relative = portablePath(path.relative(cwd, resolveToolPath('write', target, cwd)).split(path.sep).join('/'));
          const [parent, key] = relative.split('/');
          if (!publishedDirectory(cwd, path.join(cwd, parent), key))
            calls.set(call.id, { relative, content, turn, sequence: turn?.toolSequence });
        } catch (_) { /* The native target must resolve to a portable path in this workspace. */ }
      }
    }
    if (message.role !== 'toolResult') continue;
    const tool = tools.get(message.toolCallId);
    tools.delete(message.toolCallId);
    if (tool?.turn && tool.name === message.toolName) {
      tool.turn.pending.delete(message.toolCallId);
      if (message.isError === false) tool.turn.lastSuccessfulTool = tool.sequence;
    }
    const call = calls.get(message.toolCallId);
    calls.delete(message.toolCallId);
    if (!call || message.toolName !== 'write' || message.isError !== false ||
        message.details?.soduWorkAccessChange?.state === 'cancelled') continue;
    const { relative, content } = call;
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    written.set(relative, { call, change: { ...(call.turn?.owner ? { piTurn: call.turn.owner } : {}), action: 'modified', path: relative,
      after: { path: relative, exists: true, size: Buffer.byteLength(content), hash } } });
    completedWrites.push({ call, writeAt: epoch(entry.timestamp), relative, sha256: hash });
  }
  if (!cwd || cwd !== row.cwd || !path.isAbsolute(cwd)) return {};
  // A successful write is only a tool boundary. Its bytes can still be followed
  // by edits or shell appends in the same turn, so never freeze it while running.
  const finished = value => value && !value.interrupted && !value.pending.size && value.lastMessage?.message.role === 'assistant' &&
    value.lastMessage.message.stopReason === 'stop' &&
    !(Array.isArray(value.lastMessage.message.content) && value.lastMessage.message.content.some(block => block?.type === 'toolCall'));
  const files = [...written.values()].map(({ call, change }) => {
    if (finished(call.turn)) return change;
    const { piTurn, ...pending } = change;
    return { ...pending, piPendingTurn: true };
  });
  const piCompletedWrites = completedWrites.flatMap(({ call, writeAt, relative, sha256 }) => {
    const owner = call.turn, completedAt = epoch(owner?.lastMessage?.timestamp);
    return finished(owner) && owner.owner && owner.lastSuccessfulTool > call.sequence && owner.startedAt &&
      writeAt >= owner.startedAt && completedAt >= writeAt
      ? [{ ...owner.owner, startedAt: owner.startedAt, completedAt, writeAt, relative, sha256 }] : [];
  });
  const localJournal = files.length ? { cwd, turnId: 'pi-archive:' + revision, files,
    ...(piCompletedWrites.length ? { piCompletedWrites } : {}) } : undefined;
  // A scratch ref in the old local replica is independent of the archive's
  // cwd. Both must agree before inventorying shell-generated or binary files.
  // Explicit projects and moved/resumed scratch refs get only verified writes.
  const ended = epoch(lastMessage?.timestamp), started = epoch(entries[0].timestamp);
  const localWorkspace = !moved && row.ref === path.basename(cwd) && started && ended >= started &&
    finished(turn)
    ? { id: row.id, cwd, taskId: row.ref, started, ended } : undefined;
  return { localJournal, localWorkspace };
}

module.exports = { evidence };
