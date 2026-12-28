'use strict';

// This receipt stays on the originating desktop. A conversation, model reply,
// or renderer filename cannot grant access to another workspace.
const fs = require('node:fs');
const path = require('node:path');
const { mtimeMs } = require('../file-stat-time.cjs');
const contract = require('./delivery-contract');
const namedFiles = require('../../core/named-deliverables');
const { matchesRoot: matchesJournalRoot } = require('./file-change-journal');
const versions = require('./runtime-artifacts.cjs');
const { assertNoLinks } = require('../plugin-resources');
const { excludedName, portablePath, MAX_BYTES: MAX_TRANSFER_BYTES } = require('./portable-workspace');
const packages = require('./device-history-plugins.cjs');
const drafts = require('../pi-session/plugin-draft-candidates');
const realpath = fs.realpathSync.native || fs.realpathSync;
const webResource = /\.(?:css|m?js|woff2?|ttf|ico|wasm|mp3|wav|ogg|svg)$/i;
const epoch = value => Number.isFinite(value) && value > 0 ? (value < 1e11 ? value * 1000 : value) : 0;

function eligible(relative, includePackageResources = false, named = false) {
  try { portablePath(relative); } catch (_) { return false; }
  if (/^\.soduwork\/evidence\/[^/.][^/]*\.(?:png|jpe?g|gif|webp)$/i.test(relative)) return true;
  return !relative.split('/').some(part => part.startsWith('.') || excludedName(part)) &&
    Boolean(contract._kindOf(relative) || webResource.test(relative) || drafts.ARCHIVE.test(relative) ||
      includePackageResources && packages.resource(relative) || named && namedFiles.generic(relative));
}

const namedOutput = file => file?.kind === 'file' && file.primary === true;
const deliverable = name => contract._kindOf(name) || (drafts.ARCHIVE.test(name) ? 'archive' : '');

// Match the trusted allocation in either the configured or native spelling.
function isScratchDirectory(workRoot, cwd, root, name) {
  if (!root || !/^chat-(?:[a-z0-9]+-[a-z0-9]{4,6}|[a-f0-9-]{36})$/.test(name) ||
      !path.isAbsolute(cwd) || cwd.split(/[\\/]/).includes('..')) return false;
  const base = realpath(workRoot);
  if (path.relative(path.join(base, 'temp', name), root)) return false;
  const configured = path.join(workRoot, 'temp', name);
  if (path.relative(configured, cwd) && !matchesJournalRoot(root, cwd)) return false;
  assertNoLinks(workRoot, configured);
  return true;
}

function allocation(row, workRoot, workspace) {
  if (!workRoot || workspace?.id !== row.id || !workspace.cwd || row.cwd !== workspace.cwd) return null;
  const name = path.basename(row.cwd);
  if (workspace.taskId !== name || !isScratchDirectory(workRoot, row.cwd, realpath(row.cwd), name)) return null;
  const start = epoch(workspace.started), end = epoch(workspace.ended);
  return start && end >= start && end <= Date.now() ? { start, end } : null;
}

function stable(root, relative, named = false) {
  if (!eligible(relative, true, named)) return null;
  const target = path.join(root, relative);
  try {
    assertNoLinks(root, target);
    const stat = fs.lstatSync(target, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || path.relative(target, realpath(target))) return null;
    return stat;
  } catch (_) { return null; }
}

function during(stat, window) {
  const changed = Number(stat.ctimeNs) / 1e6, modified = Number(stat.mtimeNs) / 1e6;
  return changed >= window.start && changed <= window.end && modified >= window.start && modified <= window.end;
}

function classify(root, files, window, snapshot, executionCwd, turnWindow, journal, references) {
  // Only classify verified file identities. Even a valid manifest cannot add
  // paths absent from this inventory, or grant a renderer directory access.
  let primary, manifestPrimary, manifestRoles;
  const processFiles = new Set(), shotSources = new Map(), captured = new Set();
  const inferredEvidence = new Set();
  const selection = require('./delivery-selection');
  const { request, answer } = snapshot ? selection.turn(snapshot) : {};
  let wantsCaptures;
  if (snapshot) {
    references ||= contract.replyReferences(root, answer, files);
    wantsCaptures = selection.requestsCaptures(request);
    if (!wantsCaptures) {
      const captures = require('./screenshot-evidence').capturePaths(executionCwd || root, snapshot, references.previews, shotSources);
      for (const file of files) {
        if (captures.has(process.platform === 'win32' ? file.path.toLowerCase() : file.path)) {
          captured.add(file.relative);
          processFiles.add(file.relative);
        }
      }
    }
  }
  const start = epoch(snapshot?.startedAt);
  const manifestWindow = turnWindow || window || (start && { start, end: Date.now() + 1 });
  if (manifestWindow) try {
    const manifest = path.join(root, contract.MANIFEST_RELATIVE);
    assertNoLinks(root, manifest);
    const stat = fs.lstatSync(manifest, { bigint: true });
    // A verified turn already proves every candidate's bytes through its journal.
    // An in-place manifest rewrite can retain an older ctime on Windows.
    const mtimeMs = Number(stat.mtimeNs) / 1e6;
    const modified = turnWindow ? Math.floor(mtimeMs) : mtimeMs;
    const current = window && !turnWindow ? during(stat, window)
      : modified >= manifestWindow.start && modified <= manifestWindow.end;
    const previousTurn = Boolean(snapshot && modified < manifestWindow.start);
    if (!stat.isFile() || stat.nlink !== 1n || (!current && !previousTurn)) throw Error('Unverified delivery manifest');
    const verified = require('./metadata-snapshot.cjs').read(root, manifest, { maxBytes: 256 * 1024 });
    if (!versions.same(versions.stamp(stat), versions.stamp(verified.stat))) throw Error('Delivery manifest changed');
    const parsed = JSON.parse(verified.bytes);
    if (parsed.schemaVersion === 1 && Array.isArray(parsed.deliverables) &&
        (current || !contract.simpleManifest(parsed))) {
      const byPath = new Map(files.map(file => [file.relative, file]));
      for (const name of Array.isArray(parsed.processFiles) ? parsed.processFiles : []) {
        if (byPath.has(name)) processFiles.add(name);
      }
      for (const spec of parsed.deliverables) {
        const name = spec?.path || spec?.entry;
        if (byPath.has(name) && versions.recordedEvidence({ relative: name, role: spec.role })) processFiles.add(name);
      }
      manifestRoles = new Map(parsed.deliverables.filter(spec => typeof spec?.role === 'string')
        .map(spec => [spec.path || spec.entry, spec.role]));
      primary = new Map((parsed.presentation === 'summary' ? [] : parsed.deliverables)
        .filter(spec => spec && byPath.has(spec.path || spec.entry) && spec.primary !== false &&
          spec.role !== 'supporting' && !require('./delivery-selection').processRoles.has(spec.role))
        .map(spec => [spec.path || spec.entry, { title: String(spec.title || '').slice(0, 160), ...contract.handoffGroup(spec) }]));
      if (turnWindow && current) manifestPrimary = primary;
    }
  } catch (_) { /* Legacy workspaces may have no manifest. */ }
  if (!primary) {
    const changed = new Set(journal?.files?.filter(change => change.after?.exists).map(change => change.path));
    const inventory = files.map(file => ({ ...file, changedInTurn: changed.has(file.relative) || Boolean(window) }));
    primary = new Map(contract.infer(inventory, root).items.map(file => [file.relative, file]));
    if (references && (references.linked.size || references.named.size || journal)) {
      for (const file of files) if (processFiles.has(file.relative)) {
        (references.excluded ||= new Set()).add(file.path);
        references.linked.delete(file.path);
        references.named.delete(file.path);
      }
      const nominated = contract.fromReply(root, snapshot, { files: inventory,
        fileChanges: journal, delivery: { source: 'inferred', items: [...primary.values()] } }, references);
      primary = new Map(nominated.delivery.items.map(file => [file.relative, file]));
    }
  }
  const items = files.map(file => {
    const declared = primary.get(file.relative), kind = deliverable(file.relative) || 'file';
    const evidenced = processFiles.has(file.relative) || versions.recordedEvidence(file);
    if (!evidenced && !declared && contract._isProcess(file)) inferredEvidence.add(file.relative);
    const evidence = evidenced || inferredEvidence.has(file.relative);
    return { ...file, ...declared, kind, artifactId: contract._artifactId(kind, file.relative),
      title: declared?.title || file.name, primary: Boolean(declared) && !evidence,
      ...(manifestRoles?.get(file.relative) ? { role: manifestRoles.get(file.relative) } :
        manifestRoles && !declared ? { role: 'supporting' } : {}),
      preview: ['website', 'image', 'video', 'pdf'].includes(kind),
      ...(captured.has(file.relative) ? { evidenceSource: 'capture',
        evidenceToolId: shotSources.get(process.platform === 'win32' ? file.path.toLowerCase() : file.path) } : {}),
      processEvidence: evidence };
  });
  // A website may navigate to other pages through computed URLs. Only
  // narrow the archive export when the entry is a report.
  const sites = items.filter(item => item.primary && item.kind === 'website');
  const report = sites.length === 1 && contract.isReportSite(sites[0], request);
  return { items, inferredEvidence, manifestPrimary, report };
}

async function journalFiles(root, journal, maxFileBytes, named, allowMedia) {
  if (!journal?.turnId || journal.truncated || !Array.isArray(journal.files) || !matchesJournalRoot(root, journal.cwd)) return [];
  const files = [];
  let mediaBytes = 0n;
  for (const change of journal.files) {
    const receipt = change.after, relative = change.path;
    const explicit = named?.has(relative);
    if (!['created', 'modified', 'renamed'].includes(change.action) || !receipt?.exists || receipt.path !== relative ||
        !/^[a-f0-9]{64}$/.test(receipt.hash) || !eligible(relative, true, explicit)) continue;
    const stat = stable(root, relative, explicit);
    const limit = allowMedia && require('./archive-shared-media.cjs').possible(relative)
      ? BigInt(require('../../core/plugin-shared-media.cjs').MAX_BYTES) : maxFileBytes;
    if (!stat || Number(stat.size) !== receipt.size || stat.size > limit) continue;
    if (stat.size > maxFileBytes) {
      if (mediaBytes + stat.size > limit) continue;
      mediaBytes += stat.size;
    }
    const file = path.join(root, relative), stamp = versions.stamp(stat);
    let fd;
    try {
      fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      if (!versions.same(stamp, versions.stamp(await fd.stat({ bigint: true })))) continue;
      const hash = require('node:crypto').createHash('sha256');
      for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
      const current = stable(root, relative, explicit);
      if (!current || !versions.same(stamp, versions.stamp(current)) || hash.digest('hex') !== receipt.hash) continue;
      files.push({ path: file, relative, name: path.basename(file), size: receipt.size,
        at: Math.round(mtimeMs(stat)), verifiedStamp: stamp });
    } catch (_) { /* A replaced file cannot satisfy a completed content receipt. */ }
    finally { await fd?.close().catch(() => {}); }
  }
  return files;
}

async function capture({ row, workRoot, workspace, previous, retained, journal, rejectedPlugins, pendingPlugins, verifiedTransfer = false, verifiedTurn = false, nativePiEvidence = false, snapshot, executionCwd }) {
  if (!row.cwd || !path.isAbsolute(row.cwd)) return null;
  let root;
  try { root = realpath(row.cwd); } catch (_) { return previous || null; }
  const prior = previous?.root === root ? previous : null;
  const records = new Map([...(prior?.items || []), ...(prior?.resources || [])]
    .filter(entry => eligible(entry.metadata?.relative, true, namedOutput(entry.metadata))).map(entry => [entry.metadata.relative, entry]));
  // A later segment may have produced a new version under the same relative
  // name. Keep its receipt only when it authenticates the file that exists now.
  if (retained?.root === root) for (const entry of [...(retained.items || []), ...(retained.resources || [])]) {
    const relative = entry.metadata?.relative;
    if (!eligible(relative, true, namedOutput(entry.metadata))) continue;
    const older = records.get(relative);
    if (older && versions.same(older.stamp, entry.stamp)) continue;
    const stat = stable(root, relative, namedOutput(entry.metadata));
    if (stat && versions.same(entry.stamp, versions.stamp(stat))) {
      // A retained segment can prove a file revision but cannot assign that
      // revision to a message in a different execution segment.
      const { turnId, userMessageIndex, ...source } = entry.source || {};
      records.set(relative, turnId || userMessageIndex !== undefined ? { ...entry, source } : entry);
    }
  }
  let window;
  try { window = allocation(row, workRoot, workspace); } catch (_) { /* A removed or relinked directory is unavailable. */ }
  const files = [];
  const packageUntil = prior?.packageRecordedUntil || 0;
  if (window && window.end > Math.min(prior?.recordedUntil || 0, packageUntil)) {
    const since = Math.min(prior?.recordedUntil || 0, packageUntil);
    const inventory = await require('../pi-session/outputs').inventoryAsync(root, Math.max(window.start, since));
    const evidence = require('./screenshot-evidence').collect(root, { since: window.start, until: window.end });
    for (const candidate of [...inventory, ...evidence]) {
      const relative = path.relative(root, candidate.path).split(path.sep).join('/');
      const stat = stable(root, relative);
      if (!stat) continue;
      const until = drafts.ARCHIVE.test(relative) || !eligible(relative) ? packageUntil : prior?.recordedUntil;
      if (!during(stat, window) || until && Number(stat.mtimeNs) / 1e6 <= until) continue;
      files.push({ ...candidate, relative, verifiedStamp: versions.stamp(stat) });
    }
  }
  const completeJournal = journal?.turnId && !journal.truncated && Array.isArray(journal.files) && matchesJournalRoot(root, journal.cwd);
  // A passive refresh can see the journal before the runtime's terminal callback.
  // Recheck those bytes when binding them to an authenticated turn.
  const alreadyCaptured = completeJournal && journal.turnId === prior?.turnId && journal.turnId === prior?.packageTurnId;
  let pending = completeJournal && (!alreadyCaptured || verifiedTurn) ? journal : null;
  if (nativePiEvidence && alreadyCaptured && !verifiedTurn) {
    const files = journal.files.filter(change => change.piTurn &&
      records.get(change.path)?.source?.turnId !== change.piTurn.turnId);
    if (files.length) pending = { ...journal, files };
  }
  // Unrecognized formats have no passive inventory entitlement. Read only an
  // exact portable path nominated in the finished turn (or its manifest).
  const named = new Set();
  let references;
  if (pending && verifiedTurn && snapshot) {
    const changed = pending.files.filter(change => typeof change.path === 'string' && change.after?.exists)
      .map(change => ({ relative: change.path, path: path.join(root, change.path) }));
    const ordinary = changed.filter(file => !deliverable(file.relative) && namedFiles.generic(file.relative));
    if (ordinary.length) {
      const { answer } = require('./delivery-selection').turn(snapshot);
      references = contract.replyReferences(root, answer, [...files, ...changed]);
      for (const file of ordinary) if (references.named.has(file.path) || references.linked.has(file.path)) named.add(file.relative);
      try {
        const manifest = require('./metadata-snapshot.cjs').read(root, path.join(root, contract.MANIFEST_RELATIVE), { maxBytes: 256 * 1024 });
        const parsed = JSON.parse(manifest.bytes);
        if (parsed.schemaVersion === 1 && Array.isArray(parsed.deliverables))
          for (const row of parsed.deliverables) if (row?.primary !== false) named.add(row?.path || row?.entry);
      } catch (_) { /* Classification below verifies any declared primary before retaining it. */ }
    }
  }
  const journalLimit = verifiedTransfer ? MAX_TRANSFER_BYTES : 32 * 1024 * 1024;
  let changes = pending ? await journalFiles(root, pending, BigInt(journalLimit), named, verifiedTurn && !verifiedTransfer) : [];
  if (changes.some(file => file.size > journalLimit)) {
    const candidates = new Map(records);
    for (const file of changes) candidates.set(file.relative, {
      metadata:file, source:{sessionId:row.id}, stamp:file.verifiedStamp,
    });
    const allowed = await require('./archive-shared-media.cjs').plan(row.id, root, candidates, new Map(),
      true, journalLimit, () => {});
    changes = changes.filter(file => file.size <= journalLimit || allowed.has(file.relative));
  }
  const turnFiles = new Map(changes.map(file => [file.relative, file.verifiedStamp]));
  const piTurns = new Map(nativePiEvidence && !verifiedTransfer ? journal?.files?.map(change => [change.path, change.piTurn]) : []);
  const pendingPi = new Set(nativePiEvidence && !verifiedTransfer ? journal?.files?.filter(change => change.piPendingTurn).map(change => change.path) : []);
  let turnWindow;
  if (row.adapterId === 'pi' && verifiedTurn && !verifiedTransfer && completeJournal) {
    const start = epoch(journal.startedAt), end = epoch(journal.capturedAt);
    if (start && end >= start && end <= Date.now()) turnWindow = { start, end };
  }
  files.push(...changes);
  if (files.length) {
    const expected = new Map(files.map(file => [file.relative, file.verifiedStamp]));
    const { items, inferredEvidence, manifestPrimary, report } = classify(root, files, window, verifiedTurn && snapshot, executionCwd, turnWindow, pending, references);
    const requirement = require('./requirement-history-preview.cjs').eligible(row);
    const indexed = versions.capture(root, { items }, { sessionId: row.id, adapterId: row.adapterId });
    for (const entry of indexed.items) {
      const relative = entry.metadata.relative;
      if (!versions.same(expected.get(relative), entry.stamp) || !eligible(relative, true, namedOutput(entry.metadata))) continue;
      const matchesTurn = versions.same(turnFiles.get(relative), entry.stamp);
      const inferred = inferredEvidence.has(relative);
      let inferredEvidenceTurnId = row.adapterId === 'pi' && !verifiedTurn && !verifiedTransfer &&
        !nativePiEvidence && matchesTurn && inferred ? journal.turnId : undefined;
      const owner = verifiedTurn && !verifiedTransfer ? journal : piTurns.get(relative);
      if (matchesTurn && pendingPi.has(relative)) entry.source = { ...entry.source, pendingTurn: true };
      if (owner?.turnId && matchesTurn) {
        entry.source = { ...entry.source, turnId: owner.turnId };
        if (requirement) entry.source.requirementTurn = true;
        if (verifiedTurn && journal.failedTurn) entry.source.failedTurn = true;
        if (verifiedTurn && !requirement && report && !entry.metadata.primary && !entry.metadata.role &&
            /\.(?:md|markdown|html?)$/i.test(relative))
          entry.source.workingNote = true;
        if (verifiedTurn) entry.source.completedTurn = true;
        // Only the host's completed Studio turn can issue a connector receipt.
        if (verifiedTurn && !verifiedTransfer && !requirement && !journal.failedTurn && journal.mcpStudio === true &&
            path.basename(relative) === 'mcp-config.json') {
          const change = journal.files.find(file => file.path === relative);
          if (['created', 'modified'].includes(change?.action)) entry.source.connectorDigest = change.after?.hash;
        }
        if (verifiedTurn && row.deliveryWorkspaceKey && path.basename(root) === row.deliveryWorkspaceKey &&
            path.basename(path.dirname(root)) === '.soduwork-drafts')
          entry.source.deliveryWorkspaceKey = row.deliveryWorkspaceKey;
        if (Number.isSafeInteger(owner.userMessageIndex) && owner.userMessageIndex >= 0)
          entry.source.userMessageIndex = owner.userMessageIndex;
      }
      const recorded = records.get(relative);
      if (recorded && versions.same(recorded.stamp, entry.stamp)) {
        if (recorded.metadata.rejectedPluginRevision) entry.metadata.rejectedPluginRevision = recorded.metadata.rejectedPluginRevision;
        if (recorded.metadata.pendingPluginCheck) entry.metadata.pendingPluginCheck = recorded.metadata.pendingPluginCheck;
        const { piTurnReceipt } = require('./artifact-versions.cjs');
        const replay = piTurnReceipt(entry.source), saved = piTurnReceipt(recorded.source);
        if (!entry.source?.turnId || replay?.replay && saved && !saved.replay &&
            replay.sessionId === saved.sessionId && replay.index === saved.index) entry.source = recorded.source;
        // A verified manifest may correct a name-based guess from this same
        // passive turn. Strong or unclassified historical evidence stays pinned.
        const declaredInTurn = manifestPrimary?.has(relative) && entry.metadata.primary && matchesTurn &&
          recorded.inferredEvidenceTurnId === journal.turnId &&
          (!recorded.source?.turnId || recorded.source.turnId === journal.turnId);
        if (versions.recordedEvidence(recorded.metadata) && !declaredInTurn) {
          const proven = entry.metadata.processEvidence && !inferred;
          inferredEvidenceTurnId = proven ? undefined : recorded.inferredEvidenceTurnId;
          entry.metadata.processEvidence = true;
          entry.metadata.primary = false;
        }
      }
      if (inferredEvidenceTurnId) entry.inferredEvidenceTurnId = inferredEvidenceTurnId;
      records.set(relative, entry);
    }
  }
  if (!records.size && !window) return null;
  for (const [relative, revision] of rejectedPlugins || []) {
    const row = records.get(relative);
    if (row) records.set(relative, { ...row, metadata: { ...row.metadata, rejectedPluginRevision: revision } });
  }
  for (const [relative, pendingPluginCheck] of pendingPlugins || []) {
    const row = records.get(relative);
    if (row) records.set(relative, { ...row, metadata: { ...row.metadata, pendingPluginCheck } });
  }
  const all = [...records.values()];
  return { version: 1, packageRecordedUntil: Math.max(window?.end || 0, packageUntil),
    packageTurnId: (completeJournal && journal.turnId) || prior?.packageTurnId || '', root, items: all.filter(entry => deliverable(entry.metadata.relative) || namedOutput(entry.metadata)),
    resources: all.filter(entry => !deliverable(entry.metadata.relative) && !namedOutput(entry.metadata)),
    recordedUntil: Math.max(window?.end || 0, prior?.recordedUntil || 0), turnId: journal?.turnId || prior?.turnId || '' };
}

// The ordinary and archived inventories can hold different receipts for the same
// relative name. Select all competitors before applying the normal precedence.
function artifactIndex(rows) {
  const byId = new Map(), byName = new Map();
  for (const row of rows || []) {
    const { artifactId, relative } = row.metadata || {};
    if (!artifactId || !relative) continue;
    if (!byId.has(artifactId)) byId.set(artifactId, new Set());
    byId.get(artifactId).add(relative);
    if (!byName.has(relative)) byName.set(relative, []);
    byName.get(relative).push(row);
  }
  return { names: id => byId.get(id) || [], rows: names => [...names].flatMap(name => byName.get(name) || []) };
}

function view(cwd, history, guard, authorize = guard, archivedMedia = []) {
  const byPath = new Map();
  const mediaOrigins = new Map(archivedMedia), relocated = new Map();
  const cards = new Map(), receipts = new Map([...mediaOrigins].map(([name, row]) => [name, row.stamp]));
  for (const row of [...(history?.items || []), ...(history?.resources || [])]) {
    if (row.archiveOnly) continue;
    if (eligible(row.metadata?.relative, true, namedOutput(row.metadata))) receipts.set(row.metadata.relative, row.stamp);
    const relative = row.metadata?.relative;
    const origin = mediaOrigins.get(relative);
    if (origin && origin.root !== history.root && versions.same(origin.stamp, row.stamp)) {
      const file = path.resolve(origin.root, relative);
      relocated.set(file, origin.root);
      byPath.set(file, row);
    }
    if (!eligible(relative, false, namedOutput(row.metadata))) continue;
    byPath.set(path.resolve(cwd, row.metadata.relative), row);
    byPath.set(path.resolve(history.root, row.metadata.relative), row);
  }
  function matches(target, stat) {
    const record = byPath.get(target);
    if (!record) return false;
    try { if (realpath(cwd) !== history.root) return false; } catch (_) { return false; }
    const current = stable(relocated.get(target) || history.root, record.metadata.relative, namedOutput(record.metadata));
    return Boolean(current && versions.same(record.stamp, versions.stamp(current)) &&
      (!stat || versions.same(record.stamp, versions.stamp(stat))));
  }
  const verified = new Map();
  async function prepare(target, fallback) {
    guard();
    // Route a missing archive receipt to the workspace in the same pass.
    // A failed hash check on a matching receipt must never fall through.
    if (!matches(target)) return fallback ? fallback(target) : false;
    const entry = byPath.get(target);
    if (!entry.receiptHash) return true;
    if (!verified.has(entry)) verified.set(entry, (async () => {
      let fd;
      try {
        fd = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        if (!matches(target, await fd.stat({ bigint: true }))) return false;
        const hash = require('node:crypto').createHash('sha256');
        for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
        return hash.digest('hex') === entry.receiptHash && matches(target, await fd.stat({ bigint: true }));
      } catch { return false; }
      finally { await fd?.close().catch(() => {}); }
    })());
    const ok = await verified.get(entry);
    guard();
    if (ok) verified.set(entry, true); else verified.delete(entry);
    return ok && matches(target);
  }
  function checkedFile(root, row, verifiedFiles) {
    const target = path.resolve(root, row.metadata.relative), record = byPath.get(target);
    if (root !== history.root || !record || !versions.same(record.stamp, row.stamp)) return false;
    if (versions.same(verifiedFiles?.get(target), row.stamp)) return true;
    const stat = stable(root, row.metadata.relative, namedOutput(record.metadata));
    if (!stat || !versions.same(row.stamp, versions.stamp(stat))) return false;
    verifiedFiles?.set(target, row.stamp);
    return true;
  }
  function snapshot(inputs = history, verifiedFiles) {
    guard();
    const items = versions.restore(cwd, inputs, [], (root, row) => checkedFile(root, row, verifiedFiles))
      .map(item => ({ ...item, primary: item.historicalPrimary, pluginDraft: false }));
    const candidates = items.filter(item => cards.get(item.relative)).map(item => {
      const card = cards.get(item.relative);
      Object.assign(item, card, { pluginRevisionAt: card.pluginRevisionAt || item.at, pluginSuperseded: false });
      const rejected = versions.rejectedPlugin(item);
      if (rejected) item.pluginValidation = rejected;
      else if (card.pluginValidation.state === 'ready' && !matchesPlugin(item))
        item.pluginValidation = { ...card.pluginValidation, state: 'invalid', diagnostic: { message: '随包文件已改变，请重新生成' } };
      return item;
    });
    const selected = new Set(drafts.mergePluginCandidates(candidates));
    for (const item of candidates) {
      if (!selected.has(item)) item.pluginDraft = false;
      else if (!item.pluginKey && item.pluginIdentity?.includes(item.path.toLowerCase()))
        item.pluginIdentity = 'draft-file:' + item.artifactId;
    }
    require('./draft-page-preview.cjs').annotate(items, selected);
    const delivery = { schemaVersion: 1, source: 'history', items: items.filter(item => item.primary && !item.processEvidence) };
    return { got: { files: [], delivery }, items, delivery };
  }
  // Only share inspection for identical candidates in this immutable receipt
  // set. Each caller still authorizes and builds its own gallery snapshot.
  const inspections = new Map();
  async function snapshotAsync(verifiedFiles, historyFirst = false) {
    await authorize();
    const initial = snapshot(history, verifiedFiles);
    const candidates = initial.items.filter(item => (drafts.SKILL_ARCHIVE.test(item.relative) || packages.candidate(item.relative)) && !cards.has(item.relative));
    if (!candidates.length) return initial;
    const key = JSON.stringify(candidates.map(item => item.relative));
    let pending = inspections.get(key);
    if (!pending) {
      pending = inspectPackages(candidates).finally(() => inspections.delete(key));
      inspections.set(key, pending);
    }
    if (historyFirst) {
      // The follow-up call joins this work, or retries if the reader expired.
      void pending.catch(() => {});
      return { ...initial, pendingPackages: true };
    }
    await pending;
    return snapshot(history, verifiedFiles);
  }
  async function inspectPackages(candidates) {
    const files = [];
    for (const item of candidates) {
      if (byPath.get(item.path)?.receiptHash && !await prepare(item.path)) continue;
      files.push({ relative: item.relative, stamp: item.historicalVersion, pendingPluginCheck: item.pendingPluginCheck });
    }
    if (!files.length) return;
    const skillRuntimeEntry = require('./skill-frontmatter').runtimeEntry(undefined, true);
    const checked = new Map();
    // Limit each worker request to a few packages and their recorded resources.
    // A busy worker must not hide unrelated files when the chat is reopened.
    for (let i = 0; i < files.length; i += 8) {
      const batch = files.slice(i, i + 8);
      let inspected;
      try {
        inspected = await require('../app-resource-cache.cjs').request({ action: 'history-package-cards', root: history.root,
          files: batch, receipts: packageReceipts(batch), mediaOrigins:[...mediaOrigins], skillRuntimeEntry });
      } catch (_) { continue; }
      guard();
      for (const file of batch) checked.set(file.relative, null);
      for (const card of inspected) checked.set(card.relative, card);
    }
    await authorize();
    for (const [name, card] of checked) cards.set(name, card);
  }
  function readSkill(item) {
    guard();
    const record = byPath.get(item.path);
    if (!record || record.metadata.artifactId !== item.artifactId || record.receiptHash && verified.get(record) !== true || !matches(item.path)) throw Error('技能包已改变');
    return require('./device-history-skills.cjs').read(history.root, record.metadata.relative, record.stamp);
  }
  function packageReceipts(files) {
    const manifests = files.map(file => file.relative).filter(packages.candidate);
    if (!manifests.length) return [];
    const dirs = manifests.filter(name => !drafts.ARCHIVE.test(name)).map(name => path.posix.dirname(name));
    return [...receipts].filter(([name]) => {
      const record = byPath.get(path.join(history.root, name));
      if (record?.receiptHash && verified.get(record) !== true) return false;
      return manifests.includes(name) || packages.BASELINE.test(name) || dirs.some(dir => {
        const relative = path.posix.relative(dir, name);
        return !relative.startsWith('../') && packages.resource(relative);
      });
    });
  }
  function matchesPlugin(item) {
    const entry = byPath.get(item.path);
    if (!matches(item.path) || entry?.receiptHash && verified.get(entry) !== true) return false;
    return (cards.get(item.relative)?.dependencies || []).every(name => {
      const stat = stable(mediaOrigins.get(name)?.root || history.root, name);
      return stat && versions.same(receipts.get(name), versions.stamp(stat));
    });
  }
  async function readPlugin(item, profile) {
    guard();
    if (!packages.candidate(item.relative) || !matchesPlugin(item) || byPath.get(item.path)?.metadata.artifactId !== item.artifactId)
      throw Error('插件成果已改变');
    return require('../app-resource-cache.cjs').request({ action: 'read-history-package', root: history.root, profile,
      relative: item.relative, receipts: packageReceipts([item]), mediaOrigins:[...mediaOrigins], skillRuntimeEntry: require('./skill-frontmatter').runtimeEntry(undefined, true) });
  }
  function mediaSource(draft, name) {
    guard();
    if (!matches(draft.path)) return;
    const relative = path.posix.join(path.posix.dirname(draft.relative), name);
    const origin = mediaOrigins.get(relative);
    if (!origin) return;
    const file = path.resolve(origin.root, relative);
    if (relocated.has(file) && matches(file)) return {root:origin.root, file};
  }
  const retainedItems = new Set(history?.items);
  let index;
  // The image action distinguishes a missing receipt from an existing unsupported MIME type.
  const artifactNames = id => (index ||= artifactIndex(history?.items)).names(id);
  const namedSnapshot = names => snapshot({ ...history, items: (index ||= artifactIndex(history?.items)).rows(names) });
  const indexedImage = id => namedSnapshot(artifactNames(id)).items.find(item => item.artifactId === id);
  // Export only the files in this reader's receipt set. The packaging worker
  // rechecks the opened descriptor and any recorded digest before using bytes.
  function packageFiles() {
    guard();
    return [...byPath].filter(([file, row]) => file === path.join(relocated.get(file) || history.root, row.metadata.relative))
      .map(([file, row]) => ({ relative: row.metadata.relative, root: relocated.get(file) || history.root,
        stamp: row.stamp, sha256: row.receiptHash, recordedStamp: true }));
  }
  function missingOutputs(items) {
    guard();
    const present = new Set(items.map(item => item.originalArtifactId || item.artifactId));
    return (history?.items || []).map(row => row.metadata).filter(file => file?.primary !== false &&
      eligible(file.relative, false, namedOutput(file)) && !present.has(file.artifactId))
      .map(file => ({ artifactId: file.artifactId, name: path.basename(file.relative) }));
  }
  return { prepare, mediaSource, packageFiles, missingOutputs, contains(target) { guard(); return matches(target); },
    verify(target, stat) {
      guard();
      const entry = byPath.get(target);
      return matches(target, stat) && (!entry.receiptHash || verified.get(entry) === true);
    }, snapshot: verifiedFiles => snapshot(history, verifiedFiles),
    snapshotRows: items => snapshot({ ...history, items: items.filter(item => retainedItems.has(item)) }),
    artifactNames, namedSnapshot, indexedImage,
    async findImage(id) { await authorize(); return indexedImage(id); },
    snapshotAsync, readSkill, readPlugin, verifyPlugin(item) { guard(); return matchesPlugin(item); }, authorize };
}

function archivedView(profile, id, cwd, history, guard, authorize) {
  const original = view(cwd, history, guard, authorize);
  const saved = require('./device-artifact-archive.cjs').projection(profile, id, history);
  if (!saved?.items.length) return original;
  const archived = view(saved.root, saved, guard, authorize, saved.mediaOrigins);
  const fallbackNames = new Set(history.items.filter(row => row.archiveOnly).map(row => row.metadata.relative));
  function combine(live, copy) {
    // A larger or unavailable replacement may have kept the prior archived
    // revision. Prefer the newer original only while its own receipt verifies.
    const liveReplacements = new Set(live.items.filter(row => fallbackNames.has(row.relative)).map(row => row.relative));
    const archivedItems = copy.items.filter(row => !liveReplacements.has(row.relative));
    const present = new Set(archivedItems.map(row => row.relative));
    const items = [...archivedItems, ...live.items.filter(row => !present.has(row.relative))];
    const delivery = { ...copy.delivery, items: items.filter(row => row.primary && !row.processEvidence) };
    return { ...copy, items, delivery, got: { ...copy.got, delivery }, ...(live.pendingPackages ? { pendingPackages: true } : {}) };
  }
  const owner = item => archived.verify(item.path) ? archived : original;
  function indexedImage(artifactId) {
    const names = original.artifactNames(artifactId);
    const copy = archived.namedSnapshot(names);
    // A unique, available archive receipt wins unless a newer live replacement
    // can take precedence. Avoid a second workspace scan in the common case.
    if (names.size === 1 && copy.items.length === 1 && !fallbackNames.has(copy.items[0].relative) &&
        copy.items[0].artifactId === artifactId) return copy.items[0];
    return combine(original.namedSnapshot(names), copy).items.find(item => item.artifactId === artifactId);
  }
  return { authorize, indexedImage,
    async findImage(id) { await authorize(); return indexedImage(id); },
    missingOutputs: items => original.missingOutputs(items),
    packageFiles: item => owner(item).packageFiles(item),
    mediaSource: (draft, name) => owner(draft).mediaSource(draft, name),
    contains: file => archived.contains(file) || original.contains(file),
    prepare: file => archived.prepare(file, original.prepare),
    verify: (file, stat) => archived.verify(file, stat) || original.verify(file, stat),
    snapshot() {
      const copy = archived.snapshot();
      return copy.items.length === history.items.length ? copy : combine(original.snapshot(), copy);
    },
    async snapshotAsync(verifiedFiles, historyFirst) {
      const copy = await archived.snapshotAsync(verifiedFiles, historyFirst);
      return copy.items.length === history.items.length ? copy : combine(await original.snapshotAsync(verifiedFiles, historyFirst), copy);
    },
    readSkill: item => owner(item).readSkill(item),
    readPlugin: (item, profile) => owner(item).readPlugin(item, profile),
    verifyPlugin: item => owner(item).verifyPlugin(item) };
}

function raster(root, name, stat) {
  if (stat.size < 24n || stat.size > 20n * 1024n * 1024n) return false;
  let fd;
  try {
    fd = fs.openSync(path.join(root, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!versions.same(versions.stamp(stat), versions.stamp(fs.fstatSync(fd, { bigint: true })))) return false;
    const header = Buffer.alloc(32), length = fs.readSync(fd, header, 0, header.length, 0);
    return require('./screenshot-evidence').raster(header.subarray(0, length), path.extname(name).toLowerCase());
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
module.exports = { capture, view, archivedView, eligible, stable, during, epoch, raster, isScratchDirectory, allocation, matchesJournalRoot };
