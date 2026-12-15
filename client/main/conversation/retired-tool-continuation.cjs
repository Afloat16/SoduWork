'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const segments = require('./runtime-segments');
const { unresolvedTools } = require('./tool-terminal-receipts.cjs');
const { confirmedAbsent, historyPage, admissionStatus, readQuery } = require('../agent-runtime/runner-dispatch-absence.cjs');

// Only the local desktop can distinguish a lost historical tool receipt from
// an execution that still owns the workspace. Historical results stay unknown.
function sourcesFor(record, data) {
  const unresolved = unresolvedTools(data.snapshot);
  if (!unresolved.length || JSON.stringify(unresolved) !== JSON.stringify(data.coverage.unresolvedTools)) return null;
  const parts = [...record.segments, record.active];
  const belongs = (tool, part) => typeof tool.id === 'string' && part.adapterId !== 'pi' &&
    tool.id.startsWith(part.sessionId + ':' + part.sessionId + ':');
  if (!unresolved.every(tool => parts.some(part => belongs(tool, part)))) return null;
  const active = unresolved.filter(tool => belongs(tool, record.active));
  if (active.length) {
    const last = data.snapshot.messages.at(-1);
    if (!['codex', 'codex-harness'].includes(record.active.adapterId) || data.unconfirmedUserTail || data.pendingUserTail ||
        last?.role !== 'assistant' || last.done !== true || !last.blocks?.some(block => block.kind === 'text' && block.text?.trim())) return null;
    const ids = new Set(active.map(tool => tool.callId));
    const matched = data.snapshot.tools.filter(tool => belongs(tool, record.active) && ids.has(tool.callId));
    if (ids.size !== active.length || ids.size > 128 || matched.length !== active.length ||
        matched.some(tool => !Number.isSafeInteger(tool.after) || tool.after >= data.snapshot.messages.length - 1)) return null;
  }
  const prior = new Map((record.historyRecovery?.retiredRunnerSources || []).map(source => [source.id, source]));
  const sources = new Map([...prior, ...data.coverage.sources.map(source => [source.id, source])]);
  const result = [];
  for (const part of parts) {
    if (part.adapterId === 'pi') continue;
    const source = sources.get(part.sessionId);
    if (!source || source.adapterId !== part.adapterId || !/^\d+$/.test(source.revision)) return null;
    const background = prior.get(part.sessionId)?.backgroundCommands ||
      (part === record.active && active.length ? { callIds: active.map(tool => tool.callId) } : null);
    result.push({ id: part.sessionId, adapterId: part.adapterId, revision: source.revision,
      ...(source.dormant ? { dormant: true } : {}), ...(background ? { backgroundCommands: background } : {}) });
  }
  return result;
}

async function idle(app, runtime, executionsIdle, record, sources, guard, expectedRecord = record) {
  if (!Array.isArray(sources) || !sources.length || !path.isAbsolute(record.cwd || '')) return false;
  const ids = [record.id, ...record.segments.map(part => part.sessionId), record.active.sessionId];
  if (!executionsIdle(ids)) return false;
  const cwd = await fs.realpath(record.cwd).catch(() => '');
  if (!cwd || !(await fs.stat(cwd).catch(() => null))?.isDirectory()) return false;
  runtime ||= require('../runner-runtime');
  let boot;
  const verified = [];
  for (const source of sources) {
    guard();
    let history, admission;
    try {
      if (source.dormant) {
        if (source.backgroundCommands || !await confirmedAbsent(runtime, source.id, undefined, { reportBusy: true })) return false;
        verified.push(source);
        continue;
      }
      history = await historyPage(runtime, { ref: source.id, since: Number(source.revision), limit: 1 }, 5000);
      if (source.backgroundCommands) {
        const { callIds, binding } = source.backgroundCommands;
        const request = { ref: source.id, adapterId: source.adapterId, revision: Number(source.revision), callIds };
        const receipt = await readQuery(runtime, 'runtime.history.codexBackgroundCommands', request, 15000);
        guard();
        const proof = receipt?.data;
        if (history?.data?.status !== 'done' || !receipt?.ok || proof?.ref !== source.id || proof.revision !== request.revision ||
            !Array.isArray(proof.callIds) || proof.callIds.length !== callIds.length || !/^[a-f0-9]{64}$/.test(proof.binding) ||
            binding && binding !== proof.binding) return false;
        const confirmed = new Set(proof.callIds);
        if (confirmed.size !== callIds.length || !callIds.every(id => confirmed.has(id))) return false;
        verified.push({ ...source, backgroundCommands: { callIds, binding: proof.binding } });
      } else verified.push(source);
      admission = await admissionStatus(runtime, { ref: source.id }, 5000);
    } catch (error) {
      guard();
      if (error.code === 'RUNNER_HISTORY_BUSY') throw error;
      return false;
    }
    guard();
    const run = history?.data, queue = admission?.data;
    const workspace = path.isAbsolute(run?.workDir || '') && await fs.realpath(run.workDir).catch(() => '');
    if (!history?.ok || run?.ok !== true || run.ref !== source.id || run.cli !== source.adapterId ||
        run.seq !== Number(source.revision) || !Array.isArray(run.items) || run.items.length ||
        run.deviceTransfer?.schemaVersion !== 1 || run.deviceTransfer.quiescent !== true ||
        !['done', 'failed', 'stopped', 'interrupted'].includes(run.status) || !(run.ended > 0) ||
        !workspace || path.relative(cwd, workspace) ||
        !admission?.ok || queue?.inflight !== false || queue.localWorkPending !== false ||
        queue.localAdmissionsPending !== false || queue.admissionDurable !== true || !queue.bootId ||
        boot && queue.bootId !== boot) return false;
    boot = queue.bootId;
  }
  guard();
  return segments.read(app, record.id) === expectedRecord && executionsIdle(ids) && verified;
}

function savedSources(recovery) {
  return [...(recovery?.retiredRunnerSources || []), ...(recovery?.retiredPiSources || [])];
}

function requiresFreshSegment(source) {
  return source.adapterId === 'pi' || Boolean(source.backgroundCommands);
}

module.exports = { sourcesFor, idle, savedSources, requiresFreshSegment };
