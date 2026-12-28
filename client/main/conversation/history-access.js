'use strict';

// The desktop can share local transcripts. Account projections, cloud copies
// and execution credentials retain their own authorization boundaries.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const runtime = require('../platform-connections/runtime.cjs');
const runtimeSegments = require('./runtime-segments');
const metadataSnapshot = require('./metadata-snapshot.cjs');
const { assertNoLinks } = require('../plugin-resources');
const LEGACY_OWNER_DIRECTORY = 'conversation-history-owners';
function metadataReader(app, batch = false) {
  const root = app.getPath('userData'), directories = new Map(), values = new Map();
  const filenames = new Map();
  const filename = id => {
    if (!filenames.has(id)) filenames.set(id, crypto.createHash('sha256').update(id).digest('hex') + '.json');
    return filenames.get(id);
  };
  const names = directory => {
    if (!directories.has(directory)) {
      try {
        assertNoLinks(root, path.join(root, directory));
        directories.set(directory, new Set(fs.readdirSync(path.join(root, directory))));
      }
      catch (error) { if (error.code === 'ENOENT') directories.set(directory, new Set()); else throw error; }
    }
    return directories.get(directory);
  };
  const contains = (directory, name) => !batch ||
    ['session-memory-bindings', LEGACY_OWNER_DIRECTORY].includes(directory) || names(directory).has(name);
  const load = file => {
    if (values.has(file)) return values.get(file);
    // Most sessions have no sidecars. Only establish a snapshot for existing files.
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) { values.set(file, null); return null; }
    const value = JSON.parse(metadataSnapshot.read(root, file).bytes.toString('utf8'));
    if (!value || typeof value !== 'object') throw Error('Invalid conversation metadata');
    values.set(file, value);
    return value;
  };
  const read = (directory, target) => {
    const name = filename(target);
    if (directory === 'conversation-runtime-segments') {
      const file = path.join(root, directory, name);
      if (values.has(file)) return values.get(file);
      // The parent scan verified existing manifests. For an unlisted name,
      // check the directory and file again so a new manifest is still observed.
      if (batch && directories.has(directory) && !directories.get(directory).has(name)) {
        const parent = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
        if (!parent || (parent.isDirectory() && !fs.lstatSync(file, { throwIfNoEntry: false }))) {
          values.set(file, null);
          return null;
        }
      }
      const record = runtimeSegments.snapshot(app, file, true).record;
      values.set(file, record); return record;
    }
    return contains(directory, name) ? load(path.join(root, directory, name)) : null;
  };
  let parents, parentFailure;
  read.parents = id => {
    if (parentFailure) throw parentFailure;
    if (!parents) {
      const index = new Map();
      try {
        const records = runtimeSegments.identities(app), manifestNames = new Set();
        for (const record of records) {
          const name = filename(record.id);
          manifestNames.add(name);
          values.set(path.join(root, 'conversation-runtime-segments', name), record);
          for (const part of [...record.segments, record.active]) {
            if (typeof part?.sessionId !== 'string' || !part.sessionId || part.sessionId.length > 512)
              throw Error('Invalid runtime segment identity');
            if (!index.has(part.sessionId)) index.set(part.sessionId, new Set());
            index.get(part.sessionId).add(record.id);
          }
        }
        directories.set('conversation-runtime-segments', manifestNames);
        parents = index;
      } catch (error) { parentFailure = error; throw error; }
    }
    return parents.get(id) || [];
  };
  read.contains = (directory, id) => contains(directory, filename(id));
  return read;
}
function classify(app, id, row, metadata) {
  const canonical = String(row.id || row.sessionId || '');
  const ids = new Set([canonical, ...(Array.isArray(row.historyAliasIds) ? row.historyAliasIds : [])].filter(Boolean));
  const authority = [], clouds = [];
  let savedCopy = false;
  let protectedData = Boolean(row.cloud || row.remoteProjection || row.accountProjection || row.accountConversation ||
    row.acceptanceReview || row.requirementContext || row.taskId || row.taskRef || row.activeTaskId ||
    row.taskIds?.length || row.taskBindings?.length || row.historyProtection === 'account');
  const result = (kind, invalid = false, native = false) => Object.freeze({ kind, native, savedCopy, id: canonical, ids: Object.freeze([...ids]), row,
    authority: Object.freeze(authority), clouds: Object.freeze(clouds), invalid,
    ownership: target => ({ records: ['session-memory-bindings', 'requirement-session-context', 'conversation-runtime-segments']
      .map(directory => metadata(directory, target)).filter(Boolean), legacy: metadata(LEGACY_OWNER_DIRECTORY, target) }) });
  if (!app?.getPath || !canonical || typeof id !== 'string' || ids.size > 1001) return result('unknown', true);
  try {
    // Follow explicit native segments only. Source locators are not aliases and
    // cannot inherit another conversation's local execution or lifecycle rights.
    const pending = [...ids];
    for (let index = 0; index < pending.length; index++) {
      if (pending.length > 1001) return result('unknown', true);
      const current = pending[index];
      if (!row.cached && !row.source && !row.cloud && !row.accountProjection && !row.accountConversation && !row.remoteProjection)
        for (const parent of metadata.parents(current)) {
          if (!ids.has(parent)) { ids.add(parent); pending.push(parent); }
        }
      const record = metadata('conversation-runtime-segments', current);
      if (record) {
        // A continued cloud transcript remains private on every native alias.
        if (record.savedCopy) { savedCopy = true; protectedData = true; authority.push(record.owner); }
        if (record.version !== 1 || record.id !== current || !Array.isArray(record.segments) || !record.active?.sessionId)
          return result('unknown', true);
        for (const part of [...record.segments, record.active]) {
          if (typeof part?.sessionId !== 'string' || !part.sessionId || part.sessionId.length > 512) return result('unknown', true);
          if (!ids.has(part.sessionId)) { ids.add(part.sessionId); pending.push(part.sessionId); }
        }
      }
      const memory = metadata('session-memory-bindings', current);
      if (memory && (memory.historyProtection === 'account' || !Array.isArray(memory.ids) || memory.ids.length)) {
        if (typeof memory.owner !== 'string' || !memory.owner) return result('unknown', true);
        protectedData = true;
        authority.push(memory.owner);
      }
      for (const directory of ['requirement-session-context', 'acceptance-session-context']) {
        const value = metadata(directory, current);
        if (value) {
          if (value.version !== 1 || typeof value.owner !== 'string' || !value.owner) return result('unknown', true);
          protectedData = true; authority.push(value.owner);
        }
      }
      const cloud = metadata('conversation-handoffs', current);
      if (cloud) {
        if (cloud.sessionId !== current || typeof cloud.owner !== 'string' || !cloud.owner) return result('unknown', true);
        protectedData = true; clouds.push(cloud);
      }
      const tasks = metadata('conversation-tasks', current);
      if (tasks) {
        if (!Array.isArray(tasks) || tasks.some(task => typeof task?.taskId !== 'string' || !task.taskId)) return result('unknown', true);
        protectedData ||= tasks.length > 0;
      }
      const forms = metadata.contains('conversation-work-cards', current)
        ? (metadata.protection ? metadata.protection(current) : require('./work-conversation-cards').protection(app, current)) : null;
      if (forms) {
        if (forms.invalid || forms.unknown && (typeof forms.owner !== 'string' || !forms.owner)) return result('unknown', true);
        if (forms.hasRequirement || forms.hasPrivateCards || forms.unknown) {
          if (typeof forms.owner !== 'string' || !forms.owner) return result('unknown', true);
          protectedData = true; authority.push(forms.owner);
        }
      }
    }
    if (!ids.has(id)) return result('unknown', true);
    if (protectedData && !authority.length && !clouds.length && row.historyTaskOwnerIds?.length) {
      if (!Array.isArray(row.historyTaskOwnerIds) || row.historyTaskOwnerIds.length > 1001) return result('unknown', true);
      for (const sourceId of row.historyTaskOwnerIds) {
        if (!ids.has(sourceId)) return result('unknown', true);
        const binding = metadata('session-memory-bindings', sourceId);
        const manifest = metadata('conversation-runtime-segments', sourceId);
        const owner = binding?.owner || manifest?.owner;
        if (typeof owner !== 'string' || !owner) return result('unknown', true);
        authority.push(owner);
      }
    }
    // A downloaded transcript is not a native runtime. Old copies did not
    // retain complete requirement provenance, so absence is not sharing proof.
    if ((row.cached && !isLocalImport(row)) || row.adapterId === 'account-sync' || row.source) return result(protectedData ? 'protected' : 'unknown');
    let native = row.localReplica === true || row.nativeHistory === true || Boolean(row.workOnly && row.workOwner);
    if (!native && typeof row.path === 'string' && path.isAbsolute(row.path)) {
      let root, real;
      try { root = fs.realpathSync(path.join(app.getPath('userData'), 'pi-agent')); real = fs.realpathSync(row.path); }
      catch (error) { if (error.code === 'ENOENT') return result(protectedData ? 'protected' : 'unknown'); throw error; }
      const relative = path.relative(root, real);
      if (relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative) &&
          path.extname(row.path).toLowerCase() === '.jsonl') {
        // Windows native archives may use the canonical path while userData
        // retains an 8.3 spelling. Check physical containment and both paths.
        for (let cursor = path.resolve(row.path);;) {
          if (fs.lstatSync(cursor).isSymbolicLink()) throw Error('Linked native archive');
          if (!path.relative(root, fs.realpathSync(cursor))) break;
          const parent = path.dirname(cursor);
          if (parent === cursor) throw Error('Invalid native archive root');
          cursor = parent;
        }
        assertNoLinks(root, real); native = fs.statSync(real).isFile();
      }
    }
    if (protectedData) return result('protected', false, native);
    return result(native ? 'ordinary' : 'unknown', false, native);
  } catch (_) { return result('unknown', true); }
}
function classifyLocal(app, id, row = {}) {
  return classify(app, id, row, app?.getPath ? metadataReader(app) : () => null);
}
function catalogChecker(app, captured, entries) {
  const snapshots = new Map(), filenames = new Map();
  for (const entry of entries) {
    if (!snapshots.has(entry.name)) snapshots.set(entry.name, new Map());
    snapshots.get(entry.name).set(entry.file, entry);
  }
  // All sidecar directories use the same filename for a given session. Keep
  // only the current row's aliases and skip hashing for absent directories.
  const lookup = (directory, id) => {
    const files = snapshots.get(directory), target = String(id);
    if (!files) return;
    if (!filenames.has(target)) filenames.set(target, crypto.createHash('sha256').update(target).digest('hex') + '.json');
    return files.get(filenames.get(target));
  };
  const metadata = (directory, id) => {
    const entry = lookup(directory, id);
    if (!entry) return null;
    if (!Object.hasOwn(entry, 'value')) entry.value = JSON.parse(entry.bytes.toString('utf8'));
    if (!entry.value || typeof entry.value !== 'object') throw Error('Invalid conversation metadata');
    return entry.value;
  };
  metadata.contains = (directory, id) => !!lookup(directory, id);
  metadata.protection = id => metadata('conversation-work-cards', id);
  let parents, parentFailure;
  metadata.parents = id => {
    if (parentFailure) throw parentFailure;
    if (!parents) {
      const index = new Map();
      try {
        for (const entry of snapshots.get('conversation-runtime-segments')?.values() || []) {
          const record = entry.value;
          for (const part of [...record.segments, record.active]) {
            if (typeof part?.sessionId !== 'string' || !part.sessionId || part.sessionId.length > 512)
              throw Error('Invalid runtime segment identity');
            if (!index.has(part.sessionId)) index.set(part.sessionId, new Set());
            index.get(part.sessionId).add(record.id);
          }
        }
        parents = index;
      } catch (error) { parentFailure = error; throw error; }
    }
    return parents.get(id) || [];
  };
  // The stamp, ownership evidence and classification must describe the same
  // bytes, even if a file changes and changes back while the query yields.
  const snapshotActor = { ...captured, readMetadata: metadata };
  return row => {
    filenames.clear();
    try {
      const local = classify(app, row.id, row, metadata);
      assertClassifiedReadable(app, row.id, snapshotActor, row, local, true);
      return isDeviceChat(row, local) ? 'device' : 'account';
    } catch (_) { return false; }
  };
}
function connectionActor(app, identity) {
  const auth = require('../device-auth');
  if (identity === undefined) identity = require('./requirement-context').cachedIdentity(app);
  let owner = '', authenticated = false;
  try { owner = runtime.scope(identity); authenticated = true; } catch (_) { owner = auth.localOwner(app); }
  // A retained offline owner is evidence from a previous Hub login, not an
  // anonymous device identity. Logout clears it; token expiry alone does not.
  if (!identity && owner) identity = auth.identity(app);
  const connectionEpoch = auth.historyEpoch?.(identity);
  return { identity, owner, authenticated, connectionEpoch, readScope: readScope(identity, owner),
    // Credential expiry changes protected-read authority even when the saved
    // account/Hub still permits ordinary offline history. Invalidate cached views.
    epoch: JSON.stringify([connectionEpoch, authenticated]) };
}
function actor(app, identity) {
  const captured = connectionActor(app, identity);
  return { ...captured, candidates: [captured.identity, ...require('../device-auth').profiles(app)].filter(Boolean) };
}
function saved(app, directory, id) {
  const file = path.join(app.getPath('userData'), directory,
    crypto.createHash('sha256').update(String(id)).digest('hex') + '.json');
  if (directory === 'conversation-runtime-segments') return require('./runtime-segments').snapshot(app, file, true).record;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function legacyOwner(app, id) {
  const file = path.join(app.getPath('userData'), LEGACY_OWNER_DIRECTORY,
    crypto.createHash('sha256').update(String(id)).digest('hex') + '.json');
  let record;
  try {
    // Legacy sidecars are local trust anchors. Reject links before reading so
    // migration never intentionally follows an external path.
    assertNoLinks(app.getPath('userData'), file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('linked');
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('无法读取会话归属记录，请重新打开 SoduWork');
  }
  if (!record) return null;
  if (!validLegacyOwner(record, id)) {
    throw Error('无法读取会话归属记录，请重新打开 SoduWork');
  }
  return record;
}
function validLegacyOwner(record, id) {
  return record.version === 1 && record.sessionId === id && typeof record.owner === 'string' && /^[a-f0-9]{32}$/.test(record.owner);
}
function isOwnerlessNativeArchive(row) {
  // Native archive projections carry an absolute JSONL path and at least one
  // persisted message. Synthetic rows and cloud previews do not qualify for
  // explicit import, so they remain hidden until the user imports a copy.
  return !!row && !row.workOwner && !row.cloud && typeof row.path === 'string' &&
    path.isAbsolute(row.path) && path.extname(row.path).toLowerCase() === '.jsonl' &&
    Number.isSafeInteger(Number(row.count)) && Number(row.count) > 0;
}
function ownsHandoff(cloud, identity) {
  if (!cloud.owner) return false;
  if (cloud.owner === runtime.connectionScope(identity)) return true;
  // A synchronized receipt may predate the current device enrollment.
  return Boolean(cloud.syncOwner) && cloud.syncOwner === require('./cloud-execution-sync').scope(identity);
}
function assertOwner(app, id, captured = actor(app), row = {}, options = {}) {
  return assertClassifiedOwner(app, id, captured, row, options, null);
}
function nativeOwners(row) {
  if (row.historyNativeOwners === undefined) return [];
  const owners = row.historyNativeOwners;
  if (!Array.isArray(owners) || owners.length > 1001 ||
      owners.some(owner => typeof owner !== 'string' || !/^[a-f0-9]{32}$/.test(owner)))
    throw Error('无法读取会话归属记录，请重新打开 SoduWork');
  return owners;
}
function assertClassifiedOwner(app, id, captured, row, options, classified) {
  if (!id || !captured.owner) throw Error('请先登录 SoduWork 后查看会话');
  if (nativeOwners(row).some(owner => owner !== captured.owner &&
      !runtime.scopeMatches(owner, captured.identity, captured.candidates)))
    throw Error('这条会话属于另一个账号或服务，请切回原账号');
  // Account projections are authenticated Hub records, not ownerless native archives.
  if (row.accountProjection === true) {
    if (row.accountConversation !== true || row.adapterId !== 'account-sync' ||
        row.owner !== runtime.connectionScope(captured.identity) ||
        !row.sourceSessionId || !row.sourceClientId || row.id !== id) {
      throw Error('账号会话归属记录无效');
    }
    return;
  }
  // A remote directory row is a projection of Hub metadata, not a local
  // archive.  Accept it only when the row carries the exact identity that was
  // derived from the authenticated connection and the immutable task/ref
  // needed to read its transcript.  The cloud flag alone is never an owner
  // proof and cannot bypass the account boundary.
  if (row.remoteProjection === true) {
    // Cloud projections use the current connection scope, like handoff receipts.
    // Local archive ownership remains account-scoped across device enrollment.
    if (row.cloud !== true || row.owner !== runtime.connectionScope(captured.identity) ||
        String(row.taskId || '').length === 0 || String(row.ref || '').length === 0) {
      throw Error('云端会话归属记录无效');
    }
    return;
  }
  const local = classified || classifyLocal(app, id, row);
  if (local.invalid && (row.id || row.sessionId)) throw Error('无法读取会话归属记录，请重新打开 SoduWork');
  if ((local.kind === 'protected' || row.cached) && runtime.scope(captured.identity) !== captured.owner)
    throw Error('请先登录 SoduWork 后查看会话');
  if (row.cached && row.localReplica && local.ids.includes(id)) {
    const owner = row.source?.account || row.creator?.account;
    const hub = row.source?.hub || row.creator?.hub;
    if (!owner || owner !== require('../device-auth-request').accountId(captured.identity) ||
        !hub || new URL(hub).origin !== new URL(captured.identity?.hub).origin)
      throw Error('无法确认这条会话属于当前账号，请切回原账号');
    if (!local.authority.length && !local.clouds.length) return;
  }
  if (local.kind === 'protected' && (local.authority.length || local.clouds.length)) {
    if (local.authority.some(owner => !runtime.scopeMatches(owner, captured.identity, captured.candidates)))
      throw Error('无法确认这条会话属于当前账号，请切回原账号');
    if (local.clouds.some(cloud => !ownsHandoff(cloud, captured.identity)))
      throw Error('这条云端会话属于其他账号或服务，请切回原连接');
    if (row.workOwner && !runtime.scopeMatches(row.workOwner, captured.identity, captured.candidates)) {
      // Adding a requirement to a shared ordinary draft does not transfer its
      // private memory binding. Preserve that creator proof, but reject an
      // unrelated or corrupt native form owner rather than trusting one file.
      const original = (captured.readMetadata || metadataReader(app))('session-memory-bindings', local.id);
      if (!original?.owner || original.owner !== row.workOwner)
        throw Error('无法确认这条会话属于当前账号，请切回原账号');
    }
    if (options.readOnly) return;
  }
  const records = ['session-memory-bindings', 'requirement-session-context', 'conversation-runtime-segments']
    .map(directory => captured.readMetadata ? captured.readMetadata(directory, id) : saved(app, directory, id)).filter(Boolean);
  const owners = records.map(record => record.owner);
  if (row.workOwner) owners.push(row.workOwner);
  const legacy = captured.readMetadata ? captured.readMetadata(LEGACY_OWNER_DIRECTORY, id) : legacyOwner(app, id);
  if (legacy && !validLegacyOwner(legacy, id))
    throw Error('无法读取会话归属记录，请重新打开 SoduWork');
  if (legacy) owners.push(legacy.owner);
  const cloud = captured.readMetadata ? captured.readMetadata('conversation-handoffs', id) : saved(app, 'conversation-handoffs', id);
  if (cloud) {
    if (cloud.sessionId !== id || !ownsHandoff(cloud, captured.identity))
      throw Error('这条云端会话属于其他账号或服务，请切回原连接');
    // A verified cloud receipt also owns a remote-only conversation.
    if (!owners.length) return;
  }
  if (!owners.length) {
    const error = Error('无法确认这条会话属于当前账号，请切回原账号');
    error.code = 'HISTORY_OWNER_MISSING';
    throw error;
  }
  if (owners.some(owner => !owner || (owner !== captured.owner &&
      !runtime.scopeMatches(owner, captured.identity, captured.candidates))))
    throw Error('无法确认这条会话属于当前账号，请切回原账号');
}
function assertReadable(app, id, captured = actor(app), row = {}) {
  return assertClassifiedReadable(app, id, captured, row, null);
}
function assertDeviceReadable(app, id, captured = actor(app), row = {}, local = null) {
  return assertClassifiedReadable(app, id, captured, row, local, true);
}
function isLocalImport(row) {
  return row.importedHistory === true && /^[a-f0-9]{64}$/.test(row.importDigest);
}
// Artifact readers need both checks at the same instant. Use one fresh
// manifest snapshot per call, never a cached grant across requests or awaits.
function assertDeviceChatReadable(app, id, captured, candidate) {
  const row = require('./history-evidence.cjs').mergeNativeEvidence(candidate);
  const local = classifyLocal(app, id, row);
  if (row.cached || row.workOnly || row.historyProtection || !ordinaryDeviceChat(row, local))
    throw Error('会话归属已变化，请重新打开成果');
  return assertClassifiedReadable(app, id, captured, row, local, true);
}
function isDeviceChat(row, local) {
  return local.native && !local.invalid && !local.savedCopy && !local.clouds.length &&
    !row.continuedSavedCopy && !row.savedCopyRunRef &&
    !row.cloud && !row.remoteProjection && !row.accountProjection && !row.accountConversation &&
    (!row.cached || isLocalImport(row)) && row.adapterId !== 'account-sync' && !row.source &&
    (!(row.importedHistory || row.importDigest) || isLocalImport(row)) &&
    !row.sourceSessionId && !row.sourceClientId && !row.sourceLocalId &&
    (!row.location || row.location === 'local') && (!row.locationMode || row.locationMode === 'local');
}
function ordinaryDeviceChat(row, local) {
  return isDeviceChat(row, local) && local.kind === 'ordinary' &&
    !row.deviceTransferId && !row.importedHistory && !row.importDigest;
}
function requestsAccountContext(options) {
  return Boolean(options.taskRef || options.taskId || options.taskSession || options.requireTaskBinding ||
    options.taskExecution || options.acceptanceSession || options.acceptanceExecutionSession ||
    options.reworkSession || options.projectId || options.repoId || options.memoryIds?.length ||
    options.plugins?.length || options.pluginIds?.length || options.initialPlugins?.length ||
    options.skills?.length || options.libraryItemIds?.length || options.contextPrompts?.length ||
    options.pluginEditId || options.appRequestId || options.nativeRelay || options.nativeRelayGuard ||
    options.intent === 'goal' || options.mode === 'goal' || options.goal || options.acceptance);
}
function usesDeviceChatContext(app, options, indexedRow, nativeRow) {
  if (requestsAccountContext(options)) return false;
  if (!options.chatId) return !options.cloud && !options.remoteProjection && !options.accountProjection &&
    !options.accountConversation && (!options.locationMode || options.locationMode === 'local');
  if (!indexedRow || indexedRow.workOnly || nativeRow?.workOnly) return false;
  const row = require('./history-evidence.cjs').mergeNativeEvidence(indexedRow, nativeRow);
  return ordinaryDeviceChat(row, classifyLocal(app, indexedRow.id, row));
}
function assertClassifiedReadable(app, id, captured, row, classified, desktop = false) {
  if (!id || typeof id !== 'string' || id.length > 512 || (row.id || row.sessionId) !== id)
    throw Error('会话标识无效');
  const local = classified || classifyLocal(app, id, row);
  if (local.invalid) throw Error('无法读取会话归属记录，请重新打开 SoduWork');
  const deviceChat = desktop && isDeviceChat(row, local);
  if (!captured.readScope && !deviceChat) throw Error('请先登录 SoduWork 后查看会话');
  if (row.remoteProjection === true || row.accountProjection === true || row.accountConversation === true ||
      (!row.localReplica && row.adapterId === 'account-sync') || row.cloud === true)
    return assertClassifiedOwner(app, id, captured, row, {}, local);
  const hub = origin(captured.identity?.hub);
  const provenance = row.creator || (row.cached && row.source?.account ? row.source : null);
  // Local attribution selects a clean execution context when the original
  // account is unavailable. It grants no business permissions.
  const recordHubs = new Set();
  const creatorOwner = provenance?.account && accountOwner(provenance.account);
  let proven = false;
  if (provenance) {
    const creatorHub = origin(provenance.hub);
    if (!creatorOwner || !creatorHub || (!deviceChat && (creatorOwner !== captured.owner || creatorHub !== hub)))
      throw Error('这条会话属于另一个账号或服务，请切回原账号');
    recordHubs.add(creatorHub);
    proven = true;
  }
  // Check all persisted aliases for conflicting owners. Missing aliases do not
  // create ownership; immutable capture/import provenance can own a read-only copy.
  const owners = [...nativeOwners(row)];
  if (deviceChat) owners.push(...local.authority);
  if (row.workOwner) owners.push(row.workOwner);
  for (const alias of deviceChat ? local.ids : new Set([id, ...(row.historyAliasIds || [])])) {
    const indexed = captured.ownership?.(alias) || local.ownership(alias);
    const records = indexed ? indexed.records.slice() : ['session-memory-bindings', 'requirement-session-context', 'conversation-runtime-segments']
      .map(directory => saved(app, directory, alias)).filter(Boolean);
    const legacy = indexed ? indexed.legacy : legacyOwner(app, alias);
    if (legacy && !validLegacyOwner(legacy, alias))
      throw Error('无法读取会话归属记录，请重新打开 SoduWork');
    if (legacy) records.push(legacy);
    for (const record of records) {
      owners.push(record.owner);
      if (record.hub) {
        const recordHub = origin(record.hub);
        recordHubs.add(recordHub);
        if (!recordHub || (!deviceChat && recordHub !== hub)) throw Error('这条会话属于另一个账号或服务，请切回原账号');
        proven = true;
      }
    }
  }
  if (deviceChat) {
    const originalOwner = creatorOwner || owners.find(Boolean);
    // A bare inventory placeholder cannot establish that a transcript exists.
    if (!originalOwner && !row.nativeHistory && !row.deviceHistory)
      throw Object.assign(Error('无法确认这条会话的本机来源'), { code: 'HISTORY_OWNER_MISSING' });
    const active = captured.authenticated || captured.readScope && ordinaryDeviceChat(row, local);
    const sameContext = active && originalOwner && (!creatorOwner || creatorOwner === captured.owner) &&
      recordHubs.size === 1 && recordHubs.has(hub) && owners.every(owner => owner &&
        (owner === captured.owner || runtime.scopeMatches(owner, captured.identity, captured.candidates)));
    if (!sameContext) return { sharedOnDevice: true, originalOwner };
    return;
  }
  if (!captured.readScope || recordHubs.size && !recordHubs.has(hub)) throw Error('这条会话属于另一个账号或服务，请切回原账号');
  if (creatorOwner && creatorOwner !== captured.owner) throw Error('这条会话属于另一个账号或服务，请切回原账号');
  if (owners.some(owner => !owner || owner !== captured.owner &&
      !runtime.scopeMatches(owner, captured.identity, captured.candidates)))
    throw Error('这条会话属于另一个账号或服务，请切回原账号');
  // Older environment fingerprints can prove their original Hub without
  // rewriting the archive. A newer account-only fingerprint cannot do so.
  if (!proven) for (const candidate of captured.candidates || []) {
    if (origin(candidate.hub) !== hub) continue;
    try { if (owners.includes(runtime.legacyScope(hub, candidate.clientId, captured.identity))) proven = true; }
    catch (_) { /* Expired tokens cannot establish new legacy provenance. */ }
  }
  if (!proven) {
    if (owners.length) {
      const error = Error('这条旧会话缺少服务归属信息，原文件已保留，暂时无法读取');
      error.code = 'HISTORY_HUB_MISSING'; throw error;
    }
    const error = Error('无法确认这条会话属于当前账号，请明确导入后再查看');
    error.code = 'HISTORY_OWNER_MISSING'; throw error;
  }
  if (local.kind === 'protected' || row.cached)
    assertClassifiedOwner(app, id, captured, row, { readOnly: true }, local);
}
function origin(value) { try { return new URL(value).origin; } catch (_) { return ''; } }
const signedOutActor = Object.freeze({ identity: null, owner: '', readScope: '', authenticated: false, candidates: Object.freeze([]) });
function accountOwner(account) {
  return crypto.createHash('sha256').update('soduwork-account\0' + account).digest('hex').slice(0, 32);
}
function assertHistoryViewer(captured, viewer) {
  if (!viewer || typeof viewer.user !== 'string' || !viewer.user || origin(viewer.hub) !== origin(captured.identity?.hub) ||
      crypto.createHash('sha256').update('soduwork-account\0' + viewer.user).digest('hex').slice(0, 32) !== captured.owner)
    throw Error('账号已切换，请在当前账号重新打开会话');
}
function readScope(identity, trustedOwner = '') {
  let owner = trustedOwner;
  try { owner = runtime.scope(identity); } catch (_) {}
  const hub = origin(identity?.hub);
  return /^[a-f0-9]{32}$/.test(owner) && hub ? crypto.createHash('sha256').update(JSON.stringify([hub, owner])).digest('hex') : '';
}
function assertLocalMutation(app, id, captured = actor(app), row = {}) {
  const local = classifyLocal(app, id, row);
  if (isDeviceChat(row, local)) return assertClassifiedReadable(app, id, captured, row, local, true);
  if (local.kind !== 'ordinary' &&
      (!captured.owner || runtime.scope(captured.identity) !== captured.owner))
    throw Error('请先登录 SoduWork 后查看会话');
  assertClassifiedReadable(app, id, captured, row, local);
}
function authorizedRows(app, rows, identity, desktop = false, captured = actor(app, identity)) {
  const metadata = metadataReader(app, true);
  return filterVisible(app, rows, captured, row => classify(app, row.sessionId || row.id, row, metadata), desktop);
}
const publicRow = ({ workOwner, historyNativeOwners, ...row }) => row;
function visible(app, rows, identity, desktop = false, captured) {
  return authorizedRows(app, rows, identity, desktop, captured).map(publicRow);
}
const visibleOnDevice = (app, rows, identity) => visible(app, rows, identity, true);
async function visibleAsync(app, rows, identityOf) {
  const metadata = metadataReader(app, true), classified = new Map();
  for (let index = 0; index < rows.length; index++) {
    if (index % 32 === 0) await new Promise(resolve => setImmediate(resolve));
    const row = rows[index];
    classified.set(row, classify(app, row.sessionId || row.id, row, metadata));
  }
  // Metadata discovery may yield to an account switch. Apply its authority only
  // once all batches are ready, using the identity that will receive the page.
  return filterVisible(app, rows, actor(app, identityOf()), row => classified.get(row)).map(publicRow);
}
function filterVisible(app, rows, captured, classification, desktop = false) {
  return rows.filter(row => {
    try {
      const id = row.sessionId || row.id;
      assertClassifiedReadable(app, id, captured, row, classification(row), desktop);
      return true;
    }
    catch (_) { return false; }
  });
}
function assertLocalCurrent(app, captured, row, identity) {
  if (captured.readScope) return assertCurrent(app, captured, identity);
  const current = connectionActor(app, identity);
  if (current.readScope || current.epoch !== captured.epoch ||
      current.identity?.hub !== captured.identity?.hub || current.identity?.clientId !== captured.identity?.clientId)
    throw Error('账号已切换，请在当前账号重新打开会话');
}
function assertCurrent(app, captured, identity) {
  assertSameActor(captured, connectionActor(app, identity));
}
function assertSameActor(captured, current) {
  const connection = value => JSON.stringify([origin(value.identity?.hub), String(value.identity?.clientId || '')]);
  if (connection(current) !== connection(captured)) throw Error('账号已切换，请在当前账号重新打开会话');
  if (!captured.owner || current.owner !== captured.owner || current.readScope !== captured.readScope ||
      captured.epoch !== undefined && current.epoch !== captured.epoch)
    throw Error('账号已切换，请在当前账号重新打开会话');
}
module.exports = { ownsHandoff, assertLocalCurrent, assertLocalMutation, actor, assertOwner, assertReadable, assertCurrent, assertSameActor,
  assertHistoryViewer, signedOutActor, assertDeviceReadable, assertDeviceChatReadable,
  isDeviceChat, usesDeviceChatContext, requestsAccountContext, visible, visibleOnDevice,
  authorizedRows, visibleAsync, isOwnerlessNativeArchive, classifyLocal, catalogChecker, readScope };
