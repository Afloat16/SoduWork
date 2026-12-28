'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { epoch } = require('./message-time');
const { resolveToolPath } = require('../access-control/policy');
const { portablePath } = require('./portable-workspace');
const { publishedDirectory } = require('./delivery-workspace.cjs');

function continuesSubmission(message, turn) {
  if (!turn?.owner || turn.interrupted || (message.submissionId && message.submissionId !== turn.owner.turnId)) return false;
  const text = Array.isArray(message.content) ? message.content.filter(block => block?.type === 'text')
    .map(block => block.text).join('\n') : message.content;
  return typeof text === 'string' && (text.trimStart().startsWith(require('../pi-session/output-continuation').MARKER) ||
    Boolean(message.submissionId && require('./goal-loop').isInternalPrompt(text)));
}

// v1.13.19 did not persist Pi's workspace journal. A completed native write
// supplies the exact expected bytes, even for an explicitly selected project.
// Only completed calls in the current workspace can supply file identities.
function evidence(entries, row, revision, turns, { htmlOnly = false, deferCurrentTurn = false } = {}) {
  let cwd = entries[0].cwd, moved = false, lastMessage, turn;
  const calls = new Map(), tools = new Map(), written = new Map(), completedWrites = [];
  const pages = new Set();
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === 'soduwork.workspace.moved' &&
        entry.data?.version === 1 && entry.data.cwd) {
      cwd = entry.data.cwd;
      moved = true;
      calls.clear();
      tools.clear();
      written.clear();
      pages.clear();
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
      // Pi records automatic continuations as user messages, but history-seed
      // gives only the visible request an owner. Keep its writes pending until
      // the whole response ends. Never inherit across a real user boundary.
      const owner = turns.get(entry);
      if (owner || !continuesSubmission(message, turn)) {
        // Other hidden steps (review, repair) also hold the visible request
        // open, but cannot claim its writes or establish their own ownership.
        turn = { owner, visibleOwner: owner || turn?.visibleOwner,
          startedAt: epoch(entry.timestamp), toolSequence: 0, pending: new Set() };
      }
    }
    if (turn) turn.lastMessage = entry;
    if (message.role === 'assistant' && !['error', 'aborted', 'length'].includes(message.stopReason)) {
      for (const call of Array.isArray(message.content) ? message.content : []) {
        if (call?.type !== 'toolCall' || !call.id) continue;
        if (turn) { turn.toolSequence++; turn.pending.add(call.id); }
        tools.set(call.id, { turn, sequence: turn?.toolSequence, name: call.name });
        if (call.name !== 'write' && call.name !== 'edit') continue;
        const { path: target, content } = call.arguments || {};
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || typeof target !== 'string' || !target ||
            target.split(/[\\/]/).includes('..')) continue;
        try {
          const resolved = resolveToolPath(call.name, target, cwd);
          const local = path.relative(cwd, resolved);
          // Never inspect a path outside the workspace. Only the native write
          // payload can supply bytes for a self-contained, named HTML reply.
          if (turn?.owner && path.isAbsolute(target) && /\.html?$/i.test(resolved) &&
              (local.startsWith('..' + path.sep) || path.isAbsolute(local))) {
            const name = portablePath(path.basename(resolved));
            tools.get(call.id).page = { name, resolved, content };
            continue;
          }
          if (htmlOnly || call.name !== 'write' || typeof content !== 'string') continue;
          const relative = portablePath(local.split(path.sep).join('/'));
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
      if (tool.page && message.isError === false && message.details?.soduWorkAccessChange?.state !== 'cancelled') {
        const owner = tool.turn, key = tool.page.name.normalize().toLowerCase();
        pages.add(owner);
        owner.pages ||= new Map();
        const prior = owner.pages.get(key);
        // Edits have no complete payload. Two distinct targets with the same
        // basename cannot be disambiguated by the reply either.
        owner.pages.set(key, prior && prior.resolved !== tool.page.resolved ? { ambiguous: true }
          : { ...tool.page, at: epoch(entry.timestamp), complete: tool.name === 'write' });
      }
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
  const finished = value => value && !(deferCurrentTurn && value.visibleOwner === turn?.visibleOwner) &&
    !value.interrupted && !value.pending.size && value.lastMessage?.message.role === 'assistant' &&
    value.lastMessage.message.stopReason === 'stop' &&
    !(Array.isArray(value.lastMessage.message.content) && value.lastMessage.message.content.some(block => block?.type === 'toolCall'));
  const localHtml = [];
  for (const owner of pages) {
    if (!finished(owner)) continue;
    const blocks = owner.lastMessage.message.content;
    const answer = typeof blocks === 'string' ? blocks : Array.isArray(blocks)
      ? blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
    for (const { complete, name, content, at } of owner.pages.values()) {
      if (!complete || typeof content !== 'string' || !content || Buffer.byteLength(content) > 4 * 1024 * 1024) continue;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp('(?<![\\p{L}\\p{N}_.-])' + escaped + '(?![\\p{L}\\p{N}_-]|\\.\\w)', 'u').test(answer))
        localHtml.push({ ...owner.owner, name, content, at });
    }
  }
  if (htmlOnly) return { localHtml };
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
  return { localJournal, localWorkspace, ...(localHtml.length ? { localHtml } : {}) };
}

async function recoverPage(profile, row, history, page, guard, created) {
  const archive = require('./device-artifact-archive.cjs');
  const { dependencies } = require('./artifact-versions.cjs');
  const { turnId, userMessageIndex, name, content, at } = page;
  const prior = history?.archive, key = name.normalize().toLowerCase();
  const matches = entry => (entry.source?.turnId === turnId || entry.source?.userMessageIndex === userMessageIndex) &&
    entry.metadata?.name?.normalize().toLowerCase() === key;
  if (prior?.versions?.some(matches) || history?.items?.some(matches)) return history;
  const bytes = Buffer.from(content);
  if (dependencies(name, bytes).length) return history;
  guard();
  const entry = {
    stamp: ['pi-html', crypto.createHash('sha256').update(bytes).digest('hex'), String(bytes.length), '0', '0'],
    source: { sessionId: row.id, adapterId: 'pi', turnId, userMessageIndex },
    metadata: { artifactId: require('./delivery-contract')._artifactId('website', name), kind: 'website',
      name, title: name, relative: name, size: bytes.length, at, preview: true, primary: true, role: 'output' },
  };
  const copy = await archive.preserve(profile, row.id, { version: 1, root: row.cwd, items: [entry], resources: [] },
    null, guard, { readWorkspace: false, originals: new Map([[entry, bytes]]) });
  if (!copy.archive?.versions?.length) return history;
  created.push(copy.archive.generation);
  return { ...(history || { version: 1, root: row.cwd, items: [], resources: [] }),
    archive: { ...(prior || { version: 1, generation: copy.archive.generation, files: [], omitted: 0 }),
      versions: [...(prior?.versions || []), ...copy.archive.versions] } };
}

// Do not force an eager replay of unrelated v3 conversations.
function needsHtmlUpgrade(data) {
  return data?.coverage?.sources?.some(source => source.adapterId === 'pi' && !(source.artifactEvidenceVersion >= 4)) &&
    data.snapshot?.tools?.some(tool => tool.name === 'write' && typeof tool.args?.path === 'string' &&
      path.isAbsolute(tool.args.path) && /\.html?$/i.test(tool.args.path));
}

// Only replay older histories whose completed receipt conflicts with an
// early Pi website. repairEarlyPiVersions still verifies both originals and
// the native write/continuation sequence before replacing a visible version.
function needsContinuationRepair(data, id) {
  const history = data?.localArtifactHistory, archive = history?.archive;
  if (!archive?.versions?.length || !data.coverage?.sources?.some(source =>
    source.id === id && source.adapterId === 'pi' && source.artifactEvidenceVersion < 5)) return false;
  const final = new Map((history.items || []).filter(item => !item.archiveOnly && item.metadata?.kind === 'website' &&
    item.source?.completedTurn && item.source.sessionId === id && item.source.adapterId === 'pi')
    .map(item => [item.metadata.relative, item.source]));
  if (!final.size) return false;
  const files = new Map((archive.files || []).map(file => [file.relative, file.sha256]));
  return archive.versions.some(version => {
    const owner = final.get(version.relative);
    return owner && !version.supersededBy && !version.source?.completedTurn && version.turnId === owner.turnId &&
      version.source?.userMessageIndex === owner.userMessageIndex && files.has(version.relative) &&
      version.sha256 !== files.get(version.relative);
  });
}

module.exports = { evidence, recoverPage, needsHtmlUpgrade, needsContinuationRepair };
