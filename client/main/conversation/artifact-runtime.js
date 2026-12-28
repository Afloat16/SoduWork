'use strict';

/* A deliverable is not a path-shaped string.  It is a typed, versioned object
   whose actions are resolved again in the trusted main process.  This module
   is the single authority for opening files and running static web results. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { isDeepStrictEqual } = require('node:util');
const crypto = require('crypto');
const outputs = require('../pi-session/outputs');
const deliveryContract = require('./delivery-contract');
const shareArchive = require('./zip-archive');
const pluginDrafts = require('../pi-session/plugin-draft-candidates');
const draftPages = require('./draft-page-preview.cjs');
const versions = require('./runtime-artifacts.cjs');
const { epoch } = require('./message-time');
const screenshotEvidence = require('./screenshot-evidence');
const artifactTitle = require('./artifact-title');
const selection = require('./delivery-selection');
const publicRoles = new Set(['primary', 'output', 'supporting', ...selection.processRoles]);

const { root: deliveryRoot } = require('./delivery-workspace.cjs');
// The bridge registers only its actual facade. Cloud/projected objects may
// inherit native properties but never inherit this desktop file authority.
const facadeSources = new WeakMap();
const archiveSource = handle => facadeSources.get(handle) || handle;
const turnArchives = new WeakMap();
const replyFiles = new WeakMap();
const continuationArchives = new WeakMap();
const previewRecovery = new WeakMap();
const archiveReaders = new WeakMap();
const duplicateVersions = new WeakMap();
const imageScans = new WeakMap();
const imageBatches = new WeakMap();
const RECORDS = new Map();
const PENDING = new Map();
const IDLE_MS = 20 * 60 * 1000;
const READ_CAP = 2 * 1024 * 1024;
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
});

function keyOf(ref, artifactId) {
  return String(ref || '') + ':' + String(artifactId || '');
}

function safeText(value, limit) {
  return String(value == null ? '' : value).trim().slice(0, limit);
}

function within(root, target, allowRoot) {
  const rel = path.relative(root, target);
  return (allowRoot && !rel) || Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function recoveredFiles(session) {
  return require('./saved-report-artifacts').recover(deliveryRoot(session.cwd, session.deliveryWorkspace),
    typeof session.snapshot === 'function' ? session.snapshot()?.tools : []);
}

function draftDiscovery(session, scanned, continued) {
  // A later self-check can have an empty journal. Only this handle's own
  // completed checks can recover a draft outside the normal time window.
  const checkedRevisions = new Map(versions.pluginChecks(session)
    .filter(row => row.state === 'ready' || versions.isPluginRejection(row))
    .map(row => [row.relative, row.revision]));
  return { ...scanned, checkedRevisions, ...(continued && { excludedDrafts: continued.paths }) };
}

async function snapshotAsync(session, verified, shareImages = false) {
  if (!session) return null;
  if (session.historyArtifacts) return session.historyArtifacts.snapshotAsync(verified);
  // A gallery can request many images in one turn. Share only the live
  // inventory in flight, never file reads, archive grants or settled results.
  const pending = shareImages && imageScans.get(session);
  if (pending && pending.current()) return pending.request;
  const cwd = deliveryRoot(session.cwd, session.deliveryWorkspace), sessionId = session.sessionId, owner = session.deliveryOwner, history = session.artifactHistory;
  const asynchronous = session.outputSnapshotAsync, synchronous = session.outputSnapshot, list = session.outputs;
  const source = archiveSource(session), changes = session.deliveryWorkspace ? session.deliveryFileChanges : session.fileChanges;
  const current = () => deliveryRoot(session.cwd, session.deliveryWorkspace) === cwd && session.sessionId === sessionId &&
    session.deliveryOwner === owner && session.artifactHistory === history && session.outputSnapshotAsync === asynchronous &&
    session.outputSnapshot === synchronous && session.outputs === list && (!shareImages || !session.historyArtifacts &&
      archiveSource(session) === source && (session.deliveryWorkspace ? session.deliveryFileChanges : session.fileChanges) === changes);
  const request = scanLive(session, { cwd, history, asynchronous, synchronous, list, current });
  if (!shareImages) return request;
  imageScans.set(session, { current, request });
  try { return await request; }
  finally { if (imageScans.get(session)?.request === request) imageScans.delete(session); }
}

function retainedDrafts(cwd, history, continued) {
  if (!Array.isArray(history?.items)) return [];
  // Probe only potential package receipts before validation. Keep competing
  // IDs in order. The final snapshot still revalidates every retained file.
  const draft = file => file?.pluginDraft || pluginDrafts.SKILL_ARCHIVE.test(file?.relative);
  const ids = new Set(history.items.filter(row => draft(row.metadata)).map(row => row.metadata.artifactId));
  if (!ids.size) return [];
  const items = history.items.filter(row => ids.has(row.metadata?.artifactId));
  return versions.restore(cwd, { ...history, items }).filter(file => !continued?.paths.includes(file.path) && draft(file));
}

async function scanLive(session, { cwd, history, asynchronous, synchronous, list, current }) {
  const recovered = recoveredFiles(session);
  let scanned = typeof asynchronous === 'function'
    ? await asynchronous.call(session)
    : typeof synchronous === 'function' ? await synchronous.call(session)
      : { files: typeof list === 'function' ? await list.call(session) : [] };
  const continued = versions.continuedPlugins(session);
  if (continued) await continued.refresh(scanned?.fileChanges);
  const discovery = draftDiscovery(session, scanned, continued);
  const candidates = cwd ? await pluginDrafts.collectAsync(cwd, discovery) : [];
  const retained = retainedDrafts(cwd, history, continued);
  if (retained.length) {
    // Recheck only exact retained package paths, including their current
    // resource revisions. A saved validation receipt is never authority.
    const checked = await pluginDrafts.collectAsync(cwd, { files: retained });
    for (const file of checked) {
      const previous = retained.find(item => item.path === file.path);
      if (!previous) continue;
      const index = candidates.findIndex(item => item.path === file.path);
      const item = { ...previous, ...file, primary: false, changedInTurn: false };
      if (index >= 0) candidates[index] = item; else candidates.push(item);
    }
  }
  // A retained draft and a new segment's revision share one identity. Merge
  // their full candidate set before validation and stale-card resolution.
  const recorded = continued ? (await continued.view.snapshotAsync()).items.filter(file => file.pluginDraft) : [];
  const merged = pluginDrafts.mergePluginCandidates([...candidates, ...recorded].map(file => ({ ...file, pluginSuperseded: false })));
  const validation = await require('../pi-session/plugin-generation-gate.cjs').inspect({ handle: session, snapshot: scanned,
    files: merged.filter(file => !continued?.paths.includes(file.path)) });
  scanned = { ...scanned, pluginValidation: validation };
  if (!current())
    throw Object.assign(Error('会话成果来源已变化，请刷新后重试'), { code: 'ARTIFACT_SOURCE_CHANGED' });
  return sessionSnapshot(session, scanned, recovered, merged);
}

function verifiedImages(scanned, receipt, evidence) {
  const verified = new Set();
  if (!receipt || receipt.manifest.presentation === 'summary') return verified;
  const declared = new Set();
  for (const spec of receipt.manifest.deliverables) {
    const name = spec?.path || spec?.entry;
    if (typeof name === 'string' && spec.primary !== false && spec.role !== 'supporting' && !selection.processRoles.has(spec.role))
      declared.add(name.replace(/\\/g, '/'));
  }
  const changed = new Map(scanned.fileChanges.files.filter(row =>
    ['created', 'modified', 'renamed'].includes(row.action) && row.after?.exists && row.after.path === row.path &&
    /^[a-f0-9]{64}$/.test(row.after.hash || '')).map(row => [row.path, row.after]));
  const metadata = require('./metadata-snapshot.cjs');
  let budget = require('./file-change-journal').DEFAULTS.maxHashBytes;
  for (const file of scanned.files || []) {
    const after = changed.get(file.relative);
    if (!declared.has(file.relative) || !after || after.size !== file.size || after.size > budget ||
        deliveryContract._kindOf(file.path) !== 'image' || !deliveryContract._isProcess(file) ||
        deliveryContract._isProcessDirectory(file) || evidence(file)) continue;
    budget -= after.size;
    try {
      const current = metadata.read(receipt.root, path.join(receipt.root, file.relative), { maxBytes: after.size });
      if (current.stat.nlink === 1n && current.revision === after.hash) verified.add(file.relative);
    } catch (_) { /* Missing or changed bytes cannot authorize a delivery. */ }
  }
  return verified;
}
const provisional = file => /^(?:legacy|pi)-archive:/.test(file.turnId);

// Older clients sometimes sealed a scratch copy between native calls of
// one user request. Only coalesce the list. Keep both readers (and their
// independent website dependencies) available to issued version IDs.
function intermediateBackups(session, files) {
  const hidden = new Set();
  if (files.length < 2 || session.taskRef || session.taskId || session.taskIds?.length || session.requirementPreview ||
      !files.some(provisional)) return hidden;
  const snapshot = session.snapshot?.();
  if (!snapshot?.messages?.length || snapshot.history?.truncated || snapshot.history?.messageStart ||
      snapshot.history?.totalMessages > snapshot.messages.length || snapshot.historyRecovery?.incomplete ||
      snapshot.cloudHandoff?.taskId || snapshot.taskId || snapshot.acceptanceReview || snapshot.requirementContext) return hidden;
  const turns = new Map();
  let turn;
  for (const [index, message] of snapshot.messages.entries()) {
    if (message?.role === 'user') {
      const start = epoch(message.sentAt), position = snapshot.history?.messageIndices?.[index] ?? index;
      // sentAt is recorded at enqueue time. With overlapping requests a
      // scratch file could still belong to the preceding user.
      if (!start || turns.has(position) || turn && (!turn.end || turn.end >= start)) return hidden;
      turn = { start, end: 0 };
      turns.set(position, turn);
    }
    if (turn && message?.role === 'assistant') turn.end = epoch(message.completedAt);
  }
  const ordinary = files.filter(file => {
    const source = file.historicalSource;
    return source?.sessionId && source.adapterId && file.originalArtifactId && file.relative && file.versionHash &&
      !source.requirementTurn && !source.failedTurn &&
      !source.workingNote && file.primary && !file.processEvidence && !file.matePlugin && !file.pluginRelativePath &&
      !file.previewOf && !file.handoffFiles?.length && file.role !== 'supporting' &&
      ['document', 'website', 'pdf', 'presentation', 'spreadsheet'].includes(file.kind);
  });
  const key = file => JSON.stringify([file.historicalSource.sessionId, file.historicalSource.adapterId,
    file.originalArtifactId, file.kind, file.relative]);
  const latest = new Map();
  for (const file of ordinary) {
    // When another file changes the archive can recopy this unchanged
    // version. currentStamps is supplied only for a verified matching hash.
    if (!versions.same(file.historicalVersion, file.currentStamps?.[1]) &&
        Math.round(Number(file.currentStamps?.[0]?.[3]) / 1e6) !== file.at) continue;
    if (file.historicalSource.completedTurn && turns.has(file.userMessageIndex) ||
        provisional(file) && turns.size === 1) latest.set(key(file), file);
  }
  for (const file of ordinary) {
    if (!provisional(file) || Number.isSafeInteger(file.userMessageIndex)) continue;
    const final = latest.get(key(file));
    if (!final || final === file || provisional(final) && file.versionHash !== final.versionHash) continue;
    const owner = provisional(final) ? turns.values().next().value : turns.get(final.userMessageIndex);
    const copiedAt = Number(file.historicalVersion?.[3]) / 1e6;
    if (owner.start > 0 && owner.start <= file.at && file.at <= Math.round(copiedAt) &&
        copiedAt < final.at && final.at <= owner.end) hidden.add(file);
  }
  return hidden;
}

// Only the interactive output index and its read actions consult archived bytes.
async function viewSnapshotAsync(session, { historyFirst = false } = {}) {
  // The current and per-turn inventories may describe the same archived
  // files. A fresh list shares their checks only until its own reply.
  const verified = session?.historyArtifacts ? new Map() : undefined;
  const inventory = historyFirst && session?.historyArtifacts
    ? session.historyArtifacts.snapshotAsync(verified, true) : snapshotAsync(session, verified);
  const current = await appendArchivedItems(session, await inventory);
  if (!turnArchives.has(archiveSource(session)) || !current) return current;
  const archived = await turnArtifacts(session, { purpose: 'list', verified });
  const intermediate = intermediateBackups(session, archived);
  const revision = file => JSON.stringify([file.relative, file.at, file.versionHash]);
  // A later native replay can identify the turn that produced a previously
  // unassigned backup. Keep issued IDs readable, but show that revision once.
  const located = new Set(archived.filter(file => !provisional(file)).map(revision));
  // Old Pi archives may contain both a submission and its native replay.
  // A replay may have a different mtime for the same bytes. Its exact
  // session and visible turn identify the submission. Both IDs still open.
  const piRevision = file => JSON.stringify([file.piTurnReceipt.sessionId, file.piTurnReceipt.index,
    file.relative, file.versionHash]);
  const submissions = new Set(archived.filter(file => file.piTurnReceipt && !file.piTurnReceipt.replay).map(piRevision));
  const visible = archived.filter(file => !intermediate.has(file) && !(provisional(file) && located.has(revision(file))) &&
    !(file.piTurnReceipt?.replay && submissions.has(piRevision(file))));
  // Live and replica indexes may point at the same verified version. Keep
  // both IDs usable, exposing only the matching version ID for display.
  const copies = new Map(visible.filter(file => file.currentStamps && !file.matePlugin)
    .map(file => [file.originalArtifactId, file]));
  await Promise.all(current.items.map(async item => {
    duplicateVersions.delete(item);
    const copy = copies.get(item.artifactId);
    if (!copy || copy.relative !== item.relative || item.pluginDraft || !item.path) return;
    const stamp = item.historicalVersion || await fs.promises.lstat(item.path, { bigint: true }).then(versions.stamp, () => null);
    if (copy.currentStamps.some(record => versions.same(record, stamp))) duplicateVersions.set(item, copy.versionId);
  }));
  if (!session.taskRef && !session.historyPreview && !session.readOnly)
    await require('./connector-draft.cjs').annotate(visible, archiveReaders);
  return { ...current, items: [...current.items, ...visible] };
}

async function turnArtifacts(session, { ids, purpose, verified }) {
  const getTurns = turnArchives.get(archiveSource(session));
  if (!getTurns) return [];
  const requested = ids && new Set(ids.map(id => id.slice('version:'.length)));
  const versions = [], checked = new Set();
  // Inline images need only their own bytes. Websites and export groups also
  // need the turn's dependency receipts when opening the selected version.
  const turns = await getTurns(purpose === 'image' ? requested : purpose, verified);
  for (const { reader, turnId, userMessageIndex } of turns) {
    if (!checked.has(reader.authorize)) { await reader.authorize(); checked.add(reader.authorize); }
    // A raster read needs just its own receipt. Website and package actions
    // still resolve loose resources against this turn's verified manifests.
    const imageOnly = purpose === 'image';
    const items = requested && reader.findVersions ? reader.findVersions(requested, { imageOnly }) : reader.snapshot(verified).items;
    if (!imageOnly) await draftPages.annotateFrozen(items, reader);
    for (const file of items) {
      // An obsolete direct link stays readable. A list or multi-file package
      // only contains the effective revisions, as when enumerating the turn.
      if (file.supersededBy && !imageOnly && requested?.size !== 1 || !/^[a-f0-9]{64}$/.test(file.versionId) ||
          !turnId || requested && !requested.has(file.versionId)) continue;
      const item = { ...file, artifactId: 'version:' + file.versionId, originalArtifactId: file.artifactId,
        turnId, userMessageIndex, changedInTurn: false, matePlugin: file.matePlugin || file.pluginDraft, pluginDraft: false, actions: ['open'] };
      archiveReaders.set(item, reader);
      versions.push(item);
    }
  }
  return versions;
}
// A historical package must be backed by one turn's verified file set.
async function resolveVersionGroup(session, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && /^version:[a-f0-9]{64}$/.test(id))) throw Error('请选择同一轮的成果版本');
  const indexed = new Map((await turnArtifacts(session, { ids }))
    .map(item => [item.artifactId, item]));
  const items = ids.map(id => indexed.get(id));
  const reader = archiveReaders.get(items[0]);
  if (!reader || !items.every(item => archiveReaders.get(item) === reader && reader.verify(item.path)))
    throw Error('该轮成果原件不可用');
  return { items, reader, root: reader.rootFor?.(items[0]) || reader.root };
}
async function appendArchivedItems(session, current) {
  const getArchive = continuationArchives.get(archiveSource(session));
  if (!current || !getArchive) return current;
  const reader = await getArchive();
  if (!reader) return current;
  await reader.authorize();
  // Fallback readers belong to this request, not the shared live inventory.
  current = { ...current, items: [...current.items] };
  const ids = new Set(current.items.map(item => item.artifactId));
  const relative = new Set(current.items.map(item => item.relative));
  for (const item of reader.snapshot().items) {
    if (ids.has(item.artifactId) || relative.has(item.relative)) continue;
    const historical = { ...item, primary: false, changedInTurn: false, matePlugin: item.pluginDraft, pluginDraft: false, actions: ['open'] };
    archiveReaders.set(historical, reader);
    current.items.push(historical);
  }
  return current;
}

function sessionSnapshot(session, scanned, recovered, candidates) {
  if (!session) return null;
  if (session.historyArtifacts) return session.historyArtifacts.snapshot();
  const cwd = deliveryRoot(session.cwd, session.deliveryWorkspace);
  const continued = versions.continuedPlugins(session);
  const recorded = new Map((continued?.view.snapshot().items || [])
    .filter(file => file.pluginDraft).map(file => [file.path, file]));
  const historical = versions.restore(cwd, session.artifactHistory);
  const historicalPaths = new Set(historical.map(file => path.resolve(file.path)));
  const currentAnswer = selection.turn(session.artifactState || {}).answer;
  const mentioned = selection.linkMatcher(currentAnswer, cwd);
  const reused = historical.filter(file => file.historicalPrimary && !file.processEvidence &&
    currentAnswer && mentioned(file)).map(file => ({ ...file, primary: true }));
  const currentFile = file => !file.path || !historicalPaths.has(path.resolve(file.path)) ||
    Boolean(currentAnswer && mentioned(file));
  const savedReports = require('./saved-report-artifacts');
  if (!recovered) recovered = recoveredFiles(session);
  if (!scanned) scanned = typeof session.outputSnapshot === 'function'
    ? session.outputSnapshot() : { files: typeof session.outputs === 'function' ? session.outputs() : [] };
  const state = session.snapshot?.() || {};
  const { request, answer } = selection.turn(state);
  const referenceFiles = deliveryContract.replyFiles(cwd, state, scanned);
  const references = deliveryContract.replyReferences(cwd, answer, referenceFiles);
  // Tool paths are relative to the execution workspace. A conversation's
  // private delivery folder can be nested under that workspace.
  const requirement = Boolean(session.taskId || session.taskIds?.length || state.taskId || state.taskIds?.length);
  const shotSources = requirement ? new Map() : undefined;
  const captures = screenshotEvidence.capturePaths(session.deliveryWorkspace?.projectRoot || session.cwd, state, references.previews, shotSources);
  const revision = scanned.turnManifestRevision;
  const receipt = revision && scanned.delivery?.source === 'manifest'
    ? deliveryContract.readTurnManifest(cwd, scanned.turnSince, scanned.fileChanges) : null;
  const verifiedManifest = receipt?.revision === revision ? receipt : null;
  const declared = verifiedManifest?.manifest || deliveryContract.readManifest(cwd);
  const pathKey = filename => process.platform === 'win32' ? path.resolve(filename).toLowerCase() : path.resolve(filename);
  const processFiles = new Set((Array.isArray(declared?.processFiles) ? declared.processFiles : [])
    .filter(value => typeof value === 'string').map(value => pathKey(path.resolve(cwd, value))));
  for (const spec of declared?.deliverables || []) {
    const name = spec?.path || spec?.entry;
    if (typeof name === 'string' && selection.processRoles.has(spec.role))
      processFiles.add(pathKey(path.resolve(cwd, name)));
  }
  // Older image-only manifests may be available before the user text is hydrated.
  const legacyImageDelivery = !request && scanned.delivery?.source === 'manifest' &&
    scanned.delivery.items?.every(file => deliveryContract._kindOf(file.path) === 'image');
  const allowCaptures = selection.requestsCaptures(request) || legacyImageDelivery;
  const historicalEvidence = new Set(historical.filter(file => file.processEvidence).map(file => pathKey(file.path)));
  const verified = verifiedImages(scanned, verifiedManifest, file => {
    const key = pathKey(file.path);
    return file.processEvidence || processFiles.has(key) || captures.has(key) || historicalEvidence.has(key) ||
      screenshotEvidence.isReserved(file.relative) || !currentFile(file);
  });
  function evidenceSource(file, allowCapture) {
    if (file.processEvidence || selection.processRoles.has(file.role) ||
        screenshotEvidence.isReserved(file.relative) || file.path && processFiles.has(pathKey(file.path)))
      return file.evidenceSource || 'manifest';
    if (file.path && !allowCapture) {
      if (captures.has(pathKey(file.path))) return 'capture';
      if (deliveryContract._kindOf(file.path) === 'image' && deliveryContract._isProcess(file) && !verified.has(file.relative)) return 'manifest';
    }
    return '';
  }
  function metadata(file, allowCapture = false) {
    const source = evidenceSource(file, allowCapture);
    return artifactTitle.decorate(cwd, source ? { ...file, processEvidence: true, evidenceSource: source, primary: false } : file);
  }
  // Preview-only links cannot replace a valid inferred delivery, even if the
  // assistant linked only the screenshot and left the website itself unlinked.
  for (const file of referenceFiles) {
    if (file.path && evidenceSource(file, allowCaptures)) {
      (references.excluded ||= new Set()).add(path.resolve(file.path));
      references.linked.delete(path.resolve(file.path));
      references.named.delete(path.resolve(file.path));
    }
  }
  scanned = deliveryContract.fromReply(cwd, state, scanned, references, referenceFiles);
  const got = { ...scanned, ...(verified.size ? { verifiedManifestRevision: revision, verifiedManifestFiles: [...verified] } : {}),
    files: savedReports.currentFiles(cwd, scanned?.files, recovered).filter(currentFile).map(file => metadata(file)) };
  for (const file of reused) if (!got.files.some(item => item.path === file.path)) got.files.push(file);
  const scannedDelivery = got.delivery || { source: 'legacy', items: got.files };
  const originalDelivery = { ...scannedDelivery, items: [...(scannedDelivery.items || []),
    ...reused.filter(file => !(scannedDelivery.items || []).some(item => item.path === file.path))] };
  const delivery = selection.select(cwd, { ...originalDelivery,
    items: originalDelivery.presentation === 'summary' ? [] : savedReports.currentFiles(cwd, originalDelivery.items, recovered)
      .map(file => metadata(file, allowCaptures))
      .filter(file => !file.processEvidence && currentFile(file)) }, state);
  if (got.delivery) got.delivery = delivery;
  // A primary delivery list is a shortlist, not the set of files a user may
  // revisit. Keep scanned documents/websites/media addressable across turns,
  // without promoting supporting files or changing delivery acceptance.
  const items = [...(delivery.items || [])].filter(file =>
    continued?.paths.includes(file.path) || pluginDrafts.withinSnapshot(file, got) || !pluginDrafts.describe(cwd, file));
  const indexed = new Set(items.filter(item => item.path && item.artifactId).map(item => path.resolve(item.path)));
  const screenshots = screenshotEvidence.collect(cwd, {
    since: got.since ?? session.outputSince ?? session.startedAt, turnSince: got.turnSince,
  });
  const discovered = candidates || pluginDrafts.collect(cwd, draftDiscovery(session, got, continued));
  const drafts = !candidates && continued
    ? pluginDrafts.mergePluginCandidates([...discovered, ...recorded.values()]) : discovered;
  // The bounded workspace scan can fill before reaching an app's pages and
  // documents. Discovery has already verified the loose manifest members.
  const members = drafts.filter(draft => !draft.pluginSuperseded && !draft.historical).flatMap(draft =>
    (draft.looseResources || []).filter(member => Number.isFinite(member.at)).map(member => ({
      path: path.join(path.dirname(draft.path), member.name), name: path.posix.basename(member.name),
      size: member.size, at: member.at, changedInTurn: Boolean(got.turnSince && member.at >= got.turnSince),
    })));
  for (const file of [...(got && got.files || []), ...recovered, ...screenshots, ...members]) {
    if (!currentFile(file)) continue;
    const kind = deliveryContract._kindOf(file.path);
    if (!file.path || !kind || indexed.has(path.resolve(file.path))) continue;
    const relative = path.relative(cwd, file.path).split(path.sep).join('/');
    const item = { ...file, relative, artifactId: deliveryContract._artifactId(kind, relative),
      kind, primary: false, processEvidence: file.processEvidence === true || deliveryContract._isProcess(file),
      preview: ['website', 'video', 'image', 'pdf'].includes(kind),
      actions: ['website', 'video'].includes(kind) ? ['preview', 'open', 'reveal'] : ['open', 'reveal'] };
    const legacy = items.findIndex(row => row.path === file.path && !row.artifactId);
    if (legacy >= 0) items[legacy] = item; else items.push(item);
    indexed.add(path.resolve(file.path));
  }
  const rejected = drafts.length ? versions.pluginRejections(session) : null;
  for (const file of drafts) {
    const checked = recorded.get(file.path);
    if (continued?.paths.includes(file.path) ? !checked || checked.pluginRevision !== file.pluginRevision
      : file.historical && !historicalPaths.has(path.resolve(file.path))) continue;
    const existing = items.findIndex(row => row.path && path.resolve(row.path) === file.path);
    const previous = existing >= 0 ? items[existing] : null;
    const item = { ...file, ...previous, pluginDraft: true, pluginPackage: file.pluginPackage, skillPackage: file.skillPackage === true,
      pluginName: file.pluginName, pluginVersion: file.pluginVersion, pluginDeliveryPaths: file.pluginDeliveryPaths, looseResources: file.looseResources,
      // Identity/superseded come from this scan's merge, never from the row the
      // earlier snapshot cached here — a rename must move the identity forward.
      pluginIdentity: file.pluginIdentity || '', pluginSuperseded: file.pluginSuperseded === true,
      pluginRevision: file.pluginRevision, pluginRevisionAt: file.pluginRevisionAt,
      pluginValidation: checked?.pluginValidation || (got.pluginValidation || []).find(row => row.relative === file.relative && row.revision === file.pluginRevision) || { state: 'pending' },
      artifactId: checked?.artifactId || previous?.artifactId || (file.historical && file.artifactId) || deliveryContract._artifactId('file', file.relative),
      kind: 'file', primary: previous ? previous.primary !== false : false,
      preview: false, actions: ['open', 'reveal'] };
    // A continued device segment may also have a generic static receipt.
    if (item.pluginValidation.state === 'ready' || item.pluginValidation.state === 'pending')
      item.pluginValidation = versions.rejectedPlugin(item, rejected) || item.pluginValidation;
    if (existing >= 0) items[existing] = item; else items.push(item);
  }
  draftPages.annotate(items, drafts);
  // Delivery consumers need the same installation metadata as the artifact index.
  const indexedByPath = new Map(items.filter(item => item.path).map(item => [path.resolve(item.path), item]));
  delivery.items = (delivery.items || []).map(item => item.path && indexedByPath.get(path.resolve(item.path)) || item);
  // Historical artifacts are addressable, but never become this segment's
  // newly scanned files or current-turn delivery/acceptance inputs.
  const currentIds = new Set(items.map(file => file.artifactId));
  // An archive folded into its manifest stays readable, but restoring its old
  // metadata must not resurrect a second install candidate.
  items.push(...historical.filter(file => !currentIds.has(file.artifactId))
    .map(file => (candidates || continued?.paths.includes(file.path)) && file.pluginDraft ? { ...file, pluginDraft: false } : file));
  const journal = got?.fileChanges || state.fileChanges;
  if (requirement && journal?.turnId && !journal.truncated && Array.isArray(journal.files) &&
      (journal.cwd === cwd || require('./device-history-artifacts.cjs').matchesJournalRoot(journal.cwd, cwd))) {
    const index = state.messages?.findLastIndex(message => message.role === 'user') ?? -1;
    const user = state.messages?.[index];
    if (index >= 0 && (!user.submissionId || user.submissionId === journal.turnId ||
        require('./message-time').epoch(user.sentAt) && journal.capturedAt >= require('./message-time').epoch(user.sentAt))) {
      const changes = new Map(journal.files.filter(file => ['created', 'modified', 'renamed'].includes(file.action) &&
        file.after?.exists && file.after.path === file.path && /^[a-f0-9]{64}$/.test(file.after.hash)).map(file => [file.path, file.after]));
      for (const item of items) {
        const after = changes.get(item.relative);
        if (item.kind !== 'image' || !item.processEvidence || !after || after.size !== item.size ||
            Math.round(after.mtimeMs) !== Math.round(item.at) || !item.path ||
            !(captures.has(pathKey(item.path)) || screenshotEvidence.isReserved(item.relative))) continue;
        item.requirementScreenshot = true;
        item.turnId = user.submissionId || journal.turnId;
        item.userMessageIndex = state.history?.messageIndices?.[index] ?? (state.history?.messageStart || 0) + index;
        item.evidenceToolId = shotSources.get(pathKey(item.path));
      }
    }
  }
  return { got: got || {}, delivery, items };
}

function resolve(session, artifactId) {
  return resolveSnapshot(session, artifactId, sessionSnapshot(session));
}

async function resolveAsync(session, artifactId) {
  return resolveSnapshot(session, artifactId, await snapshotAsync(session));
}

// Match the gallery's four concurrent slots. Collect IDs only until the
// lookup starts. Neither authorization nor image bytes carry over to a later request.
async function galleryVersion(session, artifactId) {
  let batch = imageBatches.get(session);
  if (!batch || batch.ids.length >= 4 || !batch.current()) {
    const current = imageSource(session), ids = [];
    const lookup = new Promise(resolve => setImmediate(resolve)).then(async () => {
      if (imageBatches.get(session) === batch) imageBatches.delete(session);
      if (!current()) throw imageSourceChanged();
      return turnArtifacts(session, { ids, purpose: 'image' });
    });
    batch = { current, ids, lookup };
    imageBatches.set(session, batch);
  }
  batch.ids.push(artifactId);
  const items = await batch.lookup;
  if (!batch.current()) throw imageSourceChanged();
  return items.find(item => item.artifactId === artifactId);
}

async function resolveView(session, artifactId, actionName, authorized) {
  if (typeof artifactId === 'string' && artifactId.startsWith('version:')) {
    if (!/^version:[a-f0-9]{64}$/.test(artifactId)) return { ok: false, reason: '成果文件已改变或无法读取' };
    const item = actionName === 'image' || actionName === 'image-full'
      ? await galleryVersion(session, artifactId) : (await turnArtifacts(session, { ids: [artifactId] }))[0];
    const reader = archiveReaders.get(item);
    if (!reader || !reader.verify(item.path)) return { ok: false, reason: '成果文件已改变或无法读取' };
    let snapshot;
    return { ok: true, item, path: item.path, stat: fs.statSync(item.path),
      get snapshot() { return snapshot ||= reader.snapshot(); },
      get previewRoot() { return reader.rootFor?.(item) || reader.root; }, historyArtifacts: reader };
  }
  // Older saved links use the ordinary artifact ID. Resolve just that receipt
  // even when the list has never been opened, and verify its bytes as usual.
  const history = session?.historyArtifacts;
  if (history?.findImage && (actionName === 'image' || actionName === 'image-full')) {
    // action() already authorized this exact reader. Its synchronous index
    // still checks ownership and the file stamp. A replacement must authorize itself.
    const item = history === authorized && history.indexedImage
      ? history.indexedImage(artifactId) : await history.findImage(artifactId);
    if (item) {
      if (history.prepare && !await history.prepare(item.path))
        return { ok: false, reason: '成果文件已改变或无法读取' };
      return resolveSnapshot(session, artifactId, { items: [item] });
    }
    if (!continuationArchives.has(archiveSource(session)))
      return { ok: false, reason: '这份成果已经更新，请刷新后重试' };
  }
  const current = await snapshotAsync(session, undefined, actionName === 'image' || actionName === 'image-full');
  const selected = current?.items.find(row => row.artifactId === artifactId);
  if (selected) {
    if (session.historyArtifacts?.prepare && !await session.historyArtifacts.prepare(selected.path))
      return { ok: false, reason: '成果文件已改变或无法读取' };
    return resolveSnapshot(session, artifactId, current);
  }
  const snapshot = await appendArchivedItems(session, current);
  const item = snapshot?.items.find(row => row.artifactId === artifactId);
  const reader = archiveReaders.get(item);
  if (!reader) return resolveSnapshot(session, artifactId, snapshot);
  if (!reader.verify(item.path)) return { ok: false, reason: '成果文件已改变或无法读取' };
  return { ok: true, item, path: item.path, stat: fs.statSync(item.path), snapshot, historyArtifacts: reader };
}

function resolveSnapshot(session, artifactId, snapshot) {
  if (!snapshot) return { ok: false, reason: '这条会话已经结束' };
  const item = snapshot.items.find((row) =>
    String(row && row.artifactId || '') === String(artifactId || ''));
  if (!item) return { ok: false, reason: '这份成果已经更新，请刷新后重试' };
  const candidatePath = path.resolve(String(item.path || ''));
  if (session.historyArtifacts) {
    if (!session.historyArtifacts.verify(candidatePath)) return { ok: false, reason: '成果文件已改变或无法读取' };
    return { ok: true, item, path: candidatePath, stat: fs.statSync(candidatePath), snapshot, historyArtifacts: session.historyArtifacts };
  }
  const cwd = deliveryRoot(session.cwd, session.deliveryWorkspace);
  if (!outputs.inside(cwd, candidatePath)) {
    return { ok: false, reason: '这份成果不在当前会话工作区内' };
  }
  let target;
  let stat;
  try {
    // Match the native canonical paths used by outputs.inside and asynchronous
    // packaging; the JS realpath implementation can retain Windows 8.3 aliases.
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const root = realpath(String(cwd || ''));
    target = realpath(candidatePath);
    if (!within(root, target, false)) {
      return { ok: false, reason: '这份成果的真实路径超出了当前会话工作区' };
    }
    stat = fs.statSync(target);
  } catch (_) {
    return { ok: false, reason: '成果文件已经不存在' };
  }
  if (!stat.isFile()) return { ok: false, reason: '成果不是可打开的文件' };
  return { ok: true, item, path: target, stat, snapshot };
}

function publicArtifact(ref, item, link) {
  const id = String(item && item.artifactId || '');
  const record = RECORDS.get(keyOf(ref, id));
  const sameVersion = Boolean(record && Number(record.itemAt) === Number(item && item.at || 0));
  // Preserve a declared secondary role on the wire without publishing free-form
  // manifest metadata. Older archives may contain a custom non-output role.
  const role = publicRoles.has(item?.role) ? item.role : item?.role && item.primary === false ? 'supporting' : '';
  return {
    artifactId: id,
    kind: safeText(item && item.kind || 'file', 32),
    name: safeText(item && item.name, 240),
    title: safeText(item && item.title || item && item.name, 240),
    summary: safeText(item && item.summary, 500),
    relative: safeText(item && item.relative, 600),
    ...(link ? { deliveryRelativePath: link } : {}),
    ...(item.pluginRelativePath ? { pluginRelativePath: item.pluginRelativePath, pluginPageEntry: item.pluginPageEntry === true } : {}),
    size: Number(item && item.size || 0),
    at: Number(item && item.at || 0),
    preview: Boolean(item && item.preview),
    primary: item ? item.primary !== false : true,
    ...(role ? { role } : {}),
    ...(item.handoffFiles?.length ? { handoffFiles: item.handoffFiles } : {}),
    ...(item.handoffIssue ? { handoffIssue: item.handoffIssue } : {}),
    ...(archiveReaders.has(item) ? { archivedReadOnly: true } : {}),
    ...(archiveReaders.has(item) && item.connectorDraft ? { connectorDraft: item.connectorDraft } : {}),
    ...(archiveReaders.has(item) && item.versionId && item.previewOf ? { previewOf: item.previewOf } : {}),
    // All verified frozen versions need their fingerprint to coalesce local and published delivery cards.
    ...(item?.versionId && item.turnId && archiveReaders.has(item) ?
      { versionId: item.versionId, turnId: item.turnId, userMessageIndex: item.userMessageIndex, originalArtifactId: item.originalArtifactId,
        ...(typeof item.versionHash === 'string' && item.versionHash.length === 64 && /^[a-f0-9]{64}$/.test(item.versionHash)
          ? { versionHash: item.versionHash } : {}) } : {}),
    processEvidence: Boolean(item && item.processEvidence),
    changedInTurn: Boolean(item && item.changedInTurn),
    ...(item.matePlugin ? { matePlugin: true, pluginName: item.pluginName, pluginRevision: item.pluginRevision,
      pluginDeliveryPaths: item.pluginDeliveryPaths, pluginValidation: item.pluginValidation } : {}),
    ...(item && item.pluginDraft ? { pluginDraft: true, pluginPackage: Boolean(item.pluginPackage), skillPackage: Boolean(item.skillPackage),
      pluginName: safeText(item.pluginName, 120), pluginVersion: safeText(item.pluginVersion, 40),
      pluginDeliveryPaths: item.pluginDeliveryPaths,
      pluginIdentity: safeText(item.pluginIdentity, 160), pluginSuperseded: item.pluginSuperseded === true,
      pluginValidation: item.pluginValidation || { state: 'pending' },
      pluginInstallable: item.pluginValidation?.state === 'ready',
      pluginRevision: safeText(item.pluginRevision, 64), pluginRevisionAt: Number(item.pluginRevisionAt || item.at || 0) } : {}),
    actions: Array.isArray(item && item.actions) ? item.actions.slice(0, 6) : ['open', 'reveal'],
    runtime: item && item.kind === 'website' ? {
      type: 'static',
      status: sameVersion ? 'running' : 'stopped',
      autoStart: true,
    } : null,
  };
}

function decorate(ref, delivery, session) {
  return (delivery && Array.isArray(delivery.items) ? delivery.items : [])
    .map(item => {
      const reader = archiveReaders.get(item) || session?.historyArtifacts;
      const artifact = publicArtifact(ref, item, reader?.deliveryLink?.(item));
      if (duplicateVersions.has(item)) artifact.duplicateOfVersion = duplicateVersions.get(item);
      const source = item.historicalSource;
      if (source?.requirementTurn || session?.requirementPreview || session?.taskId || session?.taskIds?.length)
        artifact.requirementTurn = true;
      if (source?.failedTurn) artifact.failedTurn = true;
      if (source?.workingNote) artifact.workingNote = true;
      const anchor = item.requirementScreenshot ? item : source;
      if ((item.requirementScreenshot || session?.requirementPreview || session?.taskId || session?.taskIds?.length) &&
          item.kind === 'image' && item.processEvidence && (item.requirementScreenshot || item.evidenceSource === 'capture' ||
            item.evidenceSource === 'requirement-browser-capture' || screenshotEvidence.isReserved(item.relative)) && anchor?.turnId &&
          Number.isSafeInteger(anchor.userMessageIndex) && anchor.userMessageIndex >= 0) {
        artifact.requirementScreenshot = true;
        artifact.turnId = anchor.turnId;
        artifact.userMessageIndex = anchor.userMessageIndex;
        if (anchor.evidenceToolId || item.evidenceToolId) artifact.evidenceToolId = anchor.evidenceToolId || item.evidenceToolId;
      }
      return artifact;
    });
}

async function decorateForSharing(ref, delivery, session) {
  const artifacts = decorate(ref, delivery, session);
  const liveLink = session?.deliveryWorkspace && !session.historyArtifacts
    ? require('./delivery-workspace.cjs').liveLinks(session.cwd, session.deliveryWorkspace) : undefined;
  await Promise.all(artifacts.map(async (artifact, index) => {
    const item = delivery.items[index];
    if ((!liveLink && artifact.kind !== 'website') || archiveReaders.has(item)) return;
    // share-related archives the resolved entry's parent. Display paths may be aliases or truncated.
    const entry = await outputs.fileIO(() => fs.promises.realpath(item.path)).catch(() => null);
    const link = liveLink?.(item, entry);
    if (link) artifact.deliveryRelativePath = link;
    if (artifact.kind === 'website') artifact.websiteDirectoryId = entry
      ? crypto.createHash('sha256').update(path.dirname(entry)).digest('hex') : artifact.artifactId;
  }));
  return artifacts;
}

function sendError(response, code, message) {
  response.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(message);
}

function candidate(record, rawPath) {
  let decoded = '';
  try { decoded = decodeURIComponent(String(rawPath || '/')); } catch (_) { return null; }
  if (decoded.includes('\0')) return null;
  let clean = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  if (record.mount && clean) {
    if (clean.split('/').includes('..')) return null;
    // Relative links retain the entry's full archive hierarchy. URLs starting
    // at the site's origin use its entry directory, as in the download bundle.
    clean = clean.startsWith(record.mount) ? clean.slice(record.mount.length) : path.posix.join(record.siteRoot, clean);
  }
  let target = clean ? path.resolve(record.root, clean) : record.entry;
  if (record.download && target !== record.entry) return null;
  if (!within(record.root, target, true)) return null;
  let root = record.root;
  try {
    const source = record.packagePage?.sources.get(target);
    if (source) {
      root = source.root;
      target = source.file;
    }
    if (record.versionFiles) {
      const relative = path.relative(root, target).split(path.sep).join('/');
      const receipt = record.versionFiles.get(relative) || record.versionFiles.get(path.posix.join(relative, 'index.html'));
      if (!receipt) throw Error('Missing archived asset');
      if (record.frozenAppFiles && (!record.frozenAppFiles.has(receipt.relative) ||
          record.frozenAppFiles.get(receipt.relative) && record.frozenAppFiles.get(receipt.relative) !== receipt.sha256)) return null;
      root = receipt.root; target = path.resolve(root, receipt.relative);
      if (!within(root, target, false)) return null;
    }
    let stat = fs.statSync(target);
    if (stat.isDirectory()) {
      target = path.join(target, 'index.html');
      stat = fs.statSync(target);
    }
    if (!stat.isFile()) throw new Error('not a file');
    const real = fs.realpathSync(target);
    if (!within(root, real, false) || record.packagePage && !record.packagePage.verify(real) || record.historyArtifacts &&
        (real !== target || !(record.historyArtifacts.contains || record.historyArtifacts.verify)(target))) return null;
    return { path: real, stat };
  } catch (_) {
    /* Extensionless routes are application routes, not missing assets. */
    if (!path.posix.extname(clean)) {
      try {
        const real = fs.realpathSync(record.entry), stat = fs.statSync(real);
        if (stat.isFile() && within(record.root, real, false) && (!record.packagePage || record.packagePage.verify(real)) && (!record.historyArtifacts || (record.historyArtifacts.contains || record.historyArtifacts.verify)(real))) return { path: real, stat, applicationRoute: true };
      } catch (_) { /* Entry was removed or replaced while previewing. */ }
    }
    return null;
  }
}

function openVerified(found) {
  const fd = fs.openSync(found.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!found.historyArtifacts.verify(found.path, fs.fstatSync(fd, { bigint: true }))) throw Error('成果文件已改变或无法读取');
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

async function authorizeRequest(record) {
  const { historyArtifacts, refreshReader } = record;
  try { await historyArtifacts.authorize(); }
  catch (error) {
    if (error?.code !== 'ARTIFACT_VERSION_CHANGED' || record.closed || !refreshReader) throw error;
    // Concurrent requests for the page and its assets share one revalidation.
    record.refreshing ||= refreshReader();
    const next = await record.refreshing;
    if (record.closed || !next) throw error;
    await next.authorize();
    if (record.closed) throw error;
    record.historyArtifacts = next;
    record.refreshReader = null;
  }
}

async function serve(record, request, response) {
  if (record.historyArtifacts) {
    try { await authorizeRequest(record); }
    catch (_) {
      if (record.recoveredView) response.once('finish', () => stopRecord(record));
      sendError(response, 404, 'Not found');
      return;
    }
  }
  record.lastUsed = Date.now();
  const method = String(request.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' });
    response.end();
    return;
  }
  let url;
  try { url = new URL(request.url || '/', 'http://127.0.0.1'); }
  catch (_) { sendError(response, 400, 'Bad request'); return; }
  const found = candidate(record, url.pathname);
  if (!found) { sendError(response, 404, 'Not found'); return; }
  if (record.historyArtifacts?.prepare) {
    try { if (!await record.historyArtifacts.prepare(found.path)) throw Error(); }
    catch { sendError(response, 404, 'Not found'); return; }
  }
  let start = 0, end = Math.max(0, found.stat.size - 1), status = 200;
  const range = String(request.headers.range || '');
  // Range applies to GET only; empty representations use a complete response.
  if (range && method === 'GET' && found.stat.size > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + found.stat.size, 'Accept-Ranges': 'bytes' }); response.end(); return;
    }
    if (!match[1]) start = Math.max(0, found.stat.size - Number(match[2]));
    else {
      start = Number(match[1]);
      end = match[2] ? Math.min(end, Number(match[2])) : end;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= found.stat.size) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + found.stat.size, 'Accept-Ranges': 'bytes' }); response.end(); return;
    }
    status = 206;
  }
  const headers = {
    'Content-Type': MIME[path.extname(found.path).toLowerCase()] || require('../../core/plugin-shared-media.cjs').contentType(found.path) || 'application/octet-stream',
    'Content-Length': String(found.stat.size ? end - start + 1 : 0), 'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin',
  };
  if (record.download) headers['Content-Disposition'] = 'attachment';
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + found.stat.size;
  let fd;
  const reader = record.historyArtifacts || record.packagePage;
  if (reader && (method === 'GET' || record.packagePage)) {
    try {
      fd = openVerified({ ...found, historyArtifacts: reader });
      if (record.packagePage && (!record.packagePage.verify(found.path, fs.fstatSync(fd, { bigint: true })) ||
          !await record.packagePage.verifyContent(found.path, fd))) throw Error('Package media changed');
    } catch (_) {
      if (fd !== undefined) fs.closeSync(fd);
      sendError(response, 404, 'Not found'); return;
    }
  }
  response.writeHead(status, headers);
  if (method === 'HEAD') { if (fd !== undefined) fs.closeSync(fd); response.end(); return; }
  const stream = fs.createReadStream(found.path, { ...(found.stat.size ? { start, end } : {}), ...(fd === undefined ? {} : { fd }) });
  response.once('close', () => stream.destroy());
  stream.on('error', () => { if (!response.headersSent) sendError(response, 500, 'Read failed'); else response.destroy(); });
  stream.pipe(response);
}

function stopRecord(record) {
  if (!record) return;
  record.closed = true;
  const view = record.recoveredView;
  record.recoveredView = null;
  if (view) void view.close().catch(() => {});
  if (RECORDS.get(record.key) === record) RECORDS.delete(record.key);
  try { record.server.close(); } catch (_) { /* already closed */ }
  record.server.closeAllConnections?.();
  for (const socket of record.sockets || []) socket.destroy();
}

function probe(url) {
  return new Promise((resolveProbe) => {
    const request = http.get(url, { method: 'HEAD' }, (response) => {
      response.resume();
      resolveProbe(response.statusCode >= 200 && response.statusCode < 400);
    });
    request.setTimeout(3000, () => request.destroy(new Error('timeout')));
    request.on('error', () => resolveProbe(false));
  });
}

function needsArchiveDownload(found) {
  if (!found.historyArtifacts || MIME[path.extname(found.path).toLowerCase()]) return false;
  const name = path.basename(found.path);
  return !require('../attachment-files').canOpenWithSystem(name) && require('../../core/named-deliverables').kindOf(name) !== 'audio';
}

async function startPreview(session, ref, artifactId, current) {
  const found = await resolveView(session, artifactId);
  if (!current()) return { ok: false, reason: '这条会话的预览已经关闭' };
  if (!found.ok) return found;
  if (!['website', 'video'].includes(found.item.kind) && !(found.historyArtifacts && found.item.kind === 'pdf')
    && !archiveReaders.has(found.item) && !needsArchiveDownload(found)) return { ok: false, reason: '这份成果不支持流式预览' };
  return startResolvedPreview(found, ref, artifactId, session);
}

function previewReader(found) {
  return found.item.frozenAppFiles && found.historyArtifacts?.appPreview
    ? found.historyArtifacts.appPreview(found.item.frozenAppFiles) : found.historyArtifacts;
}

async function startResolvedPreview(found, ref, artifactId, session, key = keyOf(ref, artifactId)) {
  const packagePage = draftPages.mount(found);
  const version = [found.path, found.stat.mtimeMs, found.stat.size, packagePage?.revision].join(':');
  const current = RECORDS.get(key);
  if (current && current.version === version && current.sourceReader === found.historyArtifacts && current.server.listening) {
    current.lastUsed = Date.now();
    return { ok: true, artifactId, status: 'running', url: current.url };
  }
  if (current) stopRecord(current);
  const root = packagePage?.root || found.previewRoot || fs.realpathSync(path.dirname(found.path));
  const entry = fs.realpathSync(found.path);
  const historyArtifacts = previewReader(found);
  const entries = found.item.versionId && historyArtifacts?.packageFiles?.(found.item);
  const versionFiles = entries && require('./frozen-file-index.cjs').index(entries);
  const mount = versionFiles && found.item.kind === 'website' ? '.soduwork-preview-' + crypto.randomBytes(12).toString('hex') + '/' : '';
  const record = {
    download: needsArchiveDownload(found),
    packagePage, entries, frozenAppFiles: found.item.frozenAppFiles, versionFiles, mount, siteRoot: mount && (found.item.pluginPageEntry
      ? found.item.relative.slice(0, -found.item.pluginRelativePath.length) : path.posix.dirname(found.item.relative)), key, ref: String(ref || ''), artifactId: String(artifactId || ''),
    itemAt: Number(found.item.at || 0), version, root, entry, sourceReader: found.historyArtifacts, historyArtifacts,
    server: null, sockets: new Set(), url: '', lastUsed: Date.now(),
  };
  if (mount && session && !session.historyPreview && !session.localReplica && /^version:[a-f0-9]{64}$/.test(artifactId)) {
    record.refreshReader = async () => {
      // Keep the existing URL and file index only for the exact frozen site.
      const fresh = await resolveView(session, artifactId);
      if (!fresh.ok || fresh.path !== found.path || fresh.item.turnId !== found.item.turnId ||
          fresh.item.kind !== 'website' || !isDeepStrictEqual(fresh.item.frozenAppFiles, found.item.frozenAppFiles)) return null;
      const reader = previewReader(fresh);
      return isDeepStrictEqual(entries, reader.packageFiles(fresh.item)) ? reader : null;
    };
  }
  record.server = http.createServer((request, response) => serve(record, request, response));
  record.server.on('connection', socket => {
    record.sockets.add(socket);
    socket.once('close', () => record.sockets.delete(socket));
    if (record.closed) socket.destroy();
  });
  RECORDS.set(key, record);
  try {
    await new Promise((resolveListen, reject) => {
      const cleanup = () => { record.server.off('error', fail); record.server.off('close', done); };
      const done = () => { cleanup(); resolveListen(); };
      const fail = error => { cleanup(); reject(error); };
      record.server.once('error', fail);
      record.server.once('close', done);
      record.server.listen(0, '127.0.0.1', done);
    });
  } catch (error) { stopRecord(record); throw error; }
  if (record.closed) { stopRecord(record); return { ok: false, reason: '这条会话的预览已经关闭' }; }
  const address = record.server.address();
  const name = path.relative(root, entry).split(path.sep).map(encodeURIComponent).join('/');
  record.url = 'http://127.0.0.1:' + Number(address && address.port || 0) + '/' + mount + name;
  if (!await probe(record.url) || record.closed) {
    stopRecord(record);
    return { ok: false, reason: found.item.kind === 'video' ? '视频已经生成，但播放器暂时无法读取' : '网页成果已经生成，但启动后的健康检查没有通过' };
  }
  return { ok: true, artifactId, status: 'running', url: record.url };
}

async function preview(session, ref, artifactId) {
  const key = keyOf(ref, artifactId);
  if (PENDING.has(key)) return PENDING.get(key);
  const promise = startPreview(session, ref, artifactId, () => PENDING.get(key) === promise)
    .finally(() => { if (PENDING.get(key) === promise) PENDING.delete(key); });
  PENDING.set(key, promise);
  return promise;
}

// Only desktop tab operations can request a new reader. A request to an
// expired preview URL must never trigger reauthorization.
async function recoverPreview(session, ref, artifactId) {
  if (!/^version:[a-f0-9]{64}$/.test(artifactId)) return;
  const reopen = previewRecovery.get(archiveSource(session));
  if (!reopen) return;
  const previous = RECORDS.get(keyOf(ref, artifactId));
  const fresh = await reopen();
  if (!fresh) return;
  const key = Symbol('history preview');
  let retained = false;
  try {
    const found = await resolveView(fresh, artifactId);
    if (!found.ok || found.item.kind !== 'website' || found.item.artifactId !== artifactId) return;
    const entries = previewReader(found)?.packageFiles?.(found.item);
    if (!entries?.length || previous && (!isDeepStrictEqual(previous.entries, entries) ||
        !isDeepStrictEqual(previous.frozenAppFiles, found.item.frozenAppFiles))) return;
    const started = await startResolvedPreview(found, ref, artifactId, fresh, key);
    const record = RECORDS.get(key);
    if (!started.ok || !record) return;
    await record.historyArtifacts.authorize();
    if (record.closed) return;
    record.recoveredView = fresh;
    retained = true;
    return { url: started.url, close: () => stopRecord(record) };
  } finally {
    if (!retained) {
      stopRecord(RECORDS.get(key));
      await fresh.close();
    }
  }
}

async function previewInput(session, ref, rawTarget, cacheAccess) {
  if (!session || (!session.cwd && !cacheAccess)) return { ok: false, reason: '这条会话已经结束' };
  const target = path.resolve(String(rawTarget || ''));
  if (!cacheAccess && !outputs.inside(session.cwd, target)) return { ok: false, reason: '只能预览当前会话工作区里的文件' };
  let entry, stat;
  try {
    if (cacheAccess) { await cacheAccess.authorize(); if (!cacheAccess.verify(target)) throw Error('成果未核验'); }
    const root = cacheAccess?.root || fs.realpathSync(session.cwd);
    entry = fs.realpathSync(target); stat = fs.statSync(entry);
    if (!within(root, entry, false) || !stat.isFile()) return { ok: false, reason: '文件的真实路径超出了当前会话工作区' };
  } catch (_) { return { ok: false, reason: '预览文件已经不存在' }; }
  const extension = path.extname(entry).toLowerCase();
  const kind = ['.html', '.htm'].includes(extension) ? 'website' : /^video\//.test(MIME[extension] || '') ? 'video' : cacheAccess && MIME[extension] ? 'file' : '';
  if (!kind) return { ok: false, reason: '这个文件不支持网页流式预览' };
  // An input can be served without scanning the folder or declaring a result.
  // This private runtime key never enters the conversation's artifact index.
  const id = 'input_' + crypto.createHash('sha256').update(entry).digest('hex');
  const key = keyOf(ref, id);
  if (PENDING.has(key)) return PENDING.get(key);
  const promise = startResolvedPreview({ path: entry, stat, item: { kind, at: stat.mtimeMs },
    historyArtifacts: cacheAccess, previewRoot: cacheAccess?.root }, ref, id)
    .finally(() => { if (PENDING.get(key) === promise) PENDING.delete(key); });
  PENDING.set(key, promise);
  return promise;
}

function imageSource(session) {
  const { sessionId, deliveryOwner, cwd, deliveryWorkspace, artifactHistory, historyArtifacts } = session;
  const source = archiveSource(session), provider = turnArchives.get(source);
  return () => session.sessionId === sessionId && session.deliveryOwner === deliveryOwner && session.cwd === cwd &&
    session.deliveryWorkspace === deliveryWorkspace && session.artifactHistory === artifactHistory &&
    session.historyArtifacts === historyArtifacts && archiveSource(session) === source && turnArchives.get(source) === provider;
}
function imageSourceChanged() {
  return Object.assign(Error('会话成果来源已变化，请刷新后重试'), { code: 'ARTIFACT_SOURCE_CHANGED' });
}

// Read only the listed byte count, even if a producer appends to its file.
// Keep the descriptor checks on both sides of the asynchronous read.
async function readImageBytes(session, found) {
  const current = imageSource(session);
  const reader = found.historyArtifacts;
  const changed = () => Error('成果文件已改变或无法读取');
  const fd = await fs.promises.open(found.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let data, after;
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || Number(stat.size) !== found.stat.size || Number(stat.ino) !== found.stat.ino ||
        Number(stat.dev) !== found.stat.dev || reader && !reader.verify(found.path, stat)) throw changed();
    data = Buffer.alloc(found.stat.size);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await fd.read(data, size, data.length - size, size);
      if (!bytesRead) throw changed();
      size += bytesRead;
    }
    after = await fd.stat({ bigint: true });
    if (!versions.same(versions.stamp(stat), versions.stamp(after))) throw changed();
  } finally { await fd.close(); }
  if (!current()) throw imageSourceChanged();
  if (reader ? !reader.verify(found.path, after) :
      !versions.same(versions.stamp(after), versions.stamp(fs.statSync(found.path, { bigint: true })))) throw changed();
  return data;
}

// Cache only the conversion, never a read grant. A hit still requires the
// session's authorized file bytes. At most 24 * 512 KiB of encoded payload.
const thumbnails = new Map();
function inlineThumbnail(session, ref, target, bytes, mimeType, nativeImage) {
  // Chromium preserves animation. NativeImage would flatten it to one frame.
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return;
  if (mimeType === 'image/png' && screenshotEvidence.raster(bytes, '.png') &&
      (bytes.readUInt32BE(16) <= 720 && bytes.readUInt32BE(20) <= 560 || bytes.includes('acTL'))) return;
  const key = JSON.stringify([session.deliveryOwner, session.sessionId || ref, target,
    crypto.createHash('sha256').update(bytes).digest('hex')]);
  const cached = thumbnails.get(key);
  if (cached) {
    thumbnails.delete(key);
    thumbnails.set(key, cached);
    return cached;
  }
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return;
  const { width, height } = image.getSize();
  if (width * height > 40000000) return { ok: false, reason: '图片像素过大，请在原生应用中打开' };
  // Twice the inline frame size. The workbench requests the original separately.
  const scale = Math.min(720 / width, 560 / height);
  if (scale >= 1) return;
  const thumb = image.resize({ width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)), quality: 'good' });
  // PNG encoding dominates preview time on busy screenshots. Preserve alpha
  // whenever the resized bitmap contains transparent or translucent pixels.
  const pixels = mimeType === 'image/png' && thumb.toBitmap();
  let opaque = true;
  if (pixels) {
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) { opaque = false; break; }
  }
  const result = { ok: true, mimeType: opaque ? 'image/jpeg' : 'image/png',
    data: (opaque ? thumb.toJPEG(90) : thumb.toPNG()).toString('base64') };
  if (result.data.length <= 512 * 1024) {
    thumbnails.set(key, result);
    if (thumbnails.size > 24) thumbnails.delete(thumbnails.keys().next().value);
  }
  return result;
}

async function action(session, ref, artifactId, rawAction, deps) {
  const actionName = String(rawAction || '');
  const history = session?.historyArtifacts;
  if (history) {
    await history.authorize();
    if (!['preview', 'status', 'stop', 'read', 'image', 'image-full', 'svg-source', 'open', 'open-media-copy', 'location'].includes(actionName))
      return { ok: false, reason: '历史成果仅支持查看已核验的文件' };
  }
  if (actionName === 'preview') return preview(session, ref, artifactId);
  const key = keyOf(ref, artifactId);
  if (actionName === 'status') {
    const record = RECORDS.get(key);
    if (record?.historyArtifacts) await record.historyArtifacts.authorize();
    return { ok: true, artifactId, status: record && record.server.listening ? 'running' : 'stopped',
      url: record && record.server.listening ? record.url : '' };
  }
  if (actionName === 'stop') {
    PENDING.delete(key);
    stopRecord(RECORDS.get(key));
    return { ok: true, artifactId, status: 'stopped' };
  }
  // Referencing a vector uses the same indexed revision as the image preview.
  const svgSource = actionName === 'svg-source';
  const found = await resolveView(session, artifactId, svgSource ? 'image-full' : actionName, history);
  if (!found.ok) return found;
  const mediaCopy = actionName === 'open-media-copy';
  if (mediaCopy && (!archiveReaders.has(found.item) || !found.historyArtifacts || !found.item.versionId ||
      !/\.(?:png|jpe?g|gif|webp|bmp|avif|mp4|m4v|webm|mov|ogv)$/i.test(found.path))) {
    return { ok: false, reason: '仅支持打开已核验的图片或视频副本' };
  }
  if (mediaCopy || (actionName === 'open' && found.historyArtifacts && !MIME[path.extname(found.path).toLowerCase()])) {
    if (needsArchiveDownload(found)) {
      const opened = await preview(session, ref, artifactId);
      if (opened.ok) {
        await found.historyArtifacts.authorize();
        await deps.shell.openExternal(opened.url);
      }
      return opened;
    }
    const fd = openVerified(found);
    try {
      // Native viewers can edit files. Hand off only a copy of the selected revision.
      return await require('../attachment-files').openDocumentCopy(path.basename(found.path), found.stat.size,
        () => fs.createReadStream(found.path, { fd, autoClose: false, start: 0, end: found.stat.size }),
        async () => {
          await found.historyArtifacts.authorize();
          if (!found.historyArtifacts.verify(found.path, fs.fstatSync(fd, { bigint: true })))
            throw Error('成果文件已改变或无法读取');
        });
    } finally { fs.closeSync(fd); }
  }
  if (archiveReaders.has(found.item)) {
    if (actionName === 'open') return preview(session, ref, artifactId);
    if (!['read', 'image', 'image-full', 'svg-source'].includes(actionName))
      return { ok: false, reason: '历史成果仅支持查看已核验的文件' };
  }
  if (actionName === 'location') return { ok: true, path: found.path };
  if (actionName === 'open' && (found.item.kind === 'website' || found.historyArtifacts && ['pdf', 'video'].includes(found.item.kind))) {
    return preview(session, ref, artifactId);
  }
  if (actionName === 'open') {
    const error = await deps.shell.openPath(found.path);
    return error ? { ok: false, reason: error } : { ok: true };
  }
  if (actionName === 'reveal') {
    deps.shell.showItemInFolder(found.path);
    return { ok: true };
  }
  if (actionName === 'share-related' && found.item.kind === 'website') {
    try {
      const archive = await shareArchive.createZipAsync(path.dirname(found.path));
      return { ok: true, name: archive.name, size: archive.size, at: Number(found.item.at || 0),
        data: archive.base64, website: true,
        preview: { status: 'zip_only', reason: 'Website assets are packaged for safe preview in SoduWork' } };
    } catch (error) {
      const reason = error?.code === 'ZIP_DEPTH_LIMIT'
        ? require('../native-locale.cjs').translate('文件夹包含超过12层的文件，请将文件移近所选文件夹后重试')
        : String(error && error.message || 'Website packaging failed');
      return { ok: false, reason };
    }
  }
  if (actionName === 'share') {
    if (found.stat.size > 20 * 1024 * 1024) return { ok: false, reason: '单份成果不能超过 20 MB' };
    const data = fs.readFileSync(found.path);
    if (data.length > 20 * 1024 * 1024) return { ok: false, reason: '单份成果不能超过 20 MB' };
    return { ok: true, name: path.basename(found.path), size: data.length, at: Number(found.item.at || 0), data: data.toString('base64') };
  }
  if (actionName === 'read') {
    const fd = found.historyArtifacts ? openVerified(found) : fs.openSync(found.path, 'r');
    let text;
    try {
      const buffer = Buffer.alloc(Math.min(found.stat.size, READ_CAP));
      text = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
      if (found.historyArtifacts && !found.historyArtifacts.verify(found.path, fs.fstatSync(fd, { bigint: true })))
        throw Error('成果文件已改变或无法读取');
    } finally { fs.closeSync(fd); }
    return { ok: true, path: found.path, size: found.stat.size, tooBig: found.stat.size > READ_CAP,
      text };
  }
  if (svgSource || actionName === 'image' || actionName === 'image-full') {
    const mimeType = MIME[path.extname(found.path).toLowerCase()];
    if (svgSource && mimeType !== 'image/svg+xml') return { ok: false, reason: '这份成果不是 SVG 图片' };
    if (!/^image\/(?:png|jpeg|gif|webp|x-icon|svg\+xml)$/.test(mimeType || ''))
      return { ok: false, reason: '这份成果不是支持内嵌预览的图片' };
    if (found.stat.size > 20 * 1024 * 1024) return { ok: false, reason: '图片超过 20 MB，请在原生应用中打开' };
    const data = await readImageBytes(session, found);
    if (svgSource) {
      if (found.historyArtifacts) await found.historyArtifacts.authorize();
      return { ok: true, name: path.basename(found.path), mimeType, size: data.length, data: data.toString('base64') };
    }
    if (mimeType === 'image/svg+xml') {
      const png = await require('../svg-preview.cjs').renderSvg(data, actionName === 'image' ? 960 : 4096);
      if (found.historyArtifacts) {
        await found.historyArtifacts.authorize();
        if (!found.historyArtifacts.verify(found.path)) throw Error('成果文件已改变或无法读取');
      }
      return { ok: true, path: found.path, ...png };
    }
    if (actionName === 'image' && deps.nativeImage) {
      const thumb = inlineThumbnail(session, ref, found.path, data, mimeType, deps.nativeImage);
      if (thumb) return thumb.ok ? { path: found.path, ...thumb } : thumb;
    }
    return { ok: true, path: found.path, mimeType, data: data.toString('base64') };
  }
  return { ok: false, reason: '不支持这个成果动作' };
}

function hasPreview(ref) {
  const value = String(ref || '');
  for (const key of PENDING.keys()) if (key.startsWith(value + ':')) return true;
  for (const record of RECORDS.values()) if (record.ref === value) return true;
  return false;
}

function closeRef(ref) {
  const value = String(ref || '');
  for (const key of PENDING.keys()) if (key.startsWith(value + ':')) PENDING.delete(key);
  [...RECORDS.values()].filter((record) => record.ref === value).forEach(stopRecord);
}

function previewLocation(ref, rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch (_) { return ''; }
  for (const record of RECORDS.values()) {
    if (record.ref !== String(ref || '') || record.closed || !record.server.listening || !record.url) continue;
    if (url.origin !== new URL(record.url).origin) continue;
    const found = candidate(record, url.pathname);
    return found && !found.applicationRoute ? require('node:url').pathToFileURL(found.path).href + url.search + url.hash : '';
  }
  return '';
}

function closeAll() {
  thumbnails.clear();
  [...RECORDS.values()].forEach(stopRecord);
  PENDING.clear();
}

const sweep = setInterval(() => {
  const now = Date.now();
  [...RECORDS.values()].filter((record) => now - record.lastUsed >= IDLE_MS).forEach(stopRecord);
}, 60 * 1000);
if (typeof sweep.unref === 'function') sweep.unref();

module.exports = {
  snapshot: sessionSnapshot,
  viewSnapshotAsync,
  bindSessionFacade(facade, source) { facadeSources.set(facade, source); },
  releaseSessionFacade(facade) {
    const source = facadeSources.get(facade);
    facadeSources.delete(facade);
    turnArchives.delete(source);
    previewRecovery.delete(source);
    replyFiles.delete(source);
    continuationArchives.delete(source);
  },
  recoverPreview,
  bindPreviewRecovery(handle, reopen) { previewRecovery.set(archiveSource(handle), reopen); },
  bindTurnArchives(handle, readers) { turnArchives.set(archiveSource(handle), readers); },
  bindReplyFiles(handle, access) { replyFiles.set(archiveSource(handle), access); },
  replyFiles(handle, token) { return replyFiles.get(archiveSource(handle))?.(token); },
  bindContinuationArchive(handle, reader) { continuationArchives.set(archiveSource(handle), reader); },
  snapshotAsync,
  decorate,
  decorateForSharing,
  resolve,
  resolveSnapshot,
  resolveAsync,
  resolveView,
  resolveVersionGroup,
  preview,
  previewInput,
  previewLocation,
  action,
  hasPreview,
  closeRef,
  closeAll,
  _candidate: candidate,
  _records: RECORDS,
};
