'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const { portablePath, MAX_FILES } = require('./portable-workspace');
const { same, stamp, recordedEvidence } = require('./runtime-artifacts.cjs');
const storage = () => require('./device-artifact-archive.cjs');
const screenshots = require('./screenshot-evidence');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const frozenManifest = /(?:^|\/)(?:soduwork-plugin-draft|plugin)\.json$/i;

function versionId(turnId, relative, sha256) {
  return digest(JSON.stringify([turnId, relative, sha256]));
}

function piTurnReceipt(source) {
  if (source?.adapterId !== 'pi' || !source.sessionId || typeof source.turnId !== 'string' || !source.turnId ||
      !Number.isSafeInteger(source.userMessageIndex) || source.userMessageIndex < 0 ||
      /^(?:legacy|pi)-archive:/.test(source.turnId)) return null;
  const replay = source.turnId.startsWith('pi-history:' + source.sessionId + ':');
  if (!replay && source.turnId.startsWith('pi-history:')) return null;
  return { sessionId: source.sessionId, index: source.userMessageIndex, replay };
}

function unassignedTurn(row) {
  const prefix = row.source.adapterId === 'pi' ? 'pi-archive:' : 'legacy-archive:';
  return prefix + digest(JSON.stringify([row.source.sessionId, row.metadata.relative, row.stamp]));
}

// These references can only select from the host's committed inventory.
function dependencies(name, bytes) {
  if (bytes.length > 4 * 1024 * 1024) return [];
  const ext = path.posix.extname(name).toLowerCase();
  let refs;
  if (/^\.(?:html?|css|m?js|svg|md|markdown)$/.test(ext)) {
    const { dependencyText, references } = require('./delivery-package');
    try { refs = references(dependencyText(bytes, name), ext, false, true); } catch (_) { return []; }
  } else if (require('./device-history-plugins.cjs').candidate(name) && ext === '.json') {
    try {
      const parsed = JSON.parse(bytes.toString('utf8'));
      refs = [...(parsed.resources || []).filter(row => typeof row?.path === 'string' && !Object.hasOwn(row, 'content')).map(row => row.path),
        ...Object.keys(require('../../core/plugin-shared-media.cjs').normalize(parsed.sharedMedia))];
      const editRoot = /^(jiyong-development\/[^/]+)\//.exec(name)?.[1];
      if (editRoot && parsed.template === 'app')
        refs.push(path.posix.relative(path.posix.dirname(name), editRoot + '/baseline.json'));
    } catch (_) { return []; }
  } else return [];
  const result = new Map();
  for (const ref of refs) {
    const url = typeof ref === 'string' ? ref : ref?.url;
    if (typeof url !== 'string') continue;
    let token;
    try { token = decodeURIComponent(url.split(/[?#]/)[0]); } catch (_) { continue; }
    if (!token || token.length > 500 || token.includes('\\')) continue;
    const value = typeof ref === 'string' ? token : { ...ref, url: token };
    result.set(JSON.stringify(value), value);
    if (result.size >= 4000) break;
  }
  return [...result.values()];
}

// Filesystem case and Unicode rules depend on the source volume. A spelling
// from a document can select an existing receipt only if the source filesystem
// resolves it to that exact regular file without links in either path.
function dependencyLookup(root, byName) {
  const byStamp = new Map();
  for (const row of byName.values()) {
    const key = row.stamp.join(':');
    if (!byStamp.has(key)) byStamp.set(key, []);
    byStamp.get(key).push(row);
  }
  const resolved = new Map(byName);
  return relative => {
    if (resolved.has(relative)) return resolved.get(relative);
    resolved.set(relative, undefined);
    try {
      const requested = path.join(root, portablePath(relative));
      assertNoLinks(root, requested);
      const stat = fs.lstatSync(requested, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) return undefined;
      for (const row of byStamp.get(stamp(stat).join(':')) || []) {
        const original = path.join(root, portablePath(row.metadata.relative));
        assertNoLinks(root, original);
        const recorded = fs.lstatSync(original, { bigint: true });
        if (!recorded.isFile() || recorded.nlink !== 1n || !same(stamp(recorded), row.stamp)) continue;
        if (stat.ino === 0n && fs.realpathSync.native(requested) !== fs.realpathSync.native(original)) continue;
        resolved.set(relative, row);
        return row;
      }
    } catch (_) { /* A missing or changed source cannot authorize a new spelling. */ }
    return undefined;
  };
}

// Resolve URLs against the spelling used by the referring document, including its archived aliases.
function dependencyNodes(webRoot, requested, documentDir, refs) {
  if (/\.html?$/i.test(requested)) documentDir = path.posix.dirname(requested);
  const { dependencyTarget } = require('./delivery-package');
  return refs.filter(ref => typeof ref === 'string' || typeof ref?.url === 'string').map(ref => {
    const target = dependencyTarget(webRoot, requested, ref, documentDir);
    return { target, documentDir: ref.worker ? path.posix.dirname(target) : documentDir };
  });
}

// The archive receipt, not a filename supplied by the model, identifies the bytes.
// Keep each completed turn's first committed version when a later capture retries.
function record(archive, prior, history, dependencyRows) {
  const versions = [...(prior?.versions || [])];
  const turnPath = (turnId, relative) => JSON.stringify([turnId, relative]);
  const indices = new Map(versions.map((row, index) => [turnPath(row.turnId, row.relative), index]));
  const aliasOwners = new Map(), aliasCounts = new Map();
  for (const row of versions) {
    for (const alias of row.aliases || []) aliasOwners.set(turnPath(row.turnId, alias), row.relative);
    aliasCounts.set(row.turnId, (aliasCounts.get(row.turnId) || 0) + (row.aliases?.length || 0));
  }
  let metadataChanged = false;
  const committed = new Map(archive.files.map(file => [file.relative, file]));
  const newDeliveries = [], identifiedDeliveries = new Map();
  const candidates = dependencyRows || [...(history.items || []), ...(history.resources || [])].filter(row => row.source?.turnId);
  const byName = new Map(candidates
    .filter(row => !row.archiveOnly && !row.source?.pendingTurn &&
      same(row.stamp, committed.get(row.metadata.relative)?.sourceStamp)).map(row => [row.metadata.relative, row]));
  function add(rows, resource, owner) {
    for (const row of rows || []) {
      const source = owner || row.source, turnId = source?.turnId, relative = row.metadata.relative;
      if (!turnId || source.pendingTurn || row.source?.pendingTurn || row.archiveOnly) continue;
      const file = committed.get(relative), key = turnPath(turnId, relative);
      if (!file || indices.has(key) || !same(file.sourceStamp, row.stamp)) continue;
      indices.set(key, versions.length);
      const evidence = recordedEvidence(row.metadata);
      if (!resource && !evidence && !source.workingNote)
        newDeliveries.push({ relative, source, handoffFiles: row.metadata.handoffFiles });
      if (!resource && !dependencyRows && row.source?.sessionId)
        identifiedDeliveries.set(unassignedTurn(row), source);
      versions.push({ turnId, relative, versionId: versionId(turnId, relative, file.sha256),
        generation: file.generation || archive.generation, sha256: file.sha256, stamp: file.stamp,
        ...(file.sharedMedia ? { sharedMedia:true } : {}),
        metadata: row.metadata, source, resource, aliases: [],
        ...(evidence || source.workingNote ? { deliveryDependency: false } : {}) });
    }
  }
  add(history.items, false);
  add(history.resources, true);
  // A changed website can still depend on previously committed assets. Use only
  // this session's verified resources and freeze them beside its new entry.
  const lookup = newDeliveries.length && dependencyLookup(history.root, byName);
  for (const { relative, source, handoffFiles } of newDeliveries) {
    const webRoot = path.posix.dirname(relative), pending = [{ canonical: relative, requested: relative, documentDir: webRoot }];
    const queued = new Set([JSON.stringify([relative, webRoot])]);
    while (pending.length) {
      const node = pending.pop();
      // Manifest members are workspace relative; embedded URLs resolve against the requested spelling.
      const targets = dependencyNodes(webRoot, node.requested, node.documentDir, committed.get(node.canonical)?.dependencies || []);
      if (node.canonical === relative && Array.isArray(handoffFiles)) targets.push(...handoffFiles.map(target => ({ target, documentDir: webRoot })));
      for (const { target, documentDir } of targets) {
        const row = lookup(target);
        if (!row || row.source.sessionId !== source.sessionId) continue;
        add([row], true, source);
        const canonical = row.metadata.relative, turnId = source.turnId;
        // A verified document may actually embed a capture (e.g. an image in a report).
        // Include that dependency in its working copy, while retaining the image's evidence role.
        if ((recordedEvidence(row.metadata) || row.source.workingNote) && !screenshots.isReserved(canonical)) {
          const i = indices.get(turnPath(turnId, canonical)), version = versions[i];
          if (version && version.sha256 === committed.get(canonical)?.sha256 && !version.deliveryDependency) {
            versions[i] = { ...version, deliveryDependency: true };
            metadataChanged = true;
          }
        }
        const alias = turnPath(turnId, target);
        if (target !== canonical && !indices.has(alias) && !aliasOwners.has(alias)) {
          const index = indices.get(turnPath(turnId, canonical)), version = versions[index];
          const count = aliasCounts.get(turnId) || 0;
          if (!version || version.sha256 !== committed.get(canonical)?.sha256 || count >= MAX_FILES) continue;
          versions[index] = { ...version, aliases: [...(version.aliases || []), target] };
          aliasOwners.set(alias, canonical);
          aliasCounts.set(turnId, count + 1);
          metadataChanged = true;
        }
        const visit = JSON.stringify([target, documentDir]);
        if (!queued.has(visit) && queued.size < MAX_FILES) {
          queued.add(visit);
          pending.push({ canonical, requested: target, documentDir });
        }
      }
    }
  }
  // Native evidence can identify the owner after the original directory is
  // gone. Retain the dependency proofs already frozen with those exact bytes.
  for (const file of prior?.versions || []) {
    const source = identifiedDeliveries.get(file.turnId);
    if (!source || !file.resource) continue;
    const key = turnPath(source.turnId, file.relative);
    if (indices.has(key) || aliasOwners.has(key)) continue;
    const aliases = (file.aliases || []).filter(name => {
      const alias = turnPath(source.turnId, name), count = aliasCounts.get(source.turnId) || 0;
      if (count >= MAX_FILES || indices.has(alias) || aliasOwners.has(alias)) return false;
      aliasOwners.set(alias, file.relative); aliasCounts.set(source.turnId, count + 1);
      return true;
    });
    indices.set(key, versions.length);
    versions.push({ ...file, source, turnId: source.turnId, versionId: versionId(source.turnId, file.relative, file.sha256), aliases });
  }
  if (versions.length) archive.versions = versions;
  return metadataChanged || versions.length !== (prior?.versions?.length || 0);
}

// A hidden Pi retry can finish by editing just the assets of a backed-up
// page. Attach the unchanged entry only when both complete dependency sets
// and the interrupted write fall inside the same, unambiguous user turn.
function retryPageOwner(id, history, snapshot, page, receipts) {
  const { archive, turnId } = history, messages = snapshot.messages;
  if (history.archivePending || archive.omitted || archive.pendingFiles?.length || !turnId ||
      turnId !== history.packageTurnId || history.items.length !== 1 || page.archiveOnly ||
      page.metadata.kind !== 'website' || page.metadata.pluginRelativePath || page.metadata.handoffFiles?.length ||
      page.source?.adapterId !== 'pi' || page.source.sessionId !== id || page.source.turnId || page.source.pendingTurn ||
      snapshot.taskId || snapshot.history?.truncated || snapshot.history?.messageStart || snapshot.historyRecovery?.incomplete ||
      !Array.isArray(messages) || messages[0]?.role !== 'user' || messages.some((m, i) => i > 0 && m.role === 'user')) return;
  const end = messages.at(-1), interrupted = messages.find(m => m.role === 'assistant' && m.stopReason === 'aborted');
  if (!interrupted || end.role !== 'assistant' || end.stopReason !== 'stop' || end.done === false) return;

  const versions = archive.versions || [], pages = versions.filter(v => !v.resource);
  const original = pages[0], file = receipts.get(page.metadata.relative);
  // The backup ID includes the original inode and both source timestamps.
  if (pages.length !== 1 || !file || file.generation && file.generation !== archive.generation ||
      !same(page.stamp, file.sourceStamp) || original.turnId !== unassignedTurn(page) ||
      original.relative !== file.relative || original.metadata.artifactId !== page.metadata.artifactId ||
      original.sha256 !== file.sha256 || original.metadata.at !== page.metadata.at || original.generation === archive.generation ||
      versions.some(v => v.source?.sessionId !== id || v.source.adapterId !== 'pi' || v.source.turnId !== v.turnId ||
        v.source.pendingTurn || v.source.failedTurn || v.source.requirementTurn || v.source.workingNote || v.supersededBy || v.aliases?.length)) return;
  const copiedAt = Number(original.stamp?.[3]) / 1e6;
  if (!(messages[0].sentAt > 0 && messages[0].sentAt <= page.metadata.at && page.metadata.at <= interrupted.completedAt &&
      interrupted.completedAt <= copiedAt && copiedAt < end.completedAt && end.completedAt <= Number(file.stamp?.[3]) / 1e6)) return;

  const earlier = new Map(versions.filter(v => v.resource && v.turnId === original.turnId).map(v => [v.relative, v]));
  const final = versions.filter(v => v.resource && v.turnId === turnId);
  if (!final.length || earlier.size !== final.length || versions.length !== 1 + 2 * final.length ||
      receipts.size !== 1 + final.length) return;
  for (const resource of final) {
    const previous = earlier.get(resource.relative), receipt = receipts.get(resource.relative);
    if (!previous || !receipt || receipt.generation && receipt.generation !== archive.generation ||
        previous.generation !== original.generation || previous.sha256 === resource.sha256 ||
        resource.generation !== archive.generation || !same(resource.stamp, receipt.stamp) || resource.sha256 !== receipt.sha256 ||
        !resource.source.completedTurn || piTurnReceipt(resource.source)?.index !== 0 ||
        !(copiedAt < resource.metadata.at && resource.metadata.at <= end.completedAt)) return;
    earlier.delete(resource.relative);
  }
  return { ...page.source, turnId, userMessageIndex: 0 };
}

// Older backups can have authenticated bytes without a recorded turn. Pin a
// lone primary output, and previously supported Pi pages, under a stable ID.
// Use only the archived generation for both the entry and its dependencies.
async function pinLegacyDeliveries(profile, id, history, guard, snapshot) {
  const archive = history?.archive;
  if (!archive?.files?.length || history.transferId) return history;
  const receipts = new Map(archive.files.map(file => [file.relative, file]));
  const signature = (name, hash, at) => JSON.stringify([name, hash, at]);
  const pinned = new Set((archive.versions || []).filter(file => !file.resource)
    .map(file => signature(file.relative, file.sha256, file.metadata.at)));
  const primary = (history.items || []).filter(row => row.metadata.primary !== false && !recordedEvidence(row.metadata) &&
    !row.metadata.previewOf && row.metadata.role !== 'supporting');
  const single = primary.length === 1 && !primary[0].metadata.pluginDraft && primary[0];
  const candidates = (history.items || []).filter(row => {
    const file = receipts.get(row.metadata.relative);
    return (row === single || row.metadata.kind === 'website' && row.source?.adapterId === 'pi') && row.source?.sessionId === id &&
      !row.source.turnId && !row.source.pendingTurn && file && same(row.stamp, file.sourceStamp) &&
      !pinned.has(signature(file.relative, file.sha256, row.metadata.at));
  });
  const retry = !candidates.length && single && snapshot && retryPageOwner(id, history, snapshot, single, receipts);
  if (retry) candidates.push(single);
  if (!candidates.length) return history;
  const root = storage().location(profile, id, archive);
  if (!root) return history;
  const copies = new Map(), files = [];
  for (const row of [...history.items, ...(history.resources || [])]) {
    const file = receipts.get(row.metadata.relative);
    if (row.source?.sessionId !== id || !file || !same(row.stamp, file.sourceStamp)) continue;
    let refs = file.dependencies;
    if (!refs && row.metadata.size <= 4 * 1024 * 1024 && /\.(?:html?|css|m?js|svg|md|markdown)$/i.test(file.relative)) {
      guard();
      let bytes;
      try { bytes = await storage().readVersion(root, file.relative, file.stamp); }
      catch (_) { /* A missing, unreadable or relinked backup cannot supply a preview. */ }
      if (!bytes || digest(bytes) !== file.sha256) continue;
      refs = dependencies(file.relative, bytes);
    }
    copies.set(file.relative, { ...row, archiveOnly: false, stamp: file.stamp });
    files.push({ ...file, sourceStamp: file.stamp, dependencies: refs });
  }
  guard();
  if (retry && copies.size !== receipts.size) return history;
  const items = candidates.flatMap(row => {
    const copy = copies.get(row.metadata.relative);
    if (!copy) return [];
    return [{ ...copy, source: retry || { ...row.source, turnId: unassignedTurn(row) } }];
  });
  const saved = { ...archive, files };
  // A retry already owns its complete resource set. Never import an earlier
  // dependency or modify a previously issued resource receipt.
  if (!record(saved, archive, { root, items }, retry ? [] : [...copies.values()])) return history;
  return { ...history, archive: { ...archive, versions: saved.versions } };
}

// Old passive Pi refreshes could freeze a successful write before the turn's
// later shell appends. Repair only a host-archived final receipt, with native
// evidence and archive timestamps proving the earlier copy was intermediate.
// Keep issued version IDs readable; ordinary record() remains immutable.
async function repairEarlyPiVersions(profile, id, history, journal, guard) {
  const archive = history?.archive;
  if (!archive?.versions?.length || history.transferId ||
      !require('./file-change-journal').matchesRoot(history.root, journal?.cwd) ||
      !Array.isArray(journal.piCompletedWrites)) return history;
  const receipts = new Map((archive.files || []).map(file => [file.relative, file]));
  const records = [...(history.items || []), ...(history.resources || [])].filter(row => !row.archiveOnly);
  let current = [...archive.versions], changed = false;
  const milliseconds = value => Number(value?.[3]) / 1e6;
  for (const native of journal.piCompletedWrites) {
    if (!native.turnId || !Number.isSafeInteger(native.userMessageIndex) || native.userMessageIndex < 0 ||
        !(native.startedAt > 0 && native.writeAt >= native.startedAt && native.completedAt >= native.writeAt &&
          native.completedAt <= Date.now())) continue;
    const row = records.find(row => row.metadata.kind === 'website' && row.metadata.relative === native.relative &&
      row.source?.sessionId === id && row.source.adapterId === 'pi' && row.source.turnId === native.turnId &&
      row.source.userMessageIndex === native.userMessageIndex);
    const file = row && receipts.get(native.relative);
    const old = current.find(version => !version.supersededBy && !version.source?.completedTurn &&
      version.metadata.kind === 'website' && version.relative === native.relative && version.turnId === native.turnId &&
      version.source?.sessionId === id && version.source.adapterId === 'pi' &&
      version.source.userMessageIndex === native.userMessageIndex && version.sha256 === native.sha256 &&
      version.versionId === versionId(version.turnId, version.relative, version.sha256));
    if (!old || !file || file.sha256 === old.sha256 || !same(row.stamp, file.sourceStamp) ||
        !(milliseconds(old.stamp) >= native.writeAt && milliseconds(old.stamp) < native.completedAt &&
          milliseconds(file.stamp) >= native.completedAt && milliseconds(file.sourceStamp) >= native.startedAt &&
          milliseconds(file.sourceStamp) <= native.completedAt)) continue;
    guard();
    let oldBytes, finalBytes;
    try {
      const original = await proof(profile, id, old);
      oldBytes = await storage().readVersion(original.root, old.relative, original.stamp);
      const root = storage().location(profile, id, { version: 1, generation: file.generation || archive.generation });
      const finalStamp = await storage().restoredStamp(profile, root, file, row.metadata.size);
      if (finalStamp) finalBytes = await storage().readVersion(root, file.relative, finalStamp);
    } catch (_) { guard(); continue; }
    guard();
    if (!oldBytes || digest(oldBytes) !== old.sha256 || !finalBytes || digest(finalBytes) !== file.sha256) continue;
    const replacement = { ...archive, versions: undefined };
    // Freeze the corrected page with only dependencies from the verified final
    // inventory; never use a same-named file found in the current workspace.
    record(replacement, undefined, { root: history.root, items: [{ ...row,
      source: { ...row.source, completedTurn: true } }], resources: [] }, records);
    const repaired = replacement.versions || [];
    const page = repaired.find(version => version.relative === old.relative && version.turnId === old.turnId);
    if (!page) continue;
    const additions = [], replacements = new Map();
    let conflict = false;
    for (const version of repaired) {
      const previous = current.find(item => !item.supersededBy && item.turnId === version.turnId && item.relative === version.relative);
      if (previous?.sha256 === version.sha256) continue;
      // A dependency already sealed after completion cannot be rewritten by a
      // page repair. Missing that proof leaves the original version untouched.
      if (previous && (previous.source?.completedTurn || milliseconds(previous.stamp) >= native.completedAt)) {
        conflict = true;
        break;
      }
      const next = { ...version, repairId: page.versionId,
        ...(previous ? { supersedesVersionId: previous.versionId } : {}) };
      additions.push(next);
      if (previous) replacements.set(previous, next.versionId);
    }
    if (conflict || !additions.some(version => version.versionId === page.versionId)) continue;
    current = current.map(item => replacements.has(item) ? { ...item, supersededBy: replacements.get(item) } : item);
    current.push(...additions);
    changed = true;
  }
  return changed ? { ...history, archive: { ...archive, versions: current } } : history;
}

function list(archive) {
  return (archive?.versions || []).filter(row => !row.supersededBy && !row.resource && !row.metadata?.previewOf).map(row => ({
    turnId: row.turnId, versionId: row.versionId, relative: row.relative,
    size: row.metadata.size, sha256: row.sha256 }));
}

async function proof(profile, id, version, roots, parents, verifiedFiles) {
  let root = roots?.get(version.generation);
  if (!root) {
    root = storage().location(profile, id, { version: 1, generation: version.generation });
    roots?.set(version.generation, root);
  }
  if (!root || !/^[a-f0-9]{64}$/.test(version.sha256)) throw Error('成果原件无效');
  // The output list may already have verified this private generation's exact file.
  // Other generations and moved backups still need their own filesystem proof.
  if (verifiedFiles) {
    const checked = verifiedFiles.get(path.join(root, portablePath(version.relative)));
    if (same(checked, version.stamp) && checked[2] === String(version.metadata.size))
      return { root, stamp: checked };
  }
  const current = await storage().restoredStamp(profile, root, version, version.metadata.size, parents);
  if (!current) throw Error('成果原件已变化');
  return { root, stamp: current };
}

function mergedReader(groups, guard, authorize) {
  const ids = new Map(groups.flatMap(group => [...group.ids]));
  const owners = groups.map(group => group.reader);
  const rowsByVersion = new Map(), manifests = [];
  for (const group of groups) {
    for (const row of group.items) {
      const name = row.metadata.relative;
      const version = typeof name === 'string' && group.ids.get(path.resolve(group.root, name));
      if (!version) continue;
      const entry = { group, row };
      rowsByVersion.set(version.versionId, entry);
      if (frozenManifest.test(name)) manifests.push(entry);
    }
  }
  function decorate(parts) {
    const items = parts.flatMap(part => part.items).map(item => ({ ...item, ...ids.get(item.path) }));
    const delivery = { schemaVersion: 1, source: 'history', items: items.filter(item => item.primary && !item.processEvidence) };
    return { items, delivery, got: { files: [], delivery } };
  }
  function owner(item) {
    guard();
    const found = owners.find(reader => reader.verify(item.path));
    if (!found) throw Error('成果原件已变化');
    return found;
  }
  return {
    authorize,
    root: groups.length === 1 ? groups[0].root : undefined,
    appPreview(members) {
      const files = new Map();
      for (const group of groups) {
        for (const file of group.proofs) {
          if (!members.has(file.relative)) continue;
          const digest = members.get(file.relative);
          if (!digest || digest === file.sha256) files.set(path.join(file.root, file.relative), file);
        }
      }
      // The frozen manifest and the turn receipt grant access to an embedded
      // resource independently of whether it has a standalone delivery card.
      function verify(target, opened) {
        guard();
        const file = files.get(target);
        if (!file) return false;
        const stat = require('./device-history-artifacts.cjs').stable(file.root, file.relative);
        return Boolean(stat && same(stamp(stat), file.stamp) && (!opened || same(stamp(opened), file.stamp)));
      }
      return { authorize, verify, packageFiles:() => [...files].filter(([target]) => verify(target)).map(([, file]) => file) };
    },
    packageFiles(item) {
      guard();
      const obsolete = item && ids.get(item.path)?.supersededBy;
      return groups.flatMap(group => group.proofs.filter(file =>
        (obsolete ? !file.repairId : !file.supersededBy) && group.reader.verify(path.join(file.root, file.relative))));
    },
    rootFor(item) {
      const target = typeof item === 'string' ? item : item.path;
      return groups.find(group => group.reader.verify(target))?.root;
    },
    // Each underlying reader calls this same guard before examining the file.
    // Repeating it here would rescan the entire device catalog per descriptor.
    verify(target, stat) { return owners.some(reader => reader.verify(target, stat)); },
    hasVersion(id) { return rowsByVersion.has(id); },
    findVersions(versionIds, { imageOnly = false } = {}) {
      const selected = new Set();
      for (const id of versionIds) {
        const entry = rowsByVersion.get(id);
        if (entry) selected.add(entry);
      }
      if (!selected.size) { guard(); return []; }
      // Annotation needs the manifests of this turn to resolve ambiguous loose resources.
      if (!imageOnly) for (const entry of manifests) selected.add(entry);
      const rows = new Map();
      for (const { group, row } of selected) {
        if (!rows.has(group)) rows.set(group, []);
        rows.get(group).push(row);
      }
      return decorate([...rows].map(([group, selectedRows]) => group.reader.snapshotRows(selectedRows))).items;
    },
    snapshot(verifiedFiles) { return decorate(owners.map(reader => reader.snapshot(verifiedFiles))); },
    async snapshotAsync() { await authorize(); return decorate(await Promise.all(owners.map(reader => reader.snapshotAsync()))); },
    readSkill(item) { return owner(item).readSkill(item); },
    readPlugin(item, profile) { return owner(item).readPlugin(item, profile); },
    verifyPlugin(item) { return owner(item).verifyPlugin(item); },
  };
}

async function readers(profile, id, archive, guard, authorize = guard, verifiedFiles) {
  const entries = archive?.versions || [];
  if (!entries.length) return [];
  await authorize();
  if (!fs.lstatSync(profile).isDirectory()) throw Error('成果目录无效');
  profile = fs.realpathSync.native(profile);
  const byTurn = new Map();
  const current = new Map((archive.files || []).map(file => [file.relative, file]));
  function add(version, checked) {
    const { root } = checked;
    const turn = byTurn.get(version.turnId) || { groups: new Map(), userMessageIndex: version.source.userMessageIndex };
    byTurn.set(version.turnId, turn);
    if (version.sharedMedia) {
      (turn.mediaOrigins ||= []).push([version.relative, { root, stamp:checked.stamp }]);
    }
    const group = turn.groups.get(root) || { version: 1, root, items: [], resources: [], ids: new Map(), proofs: [] };
    turn.groups.set(root, group);
    group[version.resource ? 'resources' : 'items'].push({ metadata: version.metadata, source: version.source, stamp: checked.stamp });
    const copy = current.get(version.relative);
    group.ids.set(path.resolve(root, version.relative), { versionId: version.versionId, versionHash: version.sha256,
      ...(copy && copy.sha256 === version.sha256 ? { currentStamps: [copy.sourceStamp, copy.stamp] } : {}),
      piTurnReceipt: piTurnReceipt(version.source),
      ...(version.supersededBy ? { supersededBy: version.supersededBy } : {}) });
    if (!version.metadata.previewOf) group.proofs.push({ relative: version.relative, aliases: version.aliases,
      root, sha256: version.sha256, stamp: checked.stamp,
      ...(version.supersededBy ? { supersededBy: version.supersededBy } : {}),
      ...(version.repairId ? { repairId: version.repairId } : {}) });
  }
  // A list must omit changed files, including files from restored profiles.
  // Check current access between bounded batches and before publishing the result.
  for (let offset = 0; offset < entries.length; offset += 16) {
    guard();
    const batch = entries.slice(offset, offset + 16), roots = new Map(), parents = new Set();
    const checked = await Promise.all(batch.map(version =>
      proof(profile, id, version, roots, parents, verifiedFiles).catch(() => null)));
    for (const [index, result] of checked.entries()) if (result) add(batch[index], result);
  }
  await authorize();
  return [...byTurn].map(([turnId, turn]) => {
    const groups = [...turn.groups.values()].map(group => ({
      root: group.root, ids: group.ids, items: group.items, proofs: group.proofs, reader: require('./device-history-artifacts.cjs').view(group.root, group, guard, authorize, turn.mediaOrigins) }));
    return { turnId, userMessageIndex: turn.userMessageIndex, reader: mergedReader(groups, guard, authorize) };
  });
}

function copyRow(workspace, destination, version, unchanged, conflict) {
  const target = path.join(destination, portablePath(version.relative));
  return { versionId: version.versionId, path: target, relative: path.relative(workspace, target), unchanged, conflict };
}

async function existingCopies(workspace, destination, versions, guard) {
  assertNoLinks(workspace, destination);
  if (!fs.existsSync(destination)) return null;
  if (!fs.lstatSync(destination).isDirectory()) throw Error('工作副本目录无效');
  const copies = [];
  for (const version of versions) {
    await guard();
    const row = copyRow(workspace, destination, version, false, true);
    assertNoLinks(workspace, row.path);
    const stat = await fs.promises.lstat(row.path, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) { copies.push({ ...row, missing: true }); continue; }
    if (!stat.isFile() || stat.nlink !== 1n) throw Error('工作副本不能是链接或特殊文件');
    const checked = await storage().restoredStamp(workspace, destination, {
      relative: version.relative, sha256: version.sha256 }, version.metadata.size);
    copies.push({ ...row, unchanged: !!checked, conflict: !checked });
  }
  await guard();
  return copies;
}

// Old versions predate the per-file dependency flag. Recover it only from this
// turn's frozen bytes, never from the latest generation's same-named document.
async function workingCopyVersions(profile, id, turn, requestedVersionId, authorize) {
  const included = new Set(turn.filter(row => row.deliveryDependency || row.versionId === requestedVersionId ||
    (!recordedEvidence(row.metadata) && (!row.source?.workingNote || row.resource))));
  const unknown = new Set(turn.filter(row => !included.has(row) && row.deliveryDependency === undefined && !screenshots.isReserved(row.relative)));
  if (!unknown.size) return [...included];
  const byName = new Map(turn.map(row => [row.relative, row]));
  for (const row of turn) for (const alias of row.aliases || []) if (!byName.has(alias)) byName.set(alias, row);
  const refs = new Map();
  for (const entry of turn.filter(row => !row.resource && included.has(row) && !recordedEvidence(row.metadata))) {
    const webRoot = path.posix.dirname(entry.relative), pending = [{ target: entry.relative, documentDir: webRoot }];
    const seen = new Set([JSON.stringify([entry.relative, webRoot])]);
    while (pending.length && unknown.size) {
      const { target: requested, documentDir } = pending.pop(), row = byName.get(requested);
      if (row.metadata.size > 4 * 1024 * 1024 || !/\.(?:html?|css|m?js|svg|md|markdown|json)$/i.test(row.relative)) continue;
      if (!refs.has(row)) {
        await authorize();
        const original = await proof(profile, id, row);
        const bytes = await storage().readVersion(original.root, row.relative, original.stamp);
        if (!bytes || digest(bytes) !== row.sha256) throw Error('成果原件已变化');
        refs.set(row, dependencies(row.relative, bytes));
      }
      for (const node of dependencyNodes(webRoot, requested, documentDir, refs.get(row))) {
        const dependency = byName.get(node.target), visit = JSON.stringify([node.target, node.documentDir]);
        if (!dependency || seen.has(visit) || seen.size >= MAX_FILES || screenshots.isReserved(dependency.relative)) continue;
        if (unknown.delete(dependency)) included.add(dependency);
        seen.add(visit);
        pending.push(node);
      }
    }
  }
  return turn.filter(row => included.has(row));
}

async function exportTurn({ profile, id, archive, turnId, workspace, workspaceKey, guard, requestedVersionId }) {
  const obsolete = requestedVersionId && archive?.versions?.find(row => row.versionId === requestedVersionId)?.supersededBy;
  const turn = (archive?.versions || []).filter(row => row.turnId === turnId && !row.metadata?.previewOf &&
    (obsolete ? !row.repairId : !row.supersededBy));
  if (!turn.length) return [];
  if (!require('./delivery-workspace.cjs').validKey(workspaceKey) || !path.isAbsolute(workspace) ||
      !fs.lstatSync(workspace).isDirectory()) throw Error('工作副本目录无效');
  if (!fs.lstatSync(profile).isDirectory()) throw Error('成果目录无效');
  profile = fs.realpathSync.native(profile);
  const realWorkspace = fs.realpathSync.native(workspace);
  if (path.relative(realWorkspace, workspace)) throw Error('工作副本目录已变化');
  workspace = realWorkspace;
  const workspaceStat = fs.lstatSync(workspace, { bigint: true });
  function checkWorkspace() {
    const stat = fs.lstatSync(workspace, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== workspaceStat.dev || stat.ino !== workspaceStat.ino ||
        path.relative(fs.realpathSync.native(workspace), workspace)) throw Error('工作副本目录已变化');
  }
  const authorize = async () => { await guard(); checkWorkspace(); };
  const base = path.join(workspace, '会话成果', workspaceKey);
  const ordinary = path.join(base, 'turn-' + digest(turnId).slice(0, 24));
  let destination = ordinary;
  await authorize();
  const versions = await workingCopyVersions(profile, id, turn, requestedVersionId, authorize);
  if (!versions.length) return [];
  const existing = await existingCopies(workspace, ordinary, versions, authorize);
  if (existing) {
    if (existing.every(row => !row.missing)) return existing;
    // An older partial publication or a manually removed file cannot be repaired
    // by replacing the user's directory. Publish a separate complete revision.
    const suffix = digest(JSON.stringify(versions.map(row => row.versionId).sort())).slice(0, 24);
    destination = ordinary + '-' + suffix;
    const alternate = await existingCopies(workspace, destination, versions, authorize);
    if (alternate) return alternate;
  }

  assertNoLinks(workspace, destination);
  fs.mkdirSync(base, { recursive: true });
  assertNoLinks(workspace, destination);
  const staging = path.join(base, '.soduwork-copy-' + crypto.randomUUID());
  fs.mkdirSync(staging, { mode: 0o700 });
  const owner = fs.lstatSync(staging, { bigint: true });
  function checkStaging() {
    checkWorkspace();
    assertNoLinks(workspace, staging);
    const stat = fs.lstatSync(staging, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== owner.dev || stat.ino !== owner.ino)
      throw Error('工作副本临时目录已变化');
  }

  const directories = new Set([staging]), staged = new Map();
  let published = false;
  try {
    for (const version of versions) {
      await authorize();
      const original = await proof(profile, id, version);
      checkStaging();
      const target = path.join(staging, portablePath(version.relative));
      assertNoLinks(workspace, target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      assertNoLinks(workspace, target);
      const handle = await fs.promises.open(target, 'wx', 0o600);
      let written;
      try {
        if (!await require('./archive-shared-media.cjs').copy(original.root, version.relative, original.stamp, version.sha256, handle, checkStaging))
          throw Error('成果原件已变化');
        await handle.sync();
        written = await handle.stat({ bigint: true });
      }
      finally { await handle.close(); }
      const closed = await storage().restoredStamp(workspace, staging, {
        relative: version.relative, sha256: version.sha256, stamp: stamp(written) }, version.metadata.size);
      if (!closed || closed[0] !== String(written.dev) || closed[1] !== String(written.ino)) throw Error('工作副本内容已变化');
      staged.set(target, closed);
      for (let dir = path.dirname(target); !directories.has(dir); dir = path.dirname(dir)) directories.add(dir);
    }
    await storage().syncDirectories(workspace, directories);
    for (let attempt = 0; ; attempt++) {
      await authorize();
      checkStaging();
      assertNoLinks(workspace, destination);
      for (const directory of directories) {
        assertNoLinks(workspace, directory);
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const child = path.join(directory, entry.name);
          if (entry.isDirectory() && directories.has(child)) continue;
          if (!entry.isFile() || !staged.has(child)) throw Error('工作副本目录已变化');
        }
      }
      for (const [target, expected] of staged) {
        const current = fs.lstatSync(target, { bigint: true });
        if (current.nlink !== 1n || !same(expected, stamp(current))) throw Error('工作副本内容已变化');
      }
      // Publish the complete directory atomically and keep a concurrent publisher's copy.
      if (fs.existsSync(destination)) return await existingCopies(workspace, destination, versions, authorize);
      try {
        fs.renameSync(staging, destination);
        published = true;
        break;
      } catch (error) {
        const raced = await existingCopies(workspace, destination, versions, authorize);
        if (raced) return raced;
        // A Windows reader can briefly deny renaming the directory or one of its files.
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || attempt === 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * 2 ** attempt));
      }
    }
    await storage().syncDirectories(workspace, new Set([workspace, path.dirname(base), base]));
    return versions.map(version => copyRow(workspace, destination, version, false, false));
  } finally {
    if (!published) {
      checkStaging();
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }
}

async function exportCopy(options) {
  const version = options.archive?.versions?.find(row => row.versionId === options.versionId);
  if (!version || version.metadata?.previewOf) throw Error('找不到指定的成果版本');
  const copies = await exportTurn({ ...options, turnId: version.turnId, requestedVersionId: version.versionId });
  return copies.find(copy => copy.versionId === version.versionId);
}

// Bound to one authorized history generation. Keep its metadata index across
// requests. A fresh image request still checks its file on disk.
function createReaderProvider(profile, id, archive, guard, authorize, deliveryLink) {
  const versions = archive?.versions || [], cached = new Map();
  let byVersion, readyTurns;
  function selectedImages(ids) {
    if (!byVersion) {
      byVersion = new Map();
      for (const file of versions) {
        if (file.resource) continue;
        byVersion.set(file.versionId, file);
      }
    }
    const selected = new Set();
    for (const versionId of ids) {
      const file = byVersion.get(versionId);
      if (!file) continue;
      selected.add(file);
    }
    return [...selected];
  }
  async function build(rows, verified) {
    const result = await readers(profile, id, { versions: rows, files: archive?.files }, guard, authorize, verified);
    if (deliveryLink) for (const { reader } of result) reader.deliveryLink = deliveryLink;
    return result;
  }
  return (scope, verified) => {
    guard();
    if (scope instanceof Set) {
      const rows = selectedImages(scope);
      const turns = new Set();
      for (const id of scope) {
        const turn = readyTurns?.get(byVersion.get(id)?.turnId);
        if (!turn?.reader.hasVersion(id)) return build(rows);
        turns.add(turn);
      }
      // findVersions rechecks the requested files on every use. Reuse the
      // address book when the gallery already opened this generation.
      return [...turns];
    }
    if (!cached.has(scope)) {
      // A package or website can need resources that have no standalone card.
      const rows = scope === 'list' ? versions.filter(file => !file.resource &&
        (!file.supersededBy || frozenManifest.test(file.relative))) : versions;
      cached.set(scope, build(rows, verified).then(turns => {
        readyTurns = new Map(turns.map(turn => [turn.turnId, turn]));
        return turns;
      }).catch(error => { cached.delete(scope); throw error; }));
    }
    return cached.get(scope);
  };
}

module.exports = { dependencies, record, pinLegacyDeliveries, repairEarlyPiVersions, list, readers, createReaderProvider, exportCopy, exportTurn, piTurnReceipt, versionId, proof };
