'use strict';

// Retain only previously indexed files across native runtime segments. This is
// an address book for history, never an expanded scan or a delivery manifest.
const fs = require('node:fs');
const path = require('node:path');
const { mtimeMs } = require('../file-stat-time.cjs');
const realpath = fs.realpathSync.native || fs.realpathSync;
const metadataKeys = ['artifactId', 'kind', 'name', 'title', 'summary', 'relative',
  'handoffFiles', 'handoffIssue', 'size', 'at', 'preview', 'primary', 'role', 'processEvidence', 'evidenceSource', 'evidenceToolId', 'actions',
  'pluginDraft', 'pluginPackage', 'skillPackage', 'pluginName', 'pluginVersion',
  'pluginRelativePath', 'pluginPageEntry', 'pluginDeliveryPaths', 'pluginIdentity', 'pluginSuperseded', 'pluginRevision', 'pluginRevisionAt'];
function recordedEvidence(file) {
  return file.processEvidence === true || require('./delivery-selection').processRoles.has(file.role) ||
    require('./screenshot-evidence').isReserved(file.relative);
}
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);

// Apply creator restrictions only to the exact revision in this conversation.
function isAuthored(row) {
  return row?.authoring === 'plugin' || row?.authoring === 'app';
}
function assertCreatorDraft(authoring, draft) {
  if (authoring === 'plugin') require('../plugin-builder-plugin.cjs').assertPluginDraft(draft.body);
  if (authoring === 'app' && (draft.kind === 'skill' || draft.body?.template !== 'app')) {
    const message = 'App Developer requires template=app with a workspace.navigation entry.';
    throw Object.assign(Error(message), { code: 'PLUGIN_AUTHORING_CONTRACT', diagnostic: { field: 'template', message } });
  }
}
function pendingChecks(handle) {
  const checks = [];
  for (const { metadata } of handle.artifactHistory?.items || []) {
    const check = metadata?.pendingPluginCheck;
    if (isAuthored(check)) checks.push({ relative: metadata.relative, revision: check.revision,
      authoring: check.authoring, state: 'pending' });
  }
  // A live hold supersedes an inherited hold at the same relative path.
  for (const [relative, revision, creator] of handle.pendingPluginRevisions || [])
    checks.push({ relative, revision, authoring: creator === 'app' ? 'app' : 'plugin', state: 'pending' });
  return checks;
}
function pluginChecks(handle) {
  // A worker can still report "pending" after the parent checked the same
  // bytes. Keep both observations so a completed check can settle that hold.
  const checks = require('../pi-session/plugin-generation-gate.cjs').records(handle);
  return pendingChecks(handle).concat(checks, handle.pluginValidationRecords?.() || []);
}
function isPluginRejection(row) {
  return isAuthored(row) && row.state === 'invalid' && !row.interrupted && /^[a-f0-9]{64}$/.test(row.revision);
}
function isPendingPlugin(row) {
  return isAuthored(row) && (row.state === 'pending' || row.interrupted === true) &&
    /^[a-f0-9]{64}$/.test(row.revision);
}
function pluginRejections(handle, snapshotChecks = []) {
  const rejected = new Map(handle.rejectedPluginRevisions);
  // Recent-draft lookup can run before the first post-switch card render.
  for (const { metadata } of handle.artifactHistory?.items || []) {
    if (metadata?.rejectedPluginRevision) rejected.set(metadata.relative, metadata.rejectedPluginRevision);
  }
  for (const row of pluginChecks(handle)) if (isPluginRejection(row)) rejected.set(row.relative, row.revision);
  for (const row of snapshotChecks) if (isPluginRejection(row)) rejected.set(row.relative, row.revision);
  return rejected;
}
// Only persist the type check for these exact bytes. History never carries an
// approval and must revalidate the package and its resources before use.
function historyPluginChecks(handle) {
  const pendingPlugins = new Map();
  for (const row of pluginChecks(handle)) {
    if (isPendingPlugin(row)) pendingPlugins.set(row.relative, { revision: row.revision, authoring: row.authoring });
  }
  return { rejectedPlugins: pluginRejections(handle), pendingPlugins };
}
function rejectedPlugin(file, rejected) {
  const revision = file.pluginRevision;
  if (!revision || revision !== file.rejectedPluginRevision && revision !== rejected?.get(file.relative)) return;
  return { relative: file.relative, revision, authoring: 'plugin', state: 'invalid', attempt: 0,
    diagnostic: { message: '当前版本未通过制作校验，请在原会话修复后重试' } };
}

function target(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes('\0') ||
      path.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) return '';
  const candidate = path.resolve(root, relative);
  // Reject links even if they resolve inside the workspace: a retained name
  // must keep pointing at the exact originally indexed filesystem object.
  return path.relative(candidate, realpath(candidate)) === '' ? candidate : '';
}

function capture(cwd, snapshot, source, recordedPackages) {
  let root;
  try { root = realpath(cwd); }
  catch (error) {
    // A conversation that has never produced a file has no draft directory.
    if (error.code === 'ENOENT' && !snapshot?.items?.length) return { version: 1, root: path.resolve(cwd), items: [] };
    throw error;
  }
  const items = [];
  for (const file of snapshot?.items || []) {
    if (!file.artifactId || !file.path) continue;
    try {
      const relative = path.relative(path.resolve(cwd), path.resolve(file.path)).split(path.sep).join('/');
      const candidate = target(root, relative);
      if (!candidate) continue;
      const stat = fs.lstatSync(candidate, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || Number(stat.size) !== Number(file.size)) continue;
      if (file.historical && !same(file.historicalVersion, stamp(stat))) continue;
      const at = Math.round(mtimeMs(stat));
      // Accept the old conversion only when the entire historical version matched above.
      if (at !== Number(file.at) && !(file.historical && Math.round(Number(stat.mtimeNs) / 1e6) === Number(file.at))) continue;
      const metadata = Object.fromEntries(metadataKeys.filter(key => Object.hasOwn(file, key)).map(key => [key, file[key]]));
      if (isPluginRejection(file.pluginValidation) && file.pluginRevision === file.pluginValidation.revision)
        metadata.rejectedPluginRevision = file.pluginRevision;
      else if (file.rejectedPluginRevision) metadata.rejectedPluginRevision = file.rejectedPluginRevision;
      if (isPendingPlugin(file.pluginValidation) && file.pluginRevision === file.pluginValidation.revision)
        metadata.pendingPluginCheck = { revision: file.pluginRevision, authoring: file.pluginValidation.authoring };
      else if (file.pendingPluginCheck) metadata.pendingPluginCheck = file.pendingPluginCheck;
      metadata.at = at;
      metadata.relative = relative;
      if (file.historical) metadata.primary = file.historicalPrimary;
      items.push({ metadata, stamp: stamp(stat), source: file.historicalSource || source });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
      // Deleted or replaced results remain missing; switching never recreates them.
    }
  }
  return { version: 1, root, items, ...(recordedPackages?.root === root ? { recordedPackages } : {}) };
}

function restore(cwd, history, current = [], matchesReceipt) {
  if (history?.version !== 1 || !Array.isArray(history.items)) return [];
  let root;
  try { root = realpath(cwd); } catch (_) { return []; }
  if (typeof history.root !== 'string' || path.relative(root, history.root) !== '') return [];
  const indexed = new Set(current.map(item => item.artifactId));
  const files = [];
  for (const row of history.items) {
    const file = row?.metadata;
    if (row.archiveOnly || !file?.artifactId || indexed.has(file.artifactId)) continue;
    try {
      if (matchesReceipt) {
        if (!matchesReceipt(root, row)) continue;
      } else {
        const candidate = target(root, file.relative);
        if (!candidate) continue;
        const stat = fs.lstatSync(candidate, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink() || !same(row.stamp, stamp(stat))) continue;
      }
      const evidence = recordedEvidence(file);
      files.push({ ...file, path: path.resolve(cwd, file.relative), primary: false, processEvidence: evidence,
        changedInTurn: false, historical: true, historicalPrimary: !evidence && file.primary !== false,
        historicalSource: row.source, historicalVersion: row.stamp });
      indexed.add(file.artifactId);
    } catch (_) { /* Unavailable or changed historical files do not authorize new bytes. */ }
  }
  return files;
}

function forContinuation(cwd, recovered, previous) {
  if (!recovered && !previous) return undefined;
  const files = restore(cwd, recovered);
  files.push(...restore(cwd, previous, files));
  try {
    const root = realpath(cwd);
    const packages = require('./device-history-plugins.cjs');
    const entries = new Map();
    for (const input of [previous?.recordedPackages, recovered]) {
      if (input?.root !== root || !Array.isArray(input.resources)) continue;
      for (const row of [...input.items, ...input.resources]) {
        const name = row.metadata?.relative;
        if (row.archiveOnly || !name || !(packages.candidate(name) || packages.resource(name) || packages.BASELINE.test(name))) continue;
        const older = entries.get(name);
        if (!older || same(older.stamp, row.stamp) || restore(cwd, { version: 1, root, items: [row] }).length)
          entries.set(name, row);
      }
    }
    const items = [...entries.values()].filter(row => packages.candidate(row.metadata.relative));
    if (!files.length && !items.length) return undefined;
    const turnId = recovered?.packageTurnId || previous?.recordedPackages?.packageTurnId;
    const recordedPackages = items.length ? { version: 1, root, items, packageTurnId: turnId, turnId,
      resources: [...entries.values()].filter(row => !packages.candidate(row.metadata.relative)) } : undefined;
    return capture(cwd, { items: files }, undefined, recordedPackages);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return undefined;
    throw error;
  }
}

// A continued device chat keeps its original package authority even if the
// native segment sees the same paths in a later filesystem inventory.
const continued = new WeakMap();

function continuedPlugins(handle) {
  const base = handle?.artifactHistory?.recordedPackages;
  if (!base) return null;
  const deliveryWorkspaces = require('./delivery-workspace.cjs');
  const cwd = deliveryWorkspaces.root(handle.cwd, handle.deliveryWorkspace), owner = handle.deliveryOwner, id = handle.sessionId;
  const cached = continued.get(handle);
  if (cached?.current()) return cached;
  const current = () => deliveryWorkspaces.root(handle.cwd, handle.deliveryWorkspace) === cwd && handle.sessionId === id &&
    handle.deliveryOwner === owner && handle.artifactHistory?.recordedPackages === base;
  const guard = () => {
    if (!current()) throw Error('会话成果来源已变化，请刷新后重试');
  };
  const history = require('./device-history-artifacts.cjs');
  const packages = require('./device-history-plugins.cjs');
  const names = new Set(base.items.map(row => row.metadata.relative).filter(packages.candidate));
  const paths = [...names].map(name => path.resolve(cwd, name));
  const folders = [...new Set([...names].map(name => path.posix.dirname(name)))];
  const processed = new Set([base.packageTurnId].filter(Boolean));
  let pending = Promise.resolve();
  const state = { current, paths, receipt: base, view: history.view(cwd, base, guard),
    refresh(journal) {
      if (!journal?.turnId || journal.truncated || !Array.isArray(journal.files) || processed.has(journal.turnId)) return pending;
      // A completed, content-matching turn can update the draft or a resource
      // in place. Filesystem timestamps alone cannot authorize a replacement.
      const files = journal.files.filter(row => {
        const name = row.path;
        if (typeof name !== 'string') return false;
        if (packages.candidate(name)) return names.has(name);
        return packages.BASELINE.test(name) || packages.resource(name) &&
          folders.some(folder => folder === '.' || name.startsWith(folder + '/'));
      });
      if (!files.length) return pending;
      processed.add(journal.turnId);
      const update = pending.then(async () => {
        guard();
        const receipt = await history.capture({ row: { id, adapterId: handle.adapterId, cwd },
          previous: state.receipt, journal: { ...journal, files }, ...historyPluginChecks(handle) });
        guard();
        if (receipt) {
          state.receipt = receipt;
          state.view = history.view(cwd, receipt, guard);
        }
      });
      pending = update.catch(() => { processed.delete(journal.turnId); });
      return update;
    } };
  continued.set(handle, state);
  return state;
}

module.exports = { capture, restore, forContinuation, continuedPlugins, recordedEvidence, stamp, same,
  pluginChecks, isAuthored, assertCreatorDraft, pendingChecks, isPluginRejection, isPendingPlugin, pluginRejections,
  historyPluginChecks, rejectedPlugin };
