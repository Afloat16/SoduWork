'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const access = require('./history-access');
const { accountId } = require('../device-auth-request');
const { conversationTranscriptEntries } = require('./conversation-transcript.cjs');
const { incompleteReason } = require('./conversation-body.cjs');
const executionOutcome = require('./execution-outcome.cjs');
const { mergeNativeEvidence } = require('./history-evidence.cjs');
const { capturedCopyId, automaticAccountCache, automaticCloudCache } = require('./history-cache-policy.cjs');
const messageDigests = new WeakMap();
function messageDigest(messages) {
  if (!Array.isArray(messages)) return '';
  if (!messageDigests.has(messages))
    messageDigests.set(messages, crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex'));
  return messageDigests.get(messages);
}

function cloudCacheSourceId(row, identity) {
  const source = row.source;
  if (!automaticCloudCache(row) || source.account !== accountId(identity)) return '';
  try { if (new URL(source.hub).origin !== new URL(identity.hub).origin) return ''; }
  catch (_) { return ''; }
  return source.id;
}

function isCachedTaskHistory(row, identity) {
  return row?.historyProtection === 'account' && row.adapterId !== 'account-sync' &&
    !row.cloud && !row.remoteProjection && !row.accountProjection && !row.accountConversation &&
    typeof row.taskId === 'string' && row.taskId.length > 0 &&
    cloudCacheSourceId(row, identity) === 'task-execution:' + row.taskId;
}
function canFollowSavedExecution(row, identity) {
  if (row?.readOnly !== true || row.canSend !== false) return false;
  if (isCachedTaskHistory(row, identity)) return true;
  // Direct cloud chats also have a Hub task. A cache's creator identifies its
  // reader; only the original connection and explicit ordinary-chat kind prove
  // who can carry a retired direct chat into a private local follow-up.
  const source = cloudCacheSourceId(row, identity);
  if (!source || source.startsWith('task-execution:') || row.historyProtection !== 'account' ||
      row.adapterId === 'account-sync' || row.cloud || row.remoteProjection || row.accountProjection || row.accountConversation ||
      !row.taskId || !identity?.clientId || row.ownerClientId !== identity.clientId ||
      row.workflowKnown !== true || row.workflow !== false) return false;
  try { return row.owner === require('../platform-connections/runtime.cjs').connectionScope(identity); }
  catch (_) { return false; }
}

// Cloud views expose the picker choice separately from the provider's wire
// model and credentials. Only the public selection can seed a local composer.
function savedCloudModelChoice(selection) {
  const publicText = value => typeof value === 'string' && value.length <= 300 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : '';
  const name = publicText(selection?.name);
  const image = require('../../core/model-choice').imageChoice(name);
  if (!name || selection.model?.localOnly || selection.model?.historicalLocal || publicText(selection.model?.id).startsWith('local:') ||
      name.startsWith('local:') || image?.name.trim().startsWith('local:')) return null;
  return { name, providerId: publicText(selection.providerId), label: publicText(selection.model?.label) };
}

// Capture the two labels from one real handle. The caller supplies no
// execution options from this projection, even when the mode says "full".
function localHistoryBadge(app, handle, row, snapshot, actor) {
  const usage = handle.usageIdentity, requirements = require('./requirement-history-preview.cjs');
  const workspace = require('./workspace-binding.cjs');
  if (!actor.authenticated || !actor.readScope || usage?.accountScope !== actor.owner ||
      usage.hub !== actor.identity.hub || usage.clientId !== actor.identity.clientId ||
      !requirements.localRow(row) || requirements.eligible(row) || row.workOnly || row.continuedSavedCopy || row.savedCopyRunRef ||
      row.id !== handle.sessionId || !row.adapterId || row.adapterId !== snapshot.adapterId || handle.adapterId !== row.adapterId ||
      !workspace.at(handle.workspaceBinding, row.cwd) ||
      access.assertDeviceReadable(app, row.id, actor, row)?.sharedOnDevice) return null;
  const segment = require('./runtime-segments').read(app, row.id, true);
  if (segment) {
    if (segment.deviceShared || segment.savedCopy || segment.active.sessionId !== handle.nativeSessionId ||
        segment.active.adapterId !== row.adapterId || typeof segment.active.path !== 'string' || !segment.active.path) return null;
  } else if (row.runtimeConversationId || handle.nativeSessionId && handle.nativeSessionId !== row.id) return null;
  const rules = require('../access-control/policy');
  const { accessPolicy, nextAccessPolicy } = snapshot;
  const policy = nextAccessPolicy?.revision > (accessPolicy?.revision || 0) ? nextAccessPolicy : accessPolicy;
  const previewAccessMode = policy?.schema === rules.SCHEMA && rules.MODES.has(policy.mode) &&
    Number.isSafeInteger(policy.revision) && policy.revision > 0 && workspace.samePath(policy.workspaceRoot, handle.workspaceBinding.cwd)
    ? policy.mode : undefined;
  const selection = snapshot.modelSelection;
  let model = savedCloudModelChoice(selection);
  // A private model's default label can be its wire ID. Only the opaque
  // reference belongs in the index; the mounted view can consult the vault.
  if (require('../pi-session/local-model-runtime-privacy.cjs').OPAQUE_REFERENCE.test(selection?.name))
    model = { name: selection.name, label: '本地模型' };
  if (!model && !previewAccessMode) return null;
  return { scope: actor.readScope, activePath: segment?.active.path || '', previewAccessMode,
    modelName: model?.name, modelLabel: model?.label, modelProviderId: model?.providerId,
    missing: selection?.model?.missing === true };
}

function toolsForWindow(tools, start, end) {
  const groups = new Map();
  for (const tool of tools) {
    const position = Number(tool.after || 0);
    if (position < start || position >= end) continue;
    if (!groups.has(position)) groups.set(position, []);
    groups.get(position).push(tool);
  }
  return groups;
}

// Keep the tool timeline anchored to the same message when a remote view is cached.
function cachedProjectionMessages(snapshot) {
  const messages = snapshot.messages || [];
  const tools = toolsForWindow(snapshot.tools || [], 0, messages.length);
  return messages.flatMap((message, index) => {
    if (!['user', 'assistant'].includes(message.role)) return [];
    const receipts = tools.get(index);
    return [receipts ? { ...message, historyTools: receipts.map(require('../pi-session/tool-detail').project) } : message];
  });
}

function create({ app, session, workRoot, replayTaskCopy, identityOf = () => require('./requirement-context').cachedIdentity(app), store = require('./replica-store.cjs').createWorker(
  path.join(app.getPath('userData'), 'conversation-replicas', 'history.sqlite')) }) {
  const useTailIndex = process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX !== '1';
  const observed = new Map();
  const previewCache = require('./history-preview-cache.cjs').create();
  const receipts = new (require('node:events').EventEmitter)();
  receipts.setMaxListeners(0);
  const artifactUpdates = new (require('node:events').EventEmitter)();
  artifactUpdates.setMaxListeners(0);
  const artifactArchive = require('./device-artifact-archive.cjs');
  void artifactArchive.reclaim(app.getPath('userData')).catch(() => {});
  let closed = false, closing;
  const historyScope = require('./history-scope.cjs');
  const pageBudget = historyScope.createPageBudget();
  const scoped = historyScope.create({ app, store, identityOf, pageBudget });
  // Anonymous windows have a separate catalog and in-flight pages, even when
  // another window has already restored its authenticated or offline owner.
  const signedOut = historyScope.create({ app, store, actorOf: () => access.signedOutActor, pageBudget });
  const ordinaryDeviceChat = row => !row.cached && !row.historyProtection && access.usesDeviceChatContext(app, { chatId: row.id }, row);
  // Ordinary Pi chats can have only the immutable creator and Hub. Device
  // sharing alone must never authorize a private source file.
  function allowsReplyFiles(row, actor = scoped.actor()) {
    if (!row.workOwner && !row.creator) return false;
    try {
      access.assertReadable(app, row.id, actor, row);
      return true;
    } catch { return false; }
  }
  const deviceHistory = require('./device-history.cjs').create({ app, session, store, resolve, identityOf, register, workRoot,
    onToolsSettled: id => receipts.emit(id),
    onArtifactsChanged: (id, restored) => artifactUpdates.emit(id, restored),
    allowsArtifacts: ordinaryDeviceChat, usesDeviceDialogue: ordinaryDeviceChat, allowsReplyFiles,
    authorize: row => access.assertOwner(app, row.id, scoped.actor(), row),
    authorizeContinuation: row => {
      const captured = scoped.actor(), local = access.classifyLocal(app, row.id, row);
      if (access.isDeviceChat(row, local)) access.assertDeviceReadable(app, row.id, captured, row, local);
      else access.assertOwner(app, row.id, captured, row);
    },
    requiresNativeEvidence: row => !row.deviceTransferId &&
      access.assertDeviceReadable(app, row.id, scoped.actor(), row)?.sharedOnDevice === true,
    guard(row, capturingTurn) {
      const captured = scoped.actor();
      let evidence = row;
      return nativeRow => {
        try {
          evidence = mergeNativeEvidence(evidence, nativeRow);
          const current = capturingTurn ? scoped.captureActor(captured, () => ordinaryDeviceChat(evidence)) : currentActor(captured);
          if (!capturingTurn) access.assertLocalCurrent(app, captured, row, identityOf());
          access.assertDeviceReadable(app, row.id, current, evidence);
        } catch (error) { error.historyAccessFailure = true; throw error; }
      };
    } });
  const localReader = require('../app-readonly-history.cjs').create({ app,
    session: new Proxy(session, { get: (target, key) => key === 'archivedConversation'
      ? (_app, id) => store.get(id) : target[key] }), localOnly: true,
    access: { actor: () => scoped.actor(), assertCurrent: (_app, actor) => scoped.guard(actor), assertOwner: access.assertDeviceReadable } });
  const accountReader = require('../app-readonly-history.cjs').create({ app,
    session: new Proxy(session, { get: (target, key) => key === 'archivedConversation'
      ? (_app, id) => store.get(id) : target[key] }), localOnly: true,
    access: { actor: () => scoped.actor(), assertCurrent: (_app, actor) => scoped.guard(actor), assertOwner: access.assertReadable } });
  function currentActor(captured) {
    const current = scoped.guard(captured);
    if (captured.readScope) access.assertSameActor(captured, current);
    return current;
  }
  const isNative = row => row && !row.accountProjection && !row.remoteProjection && !row.cloud;
  async function register(rows, options) {
    const result = [];
    for (let i = 0; i < rows.length; i += 200) result.push(...await store.register(rows.slice(i, i + 200), options));
    return result;
  }
  let upgradeEpoch, upgradeWork;
  function upgradeStoredReceipts(actor) {
    if (!actor.readScope || !store.archiveUpgradePage || upgradeEpoch === actor.historyEpoch || closed) return;
    upgradeEpoch = actor.historyEpoch;
    const previous = upgradeWork;
    upgradeWork = (async () => {
      await previous;
      let after = '';
      while (!closed && upgradeEpoch === actor.historyEpoch) {
        await new Promise(resolve => setImmediate(resolve));
        scoped.guard(actor);
        const rows = await store.archiveUpgradePage(after);
        if (!rows.length) break;
        for (const row of rows) {
          if (closed) return;
          scoped.guard(actor);
          after = row.id;
          if (!scoped.readable(row, actor) || !ordinaryDeviceChat(row)) continue;
          try { await deviceHistory.saved(row.id, { onlyUpgrade: true, verify: () => scoped.guard(actor) }); }
          catch (_) { /* The next launch or an explicit read retries while source files remain. */ }
        }
      }
    })().catch(() => { if (upgradeEpoch === actor.historyEpoch) upgradeEpoch = undefined; });
  }
  async function projectRows(rows, archived = false, records) {
    const native = [], discovered = rows.filter(isNative);
    for (let offset = 0; offset < discovered.length; offset += 200) {
      const batch = discovered.slice(offset, offset + 200);
      // Discovery must not fill the worker's entire request queue before a
      // foreground delete can be admitted. Transfer predecessors are native
      // identities, so this indexed lookup never follows remote origin aliases.
      const existing = await store.nativeRows(batch.map(row => row.id), { includeDeleted: true });
      const previousRows = new Map();
      for (const row of existing) for (const id of [row.id, ...row.historyAliasIds]) previousRows.set(id,row);
      for (const row of batch) {
        const previous = previousRows.get(row.id);
        if (previous?.deviceTransferId &&
            require('./runtime-segments').read(app, previous.id)?.deviceTransferId !== previous.deviceTransferId) {
          native.push(previous); continue;
        }
        const record = records ? records.get(row.id) : require('./runtime-segments').read(app, row.id);
        native.push({ ...require('./acceptance-session').projectHistory(app, row),
          accountConversation: false, accountProjection: false,
          archived: row.archived === true || session.isArchived?.(app, row.id) === true ||
          (archived && (!row.adapterId || row.adapterId === 'pi')), historyAliasIds: [...new Set([
          ...(row.historyAliasIds || []), ...[...(record?.segments || []), record?.active].filter(Boolean).map(part => part.sessionId),
        ])].filter(id => id !== row.id) });
      }
      if (offset + batch.length < discovered.length) await new Promise(resolve => setImmediate(resolve));
    }
    for (const row of native) if (row.historyAliasIds.length) await store.join(row.id, row.historyAliasIds);
    let registered = await register(native);
    const actor = scoped.actor();
    const repaired = [];
    for (let offset = 0; offset < registered.length; offset += 32) {
      repaired.push(...await Promise.all(registered.slice(offset,offset + 32).map(async row => {
        const recovered = executionOutcome.recover(row);
        if (!recovered || row.state === recovered.state && row.status === recovered.status && row.live === false) return row;
        try { access.assertLocalMutation(app, row.id, actor, row); } catch (_) { return row; }
        scoped.guard(actor);
        const [saved] = await register([recovered], { expectedRevision: row.revision });
        scoped.guard(actor); return saved;
      })));
    }
    registered = repaired;
    registered = registered.filter(Boolean);
    upgradeStoredReceipts(actor);
    const byId = new Map();
    for (const row of registered) for (const id of [row.id, ...row.historyAliasIds]) byId.set(id, row);
    const projected = rows.map(row => byId.get(row.id) || row).filter(row => !row.deleted && (row.archived === true) === archived);
    // The scheduling and presentation filters run synchronously on the same
    // rows. Discard this batch's ownership snapshot before any other request.
    const visible = scoped.readableSet(new Set([...registered, ...projected]), scoped.guard(actor));
    deviceHistory.schedule(registered.filter(row => visible.has(row)));
    return projected.filter(row => visible.has(row));
  }
  async function resolveRaw(id) {
    let row = await store.get(id);
    if (row && !automaticAccountCache(row)) return row;
    if (row && isLocalIdentity(row, id)) return null;
    // Retired remote locators cannot shadow an actual native archive while
    // its local index is still being rebuilt after a restart.
    if (/^(?:acct-|cloud-execution:|task-execution:)/.test(id)) return null;
    const pi = await session.historyEntry?.(app, id, { strict: true });
    if (pi?.ok && pi.entry?.path) {
      if (pi.entry.id !== id) throw Error('本地会话记录不匹配，请刷新后重试');
      return (await register([{ ...pi.entry, id, adapterId: 'pi', cloud: false }]))[0];
    }
    const native = await session.archivedConversation(app, id, { nativeOnly: true, strict: true });
    if (!isNative(native)) return null;
    return (await register([native]))[0];
  }
  async function promoteSavedCopy(record, identity) {
    const captured = scoped.actor(), { id, savedCopy } = record;
    const segments = require('./runtime-segments');
    if (!captured.authenticated || segments.scope(identity) !== captured.owner) throw Error('请重新登录后打开会话');
    segments.assertOwner(app, record, identity);
    const row = await store.get(id);
    access.assertReadable(app, id, currentActor(captured), row);
    if (row.id !== id || row.deleted || !isDeepStrictEqual(row.source, savedCopy))
      throw Error('这条会话的来源已变化，请重新打开');
    if (row.continuedSavedCopy) return row;
    if (!canFollowSavedExecution(row, identity)) throw Error('无法确认历史会话来源');
    const [updated] = await register([{ ...segments.row(record), id, cached: false, continuedSavedCopy: true,
      historyProtection: 'account', creator: row.creator, source: row.source, savedCopyRunRef: record.savedCopyRunRef, locationMode: 'local', location: 'local',
      historyAliasIds: [record.active.sessionId] }], { continueSavedCopy: true });
    if (!updated?.continuedSavedCopy || updated.deleted) throw Error('历史记录已变化，请重新打开');
    scoped.guard(captured);
    return updated;
  }
  async function prepareSavedContinuation(id) {
    const captured = scoped.actor(), row = await resolve(id, captured);
    const current = currentActor(captured);
    if (!row || row.deleted || row.id !== id || !current.authenticated || !canFollowSavedExecution(row, current.identity))
      throw Error('无法确认历史会话来源，请重新打开');
    access.assertReadable(app, id, current, row);
    const { prefix, runRef } = await store.savedCopyPrefix(id, row.revision);
    scoped.guard(captured);
    return { row: { id, adapterId: row.adapterId, title: row.title }, prefix, savedCopy: row.source, savedCopyRunRef: runRef };
  }
  async function resolve(id, captured = scoped.actor()) {
    const row = await resolveRaw(id);
    const current = currentActor(captured);
    if (!row || !scoped.readable(row, current)) return null;
    // A crash after the manifest commit can precede the catalog transaction.
    if (current.authenticated && canFollowSavedExecution(row, current.identity)) {
      const record = require('./runtime-segments').read(app, row.id, true);
      if (record?.savedCopy) return promoteSavedCopy(record, current.identity);
    }
    return row;
  }
  async function lifecycle(id, action, identity, options) {
    const captured = scoped.actor();
    if (identity && access.readScope(identity) !== captured.readScope) throw Error('账号或服务已切换，请重新读取会话');
    const row = await resolve(id, captured);
    if (!row) return null;
    if (!isLocalIdentity(row, id)) return null;
    access.assertLocalCurrent(app, captured, row, identityOf());
    if (!options?.desktop) access.assertReadable(app, row.id, captured, row);
    access.assertLocalMutation(app, row.id, captured, row);
    for (const alias of [row.id, ...row.historyAliasIds]) {
      if (session.findBySessionId(alias)?.inFlight?.()) throw Error('这条会话还在执行，完成或停止后再操作');
    }
    scoped.guard(captured);
    const result = await store.lifecycle(row.id, action, { account: accountId(captured.identity),
      hub: captured.identity?.hub, device: captured.identity?.clientId }, options);
    if (result?.ok && action === 'delete' && !row.cached) {
      await artifactArchive.detach(app.getPath('userData'), row.id);
    }
    scoped.guard(captured); return result;
  }
  async function deleteCloudCaches(sourceIds, { taskId, identity } = {}) {
    const captured = scoped.actor(), ids = [...new Set(sourceIds)], removed = [];
    if (identity && access.readScope(identity) !== captured.readScope) throw Error('账号或服务已切换，请重新读取会话');
    for (let offset = 0; offset < ids.length; offset += 200) {
      const batch = ids.slice(offset, offset + 200);
      const copies = await store.sourceCopies(batch);
      currentActor(captured);
      for (const copy of copies) {
        if (copy.deleted || (taskId && copy.taskId !== taskId)) continue;
        // Reuse the display proof: an import or explicitly saved copy is not
        // the automatic cache, even when it points at the same cloud source.
        if (!batch.includes(cloudCacheSourceId(copy, captured.identity))) continue;
        currentActor(captured);
        const result = await lifecycle(copy.id, 'delete', captured.identity, { preserveCopies: true });
        currentActor(captured);
        if (!result?.ok) throw Error('清理云端会话的自动缓存失败，请重试');
        removed.push(copy.id);
      }
    }
    return removed;
  }
  async function accountDisplayLinks(items, identity) {
    if (!identity?.clientId || !identity?.session || !accountId(identity)) return [];
    const account = accountId(identity);
    let hub;
    try { hub = new URL(identity.hub).origin; } catch (_) { return []; }
    const sources = new Map();
    for (const item of items || []) {
      if (!item?.id || item.deleted || item.sourceClientId !== identity.clientId || !item.sourceSessionId) continue;
      const id = String(item.sourceSessionId);
      if (!sources.has(id)) sources.set(id, []);
      sources.get(id).push(String(item.id));
    }
    const ids = [...sources.keys()], links = [], captured = access.actor(app, identity);
    for (let offset = 0; offset < ids.length; offset += 200) {
      // Keep display identity after a local deletion so its account directory
      // row cannot reappear as an unrelated conversation. This does not join
      // lifecycle aliases or mutate the account original.
      const rows = await store.nativeRows(ids.slice(offset, offset + 200), { includeDeleted: true });
      for (const row of rows) {
        if (!isNative(row) || row.cached) continue;
        // A display join uses the same original Hub/account provenance as the
        // archive read boundary, plus existing execution-owner conflict checks.
        if (row.creator?.account !== account) continue;
        try { if (new URL(row.creator.hub).origin !== hub) continue; }
        catch (_) { continue; }
        try { access.assertOwner(app, row.id, captured, row); }
        catch (_) { continue; }
        for (const alias of [row.id, ...(row.historyAliasIds || [])])
          for (const accountId of sources.get(alias) || []) links.push([accountId, row.id]);
      }
      // This is metadata-only reconciliation, never a native SDK/archive scan.
      // Yield between batches even when a large directory matches local history.
      if (offset + 200 < ids.length) await new Promise(resolve => setImmediate(resolve));
    }
    return links;
  }
  async function remoteLifecycle(rows, identity = require('./requirement-context').cachedIdentity(app)) {
    const remote = rows.filter(row => row.cloud || row.remoteProjection || row.accountProjection);
    if (!remote.length) return [];
    const owner = accountId(identity);
    if (!owner || !identity?.hub) return [];
    let hub;
    try { hub = new URL(identity.hub).origin; } catch (_) { return []; }
    const bySource = new Map(), byTask = new Map(), states = new Map();
    const add = (index, id, row) => {
      if (!id) return;
      if (!index.has(id)) index.set(id, new Set());
      index.get(id).add(row);
    };
    for (const row of remote) {
      for (const id of [row.id, ...(row.historyAliasIds || [])]) add(bySource, id, row);
      add(byTask, row.taskId, row);
    }
    const sourceIds = [...bySource.keys()], taskIds = [...byTask.keys()];
    for (let offset = 0; offset < Math.max(sourceIds.length, taskIds.length); offset += 200) {
      const copies = await store.remoteLifecycleRows({ account: owner,
        sourceIds: sourceIds.slice(offset, offset + 200), taskIds: taskIds.slice(offset, offset + 200) });
      for (const copy of copies) {
        try { if (new URL(copy.source.hub).origin !== hub) continue; }
        catch (_) { continue; }
        // Deleted copies are excluded by the store: deleting a local transcript
        // must not hide its cloud original. The latest explicit intent wins.
        const matched = new Set([...(bySource.get(copy.source.id) || []), ...(byTask.get(copy.taskId) || [])]);
        for (const row of matched) {
          const previous = states.get(row.id);
          if (!previous || copy.replicaRevision > previous.lifecycleRevision ||
              (copy.replicaRevision === previous.lifecycleRevision && copy.revision >= previous.revision)) {
            states.set(row.id, { id: row.id, archived: copy.archived, deleted: false,
              lifecycleRevision: copy.replicaRevision, revision: copy.revision });
          }
        }
      }
    }
    return [...states.values()];
  }
  async function read(id, options = {}, captured = scoped.actor(), openingBody, desktopPreview = false) {
    const row = await resolve(id, captured);
    if (!row || row.deleted) throw Error('这条会话已经不存在了');
    access.assertLocalCurrent(app, captured, row, identityOf());
    access.assertDeviceReadable(app, row.id, currentActor(captured), row);
    let accountEvidence = row;
    const verify = options.accountOnly === true ? nativeRow => {
      accountEvidence = mergeNativeEvidence(accountEvidence, nativeRow);
      access.assertReadable(app, row.id, currentActor(captured), accountEvidence);
    } : undefined;
    verify?.();
    async function verifyCurrent() {
      if (!verify) return;
      const latest = await resolve(row.id, captured);
      if (!latest) throw Error('会话归属已变化，请重新打开');
      access.assertReadable(app, latest.id, currentActor(captured), latest);
    }
    const after = Number(options.after || 0);
    if (!Number.isSafeInteger(after) || after < 0) throw Error('Invalid local history cursor');
    if (row.cached) {
      const page = await store.messages(row.id, { after: after - 1, limit: options.limit || 100 });
      if (!await resolve(row.id, captured)) throw Error('会话归属已变化，请重新打开');
      access.assertLocalCurrent(app, captured, row, identityOf());
      await verifyCurrent();
      return { ...page, nextCursor: page.next == null ? null : page.next + 1, cursor: page.items.at(-1)?.position + 1 || after };
    }
    const saved = openingBody || await deviceHistory.saved(row.id, { refresh: after === 0, verify,
      allowOversizedPrefix: desktopPreview && !verify });
    scoped.guard(captured);
    verify?.();
    if (saved) {
      const limit = Math.min(200, Math.max(1, options.limit || 100));
      const messages = saved.snapshot.messages, end = Math.min(messages.length, after + limit);
      const groups = toolsForWindow(saved.snapshot.tools, after, end);
      const items = await Promise.all(messages.slice(after, end).map(async (message, index) => ({ ...message,
        position: after + index, id: message.id || row.id + ':' + (after + index),
        ...(message.attachments?.length ? { attachments: await deviceHistory.attachments(message) } : {}),
        historyTools: groups.get(after + index) || [] })));
      scoped.guard(captured);
      await verifyCurrent();
      return { items, format: 'messages', cursor: end, nextCursor: end < messages.length ? end : null,
        coverage: saved.coverage, nativeReadError: saved.nativeReadError };
    }
    // Encode the segment in the cursor so phones and passive desktop views
    // traverse runtime switches without mixing sequence namespaces.
    const span = 1000000000;
    const record = require('./runtime-segments').read(app, row.id);
    const parts = record ? [...new Set([...record.segments, record.active].filter(Boolean).map(part => part.sessionId))] : [row.id];
    const segment = Math.floor(after / span), offset = after % span;
    if (segment >= parts.length) throw Error('Invalid local history segment');
    const page = await (options.accountOnly === true ? accountReader : localReader)('conversations.read', { id: row.id, offset, after: offset,
      limit: options.limit || 100, segmentId: parts[segment] });
    if (!await resolve(row.id, captured)) throw Error('会话归属已变化，请重新打开');
    access.assertLocalCurrent(app, captured, row, identityOf());
    await verifyCurrent();
    const next = page.nextOffset ?? page.nextAfter;
    const cursor = segment * span + (page.cursor ?? offset + (page.items || []).length);
    return { ...page, cursor,
      items: (page.items || []).map(item => ({ ...item, id: parts[segment] + ':' + item.id,
        ...(page.format === 'events' ? { streamId: parts[segment] + ':' + item.streamId, revision: segment * span + Number(item.id) } : {}) })),
      nextCursor: next != null ? segment * span + next : segment + 1 < parts.length ? (segment + 1) * span : null };
  }
  async function previewChoice(row, actor, shared) {
    const segments = require('./runtime-segments'), record = segments.read(app, row.id);
    if (record?.deviceShared ? !segments.matchesExecution(record, actor.owner, actor.identity?.hub) : shared) return null;
    const { historyModel } = require('../local-model-store.cjs');
    const live = session.findBySessionId?.(row.id);
    if (live && !live.localReplica && live.usageIdentity?.accountScope === actor.owner) {
      const snapshot = live.snapshot(), selection = snapshot.modelSelection;
      if (selection?.name) {
        const missing = selection.model?.missing === true;
        const status = missing || selection.model?.unavailable ? { unavailable: true } : historyModel(selection.name);
        return { adapterId: live.adapterId, name: selection.name, label: selection.model?.label || selection.name,
          providerId: selection.providerId, reasoningEffort: snapshot.thinking?.level,
          ...status, ...(missing ? { missing: true } : {}) };
      }
    }
    const active = record?.active;
    const adapterId = active?.adapterId || row.adapterId || 'pi';
    const nativeId = active?.sessionId || row.id;
    if (adapterId === 'pi') {
      const includeProvider = actor.authenticated && !shared;
      const choice = active?.modelName ? { name: active.modelName, providerId: active.modelProviderId } :
        await require('../pi-session/session').archivedModelSelection(app, nativeId, { preview: true, includeProvider });
      const name = choice?.name || '';
      return { adapterId: !shared && choice?.adapterId || adapterId, name, label: name, ...historyModel(name),
        ...(!shared && choice?.thinkingLevel ? { reasoningEffort: choice.thinkingLevel } : {}),
        ...(includeProvider && choice?.providerId ? { providerId: choice.providerId } : {}) };
    }
    const selection = require('./model-selection').savedRunnerChoice(app, nativeId, active);
    return { adapterId, ...selection, label: selection.name, ...historyModel(selection.name) };
  }
  function artifactGuards(row, content, captured, current, replyOnly = false) {
    if (!row || row.deleted || row.cached || !content || !replyOnly && !content.localArtifactHistory || content.historyProtection) return null;
    const received = require('./device-history.cjs').locallyReceivedArtifacts(row, content);
    const { imported, digest, localArtifactHistory } = content;
    let verified = { digest, localArtifactHistory };
    const sameReceipts = (previous = [], latest = [], name, allowPromotion = false) => {
      const byName = new Map(latest.map(item => [name(item), item]));
      const { isDeepStrictEqual } = require('node:util');
      return previous.every(item => {
        const next = byName.get(name(item));
        // Background Pi replay can promote a secondary file to a card while
        // this view is open. The original view retains its narrower metadata.
        if (allowPromotion && item.metadata?.primary === false && next?.metadata?.primary === true)
          return isDeepStrictEqual({ ...item, metadata: { ...item.metadata, primary: true } }, next);
        return isDeepStrictEqual(item, next);
      });
    };
    const retainsArtifacts = latest => {
      const old = localArtifactHistory, next = latest?.localArtifactHistory;
      return next && !latest.historyProtection && latest.imported?.transferId === imported?.transferId &&
        old.root === next.root && old.archive?.generation === next.archive?.generation &&
        sameReceipts(old.items, next.items, item => item.metadata.relative, true) &&
        sameReceipts(old.resources, next.resources, item => item.metadata.relative) &&
        sameReceipts(old.archive?.files, next.archive?.files, item => item.relative);
    };
    function readable(candidate) {
      if (!received) return !imported && ordinaryDeviceChat(candidate);
      if (candidate.deviceTransferId !== imported.transferId) return false;
      access.assertOwner(app, candidate.id, currentActor(captured), candidate);
      return true;
    }
    if (!readable(row)) return null;
    const checkAccess = candidate => {
      current();
      const actor = currentActor(captured);
      if (!received && !imported) {
        access.assertDeviceChatReadable(app, row.id, actor, candidate);
      } else {
        access.assertDeviceReadable(app, row.id, actor, candidate);
        if (!readable(candidate)) throw Error('会话归属已变化，请重新打开成果');
      }
      if (replyOnly && !allowsReplyFiles(candidate, actor)) throw Error('无法确认历史原件归属');
    };
    const guard = () => checkAccess(row);
    const currentArtifacts = async () => {
      const latest = await resolve(row.id, captured);
      if (!latest || latest.deleted || latest.cwd !== row.cwd || !readable(latest))
        throw Error('会话归属已变化，请重新打开成果');
      let evidence = latest;
      if (!received && row.adapterId === 'pi') {
        await require('./device-history-native.cjs').probe({ app, session, row: latest, guard: native => {
          current(); currentActor(captured);
          if (native?.workOnly) throw Error('会话归属已变化，请重新打开成果');
          if (native) evidence = mergeNativeEvidence(evidence, native);
        } });
      }
      const version = await store.deviceHistoryVersion(row.id);
      if (replyOnly && (!version || version !== verified.digest)) throw Error('会话版本已变化');
      if (!version || version !== verified.digest) {
        const saved = await store.deviceHistory(row.id, { summary: true });
        if (!saved?.digest || saved.digest !== version || saved.historyProtection || !saved.localArtifactHistory ||
            saved.imported?.transferId !== imported?.transferId ||
            saved.localArtifactHistory.root !== localArtifactHistory.root)
          throw Error('会话归属或成果版本已变化，请重新打开成果');
        verified = { digest: version, localArtifactHistory: saved.localArtifactHistory, imported: saved.imported };
      }
      if (!received && row.adapterId === 'pi') {
        const fresh = await resolve(row.id, captured);
        if (!fresh || fresh.deleted || fresh.workOnly || fresh.cwd !== row.cwd) throw Error('会话归属已变化，请重新打开成果');
        // Each segment can add restrictions. Check them together against current ownership.
        evidence = mergeNativeEvidence(fresh, evidence);
      }
      checkAccess(evidence);
      return verified;
    };
    async function verifyAccess() {
      const latest = await currentArtifacts();
      if (latest.digest !== digest && !retainsArtifacts(latest))
        throw Object.assign(Error('成果版本已变化，请重新打开成果'), { code: 'ARTIFACT_VERSION_CHANGED' });
    }
    // Group requests from the same gallery frame *before* sampling ownership.
    // Once sampling starts, even a concurrent request needs a fresh check.
    let queued;
    function authorize() {
      if (received || imported || replyOnly || row.adapterId !== 'pi') return verifyAccess();
      return queued ||= new Promise(resolve => setImmediate(() => {
        queued = null;
        resolve(verifyAccess());
      }));
    }
    return { guard, authorize, currentArtifacts, deliveryLink: !replyOnly && require('./delivery-workspace.cjs').historyLinks(row, localArtifactHistory) };
  }
  function bindTurnArtifacts(handle, getId, captured, current, { replyOnly = false, previewRevision, disposed, initial } = {}) {
    const runtime = require('./artifact-runtime');
    let generation;
    async function load(id, version) {
      const row = await resolve(id, captured);
      // select() has just checked the stored generation. Reuse the indexed
      // preview while it is alive; don't pin a second copy of a long dialogue.
      const opened = initial?.body.deref();
      const content = opened?.digest === version && deviceHistory.indexVersion(opened.snapshot?.messages) === version
        ? opened : await store.deviceHistory(id, { summary: true });
      if (content?.digest !== version || !row) return null;
      // A reader for this exact preview already checks its account, row and
      // archive. Wrapping that guard again scans every manifest twice per file.
      const existing = initial?.version === version && isDeepStrictEqual(initial.row, row) ? initial.guards : null;
      const provider = !replyOnly && await archiveProvider(row, content, id, version, existing);
      if (row.id !== id || content.imported || content.historyProtection || !ordinaryDeviceChat(row) ||
          previewRevision !== undefined && messageDigest(content.snapshot?.messages) !== previewRevision)
        return { provider };
      // Reuse the normal archive load. Keep only file metadata, not a second
      // transcript or the private source bytes, in the handle's generation.
      const receipts = { digest: version, localArtifactHistory: content.localArtifactHistory };
      let older;
      if (handle.snapshot?.().history?.messageStart > 0 && store.replyFileIndex) {
        const stored = await store.replyFileIndex(id);
        const history = receipts.localArtifactHistory;
        older = require('./reply-files.cjs').index(id, history?.root || row.cwd, content.snapshot, history?.archive, stored);
      }
      return { provider, row, receipts, older };
    }
    async function archiveProvider(row, content, id, version, existing) {
      let guards = existing || artifactGuards(row, content, captured, current);
      if (!guards && content.historyProtection && !content.imported && content.localArtifactHistory &&
          require('./requirement-history-preview.cjs').eligible(row)) {
        const guard = () => { current(); currentActor(captured); };
        const authorize = async () => {
          guard();
          const latest = await resolve(id, captured);
          if (!require('./requirement-history-preview.cjs').eligible(latest) || latest.cwd !== row.cwd ||
              await store.deviceHistoryVersion(id) !== version) throw Error('成果版本已变化，请重新打开会话');
          access.assertReadable(app, id, currentActor(captured), latest);
        };
        await authorize();
        guards = { guard, authorize, deliveryLink: require('./delivery-workspace.cjs').historyLinks(row, content.localArtifactHistory) };
      }
      if (!guards) return null;
      return require('./artifact-versions.cjs').createReaderProvider(app.getPath('userData'), row.id,
        content.localArtifactHistory.archive, guards.guard, guards.authorize, guards.deliveryLink);
    }
    async function select() {
      current();
      scoped.guard(captured);
      const id = getId();
      if (!id) return;
      const version = await store.deviceHistoryVersion(id);
      if (!version) return;
      if (generation?.id !== id || generation.version !== version)
        generation = { id, version, loading: load(id, version) };
      const selected = generation;
      let loaded;
      try { loaded = await selected.loading; }
      finally { if (!loaded && generation === selected) generation = null; }
      if (!loaded) return;
      const check = () => {
        current();
        scoped.guard(captured);
        if (id !== getId() || generation !== selected) throw Error('成果版本已变化，请重新打开会话');
      };
      check();
      return { ...loaded, check, id };
    }
    if (!replyOnly) runtime.bindTurnArchives(handle, async (scope, verified) => {
      const selection = await select();
      if (!selection?.provider) return [];
      const result = await selection.provider(scope, verified);
      selection.check();
      return result;
    });
    if (!replyOnly && captured.authenticated && captured.readScope) {
      runtime.bindPreviewRecovery(handle, async () => {
        const id = getId(), restored = scoped.actor();
        if (!id || generation?.id !== id || closed || disposed() || !restored.authenticated ||
            restored.historyEpoch === captured.historyEpoch || restored.deviceEpoch !== captured.deviceEpoch) return;
        access.assertSameActor(captured, restored);
        // Never renew the old reader. Reopen only the original device transcript
        // under the current authorization, without enabling continuation.
        const row = await resolve(id, restored);
        if (!row || row.id !== id || !ordinaryDeviceChat(row)) return;
        currentActor(restored);
        const fresh = await open(id, { historyPreview: true, allowContinuation: false }, false);
        if (!fresh) return;
        try {
          currentActor(restored);
          if (closed || disposed() || getId() !== id || !fresh.historyPreview || fresh.sessionId !== id)
            throw Error('会话已关闭，请重新打开成果');
          return fresh;
        } catch (error) {
          await fresh.close();
          throw error;
        }
      });
    }
    runtime.bindReplyFiles(handle, async token => {
      const selection = await select();
      if (!selection?.receipts) return [];
      const { id, row, receipts, older, check } = selection;
      const guards = artifactGuards(row, receipts, captured, check, true);
      if (!guards) return [];
      guards.guard();
      const files = require('./reply-files.cjs');
      const history = receipts.localArtifactHistory;
      const stored = await store.replyFileIndex(id);
      const lookup = () => {
        const snap = handle.snapshot();
        const build = source => files.index(id, history?.root || row.cwd, source, history?.archive, stored);
        const index = build(snap);
        if (older && snap.history?.messageStart > 0)
          for (const [key, entry] of older) if (entry.link.messageIndex < snap.history.messageStart) index.set(key, entry);
        return index;
      };
      const index = lookup();
      guards.guard();
      if (!token) return [...index.values()].map(item => item.link);
      const entry = index.get(token);
      if (!entry) throw Error('无法确认历史原件');
      await guards.authorize();
      const text = await files.read(app.getPath('userData'), id, store, entry.file);
      await guards.authorize();
      if (!lookup().has(token)) throw Error('会话已变化');
      return { text, relative: entry.link.relative };
    });
  }
  function bindContinuationArtifacts(handle, recovery, current) {
    if (!recovery?.artifactHistory?.archive?.files?.length) return;
    const { id, deviceTransferId } = recovery.row, captured = scoped.actor();
    const receipts = new Map(recovery.artifactHistory.archive.files.map(file => [file.relative, file.sourceStamp]));
    const same = require('./runtime-artifacts.cjs').same;
    let digest, reader;
    require('./artifact-runtime').bindContinuationArchive(handle, async () => {
      current();
      scoped.guard(captured);
      const version = await store.deviceHistoryVersion(id);
      if (!version) return null;
      if (digest === version) return reader;
      const row = await resolve(id, captured), content = await store.deviceHistory(id, { summary: true });
      if (!row || row.deviceTransferId !== deviceTransferId || content?.digest !== version) return null;
      const guards = artifactGuards(row, content, captured, current);
      if (!guards) return null;
      const records = content.localArtifactHistory;
      const accepted = rows => (rows || []).filter(row => same(row.stamp, receipts.get(row.metadata.relative)));
      // Bind only receipts carried across this continuation. A later generation may
      // move their bytes, but it cannot grant this handle access to additional files.
      const saved = require('./device-artifact-archive.cjs').projection(app.getPath('userData'), id,
        { ...records, items: accepted(records.items), resources: accepted(records.resources) });
      reader = saved?.items.length ? require('./device-history-artifacts.cjs').view(
        saved.root, saved, guards.guard, guards.authorize) : null;
      if (reader) reader.deliveryLink = guards.deliveryLink;
      digest = version;
      return reader;
    });
  }
  async function previewBody(row, captured, historyPreview, allowContinuation) {
    let stored;
    const normal = async (previewImages = false) => {
      let body = await deviceHistory.saved(row.id, { refresh: true, preferRecorded: true,
        previewImages,
        continuationPreview: historyPreview && allowContinuation, allowOversizedPrefix: historyPreview,
        onStoredBody: body => { stored = body; } });
      if (historyPreview && allowContinuation && stored && row.adapterId === 'pi' &&
          await require('./oversized-pi-preview.cjs').outgrewReplica(app, row, body))
        return { ...body, nativeReadError: { code: 'HISTORY_TOO_LARGE',
          reason: '历史超过本机完整保存上限，原档案保持不变' } };
      if (historyPreview && allowContinuation && stored && row.adapterId !== 'pi' && body?.coverage?.complete &&
          !body.nativeReadError && !body.historyProtection && !body.imported && body.coverage.sources?.length === 1 &&
          body.coverage.sources[0].adapterId === row.adapterId && body.coverage.sources[0].id === row.id) {
        try { await require('./oversized-runner-history.cjs').assertFits(app, row.id, row.adapterId, () => currentActor(captured)); }
        catch (error) {
          if (error.historyAccessFailure) throw error;
          body = { ...body, nativeReadError: { code: error.code, reason: error.message } };
        }
      }
      if (historyPreview && row.adapterId && row.adapterId !== 'pi' && stored &&
          body?.nativeReadError?.code === 'HISTORY_TOO_LARGE' && body.coverage?.sources?.length === 1 &&
          body.coverage.sources[0].id === row.id && body.coverage.sources[0].adapterId === row.adapterId &&
          !await require('./oversized-runner-history.cjs').settled(row.id, () => currentActor(captured)))
        return { ...body, nativeReadError: { code: 'RUNNER_HISTORY_BUSY', reason: '执行队列状态尚未确认，当前仅供查看。' } };
      return body;
    };
    previewCache.select(captured.historyEpoch);
    if (!historyPreview || !useTailIndex || !store.previewGeneration || row.adapterId !== 'pi' ||
        row.deviceTransferId || !captured.readScope || !ordinaryDeviceChat(row) ||
        access.assertDeviceReadable(app, row.id, currentActor(captured), row)?.sharedOnDevice) return normal();
    const version = await store.previewGeneration(row.id);
    const scope = captured.historyEpoch, key = JSON.stringify([row.id, allowContinuation]);
    currentActor(captured);
    const cached = previewCache.get(key, scope, JSON.stringify(version));
    const native = require('./device-history-native.cjs');
    const currentStamp = cached && await native.currentPreviewSource(app, row, cached.body.coverage.sources[0], cached.sourceStamp);
    const history = cached?.body.localArtifactHistory;
    // On an unchanged archive rebind returns the original receipts. A moved,
    // edited or missing file must go through the regular recovery path.
    if (currentStamp && (!history?.archive ||
        await artifactArchive.rebind(app.getPath('userData'), row.id, history, () => currentActor(captured)) === history)) {
      const latest = await resolve(row.id, captured);
      if (latest && !latest.deleted && ordinaryDeviceChat(latest) &&
          !access.assertDeviceReadable(app, row.id, currentActor(captured), latest)?.sharedOnDevice &&
          JSON.stringify(await store.previewGeneration(row.id)) === JSON.stringify(version)) {
        currentActor(captured);
        cached.sourceStamp = currentStamp;
        return cached.body;
      }
    }
    if (cached) previewCache.discard(key, cached);
    const body = await normal(true);
    const source = body?.coverage?.sources?.[0], artifacts = body?.localArtifactHistory;
    // Never skip a pending backup, native evidence upgrade or incomplete turn.
    const completeArchive = artifacts?.archive?.version === 1 && artifacts.archive.files?.length &&
      !artifacts.archive.omitted && !artifacts.archive.pendingFiles?.length && source?.artifactEvidenceVersion >= 3 &&
      !artifacts.items?.some(item => item.source?.pendingTurn) && !artifacts.resources?.some(item => item.source?.pendingTurn);
    // An ambiguous tool id forces a full read. The compact row's length then
    // excludes image bytes and cannot be used to budget the hydrated payload.
    const inlineImages = stored?.snapshot?.tools?.some(tool => tool?.readImages?.some?.(image => image?.data?.length >= 4096));
    if (!inlineImages && version && previewCache.accepts(version.bytes * 3) && stored?.digest === version.digest && version.digest === body?.digest && body.coverage?.complete &&
        !body.historyProtection && !body.nativeConflict && !body.nativeReadError && !body.imported && !body.localArtifactsPending &&
        !body.pendingUserTail && !body.unconfirmedUserTail && !body.requirementOrdinarySeed &&
        !artifacts?.archivePending && (completeArchive || !artifacts?.archive && !artifacts?.items?.length && !artifacts?.resources?.length) &&
        !require('./tool-terminal-receipts.cjs').hasUnresolvedTools(body) &&
        source?.id === row.id && source.adapterId === 'pi' && body.coverage.sources.length === 1 &&
        deviceHistory.indexVersion(body.snapshot?.messages) === body.digest) {
      // A journal replay already has a verified physical stamp. A body read
      // solely from SQLite stays a candidate until its first actual reuse.
      const sourceStamp = native.verifiedPreviewStamp(source);
      const after = await store.previewGeneration(row.id);
      // Native replay may refresh the catalog row without changing its text.
      // The next open still verifies its current owner and canonical source.
      if (after && after.digest === version.digest && after.dialogue === version.dialogue &&
          after.external === version.external && after.lifecycle === version.lifecycle) {
        currentActor(captured);
        // Charge for parsed objects as well as string data. No full-body
        // serialization or clone is needed on subsequent visits.
        previewCache.set(key, scope, JSON.stringify(after), after.bytes * 3, sourceStamp, stored);
      }
    }
    return body;
  }
  function bindInputDirectory(view, row, captured) {
    if (!view) return view;
    const workspaces = require('./workspace-binding.cjs');
    const { localRow } = require('./requirement-history-preview.cjs');
    const unavailable = () => Error('无法确认这条会话在本机的工作目录');
    let disposed = false;
    function authorize(candidate) {
      const actor = currentActor(captured);
      if (closed || disposed || !localRow(candidate) || candidate.id !== row.id) throw unavailable();
      // Device-wide transcript visibility does not grant access to the original owner's workspace.
      access.assertReadable(app, row.id, actor, candidate);
    }
    const close = view.close;
    view.close = async () => { disposed = true; return close(); };
    async function currentInputOwner() {
      authorize(row);
      const latest = await store.get(row.id);
      authorize(latest);
      return latest;
    }
    view.ownsRunnerInputs = async run => require('./presented-input-attachments.cjs')
      .ownsRunnerInputs(app, await currentInputOwner(), run);
    view.resolveInputDirectory = async (stagingRef, filename) => {
      const latest = await currentInputOwner();
      if (stagingRef) {
        const owners = require('../pi-session/paired-history-inputs.cjs');
        if (!owners.ownsStagingRef({ app, row: latest, ref: stagingRef, filename }))
          throw Error('无法确认此附件目录属于这条会话');
        return '';
      }
      const binding = workspaces.read(app, row.id);
      if (binding) {
        workspaces.check(binding);
        return binding.cwd;
      }
      // Legacy sessions have no identity binding. Require the local native archive
      // to independently corroborate the path before revealing an existing directory.
      const native = await session.archivedConversation(app, row.id, { nativeOnly: true, strict: true, metadataOnly: true });
      const current = await store.get(row.id);
      authorize(current);
      if (!localRow(native) || native.id !== row.id || latest.cwd !== current.cwd) throw unavailable();
      const evidence = mergeNativeEvidence(current, native);
      authorize(native.creator ? { ...evidence, creator: native.creator } : evidence);
      if (workspaces.read(app, row.id)) throw Error('工作目录已变化，请重新打开会话');
      if (native.cwd && (!path.isAbsolute(native.cwd) || current.cwd && !workspaces.samePath(current.cwd, native.cwd)))
        throw unavailable();
      const actual = workspaces.capture(native.cwd);
      if (workspaces.samePath(actual.cwd, native.cwd)) return actual.cwd;
      throw unavailable();
    };
    return view;
  }
  async function openRequirementPreview(row) {
    const captured = scoped.actor();
    const open = async row => {
      const view = await require('./requirement-history-preview.cjs').create({ app, row, captured,
        currentActor, store, session, workRoot, cache: previewCache, attachments: deviceHistory.attachments, materialize: deviceHistory.refresh });
      return bindInputDirectory(view, row, captured);
    };
    try { return await open(row); }
    catch (error) {
      if (error.code !== 'REQUIREMENT_PREVIEW_CHANGED') throw error;
      return open(await resolve(row.id, captured));
    }
  }
  async function open(id, { historyPreview = false, allowContinuation = false, previewReason = '', workspaceRelocationRequired = false,
    ownerHistoryPreview = false } = {}, followReceipts = true) {
    const captured = scoped.actor(), options = { historyPreview, allowContinuation, previewReason, workspaceRelocationRequired, ownerHistoryPreview };
    try { return await prepareOpen(id, options, followReceipts, captured); }
    catch (error) {
      if (error.code !== 'HISTORY_PREVIEW_VERSION_CHANGED') throw error;
      // The first window was never published. Rebuild all derived state once,
      // keeping the original account/connection rather than capturing a new one.
      currentActor(captured);
      return prepareOpen(id, options, followReceipts, captured);
    }
  }
  async function prepareOpen(id, { historyPreview, allowContinuation, previewReason, workspaceRelocationRequired, ownerHistoryPreview }, followReceipts, captured) {
    const row = await resolve(id, captured);
    if (!row || row.deleted) return null;
    const requirements = require('./requirement-history-preview.cjs');
    if (ownerHistoryPreview) {
      if (!historyPreview || allowContinuation || !captured.authenticated || !requirements.localRow(row) ||
          requirements.eligible(row) || row.workOnly || row.continuedSavedCopy || row.savedCopyRunRef) return null;
      access.assertReadable(app, row.id, currentActor(captured), row);
    }
    if (replayTaskCopy && captured.authenticated && isCachedTaskHistory(row, captured.identity) &&
        !(await store.messages(row.id, { limit: 1 })).items.length) {
      const guard = () => access.assertReadable(app, row.id, currentActor(captured), row);
      guard();
      // An offline owner may still open local history if the remote source was
      // retired. Only a complete, currently authorized replay fills the cache.
      const raw = await replayTaskCopy(row.source.id, captured.identity, guard).catch(() => null);
      guard();
      if (raw) {
        const { display, MAX_MESSAGE_BYTES, MAX_REPLAY_BYTES } = require('./history-message.cjs');
        const messages = cachedProjectionMessages(raw).map(message =>
          Buffer.byteLength(JSON.stringify(message)) > MAX_MESSAGE_BYTES ? display(message).row : message);
        if (messages.length && Buffer.byteLength(JSON.stringify(messages)) <= MAX_REPLAY_BYTES)
          await store.cache(row.id, messages, { expectedRevision: row.replicaRevision, onlyIfEmpty: true });
      }
      const latest = await resolve(row.id, captured);
      if (!latest || latest.deleted || !isCachedTaskHistory(latest, currentActor(captured).identity))
        throw Error('这条需求记录已变化，请重新打开会话');
      guard();
    }
    let content = null, bodyMissing = false;
    if (!row.cached) {
      try { content = await previewBody(row, captured, historyPreview, allowContinuation); }
      catch (error) {
        if (historyPreview && !error.historyAccessFailure && error.code === 'HISTORY_TOO_LARGE' && row.adapterId && row.adapterId !== 'pi')
          return require('./oversized-runner-history.cjs').open({ app, row, cause: error, actor: () => currentActor(captured),
            resolve: () => resolve(row.id, captured) });
        if (historyPreview && !error.historyAccessFailure && (error.code === 'HISTORY_TOO_LARGE' ||
            error.code === 'NATIVE_HISTORY_UNAVAILABLE' && error.oversizedCandidate))
          return require('./oversized-pi-preview.cjs').open({ app, session, row, cause: error,
            resolve: () => resolve(row.id, captured), actor: () => currentActor(captured),
            cache: useTailIndex ? previewCache : undefined });
        // A torn final record may be all that survived. Never parse an
        // unverified prefix as a complete transcript or overwrite the archive.
        if (error.code !== 'NATIVE_HISTORY_MISSING' &&
            !(historyPreview && error.incompletePiTail && !error.historyAccessFailure)) throw error;
        bodyMissing = true;
      }
    }
    const nativeUnavailable = content?.nativeReadError && content.nativeReadError.code !== 'NATIVE_HISTORY_MISSING';
    const actor = currentActor(captured);
    const local = access.classifyLocal(app, row.id, row);
    const shared = access.assertDeviceReadable(app, row.id, actor, row, local)?.sharedOnDevice;
    if (ownerHistoryPreview && (shared || local.kind !== 'protected' || !access.isDeviceChat(row, local))) return null;
    let openingBody = content && !row.cached && !content.historyProtection && !shared ? content : null;
    const localArtifacts = content?.localArtifactHistory;
    let retired, busyReason;
    if (historyPreview && allowContinuation && !shared && !row.cached) {
      try { retired = await deviceHistory.retiredToolSources(row, content); }
      catch (error) {
        if (error.code !== 'RUNNER_HISTORY_BUSY') throw error;
        busyReason = error.message;
      }
    }
    const canContinueCopy = Boolean(historyPreview && allowContinuation && actor.authenticated && !shared &&
      canFollowSavedExecution(row, actor.identity) && (await store.messages(row.id, { limit: 1 })).items.length);
    const previewRow = { ...row, ...(canContinueCopy ? { historyContentState: 'available' } : {}),
      hasArchivedOutputs: !shared && !content?.historyProtection && Boolean(localArtifacts?.items?.length || localArtifacts?.archive?.versions?.length),
      ...(localArtifacts && !content.historyProtection &&
        (localArtifacts.archivePending || localArtifacts.archive?.omitted > 0) ? { artifactBackupIncomplete: true } : {}),
      ...(content ? { deviceHistory: true, historyContentState: !content.coverage?.complete && !content.pendingUserTail ? 'partial' :
        require('./tool-terminal-receipts.cjs').hasUnresolvedTools(content)
          ? (retired ? 'available' : 'unresolved-tools') : 'available' } : {}),
      ...(bodyMissing ? { historyContentState: 'missing' } : {}) };
    // A shared continuation starts with the current actor's execution context.
    // The transcript can include earlier work without restoring those bindings.
    const canContinue = allowContinuation && actor.authenticated && previewRow.historyContentState === 'available' &&
      !row.cached && !nativeUnavailable && access.isDeviceChat(row, local) &&
      (shared || (!content?.historyProtection && ordinaryDeviceChat(row)) ||
        require('./runtime-segments').read(app, row.id, true)?.deviceShared === true);
    const canResumeOwner = ownerHistoryPreview && actor.authenticated && previewRow.historyContentState === 'available' &&
      !nativeUnavailable && !content?.imported && !content?.nativeConflict && !content?.pendingUserTail && !content?.unconfirmedUserTail &&
      !Object.hasOwn(require('../agent-runtime/retired-runtimes.cjs'), row.adapterId);
    const choice = canContinueCopy ? { adapterId: row.adapterId, accessMode: 'standard',
      ...savedCloudModelChoice({ name: row.modelName, providerId: row.modelProviderId, model: { label: row.modelLabel } }) }
      : historyPreview && (canContinue || canResumeOwner) ? await previewChoice(row, actor, shared) : null;
    if (choice && !shared && !canContinueCopy) {
      // Failure to validate native permission metadata must not prevent browsing.
      const label = await require('./device-local-continuation.cjs')
        .ownerAccessLabel(app, row, actor, session, choice.adapterId, {
          workRoot, validate: () => currentActor(captured), ordinary: !canResumeOwner,
        }).catch(() => ({}));
      Object.assign(choice, label);
    }
    // A materialized native snapshot already has final stream positions. Read a single
    // window from it. Unmaterialized event logs still use the delta-aware replay reader.
    const native = require('./device-history-native.cjs');
    const canRetryPreview = historyPreview && Boolean(captured.readScope) && !shared && row.adapterId === 'pi' &&
      requirements.localRow(row) && !requirements.eligible(row) && ordinaryDeviceChat(row) && !content?.imported;
    const reusable = body => store.deviceHistoryVersion && body?.digest && !body.historyProtection && !body.imported && !body.nativeReadError &&
      body.coverage?.complete && body.coverage.sources?.length && body.coverage.sources.every(source => source.adapterId === 'pi' && /^[a-f0-9]{64}$/.test(source.revision)) &&
      deviceHistory.indexVersion(body.snapshot?.messages) === body.digest;
    let lastVerified = useTailIndex && reusable(content) && native.matchesPiWindow(app, row, content.coverage.sources) ? new WeakRef(content) : null;
    let firstWindow = true;
    const imageVersion = content?.deferredHistoryImages && content.digest;
    const readWindow = useTailIndex && content?.snapshot && !content.historyProtection && !row.cached ? async function loadWindow(limit, before, retried = false) {
      let body = openingBody || (firstWindow || Number.isSafeInteger(before) ? lastVerified?.deref() : null);
      firstWindow = false;
      if (body && body !== openingBody && await store.deviceHistoryVersion(row.id) !== body.digest)
        body = null;
      const borrowed = body && body !== openingBody;
      if (!body) body = await deviceHistory.saved(row.id, { preferRecorded: !shared, refresh: !!shared,
        previewImages: Boolean(imageVersion),
        allowOversizedPrefix: historyPreview });
      if (imageVersion && body?.digest !== imageVersion) throw Error('会话正文已变化，请重新打开历史');
      if (!body?.snapshot || body.historyProtection) throw Error('会话归属已变化，请重新打开历史');
      const { messages, tools } = body.snapshot;
      const end = Math.min(before ?? messages.length, messages.length), start = Math.max(0, end - limit);
      const indexed = deviceHistory.indexVersion(messages);
      const anchor = start && indexed && store.deviceHistoryAnchor
        ? await store.deviceHistoryAnchor(row.id, indexed, start - 1) : null;
      let userIndex;
      if (Number.isSafeInteger(anchor) && messages[anchor]?.role === 'user') userIndex = anchor;
      else for (let i = start - 1; i >= 0; i--) {
        if (messages[i].role === 'user') { userIndex = i; break; }
      }
      const groups = toolsForWindow(tools, start, end);
      const items = await Promise.all(messages.slice(start, end).map(async (message, i) => ({ ...message,
        position: start + i, id: message.id || row.id + ':' + (start + i), historyTools: groups.get(start + i) || [],
        ...(message.attachments?.length ? { attachments: await deviceHistory.attachments(message) } : {}) })));
      const latest = await resolve(row.id, captured);
      if (!latest || latest.deleted) throw Error('会话归属已变化，请重新打开历史');
      const checkedPi = reusable(body);
      if (checkedPi) {
        // An earlier page describes the already-open snapshot. Recheck its
        // generation and fresh native ownership after all attachment I/O.
        // Runner journals have no equivalent lightweight ownership probe.
        let evidence = latest;
        const mustVerifyNative = access.assertDeviceReadable(app, row.id, currentActor(captured), latest)?.sharedOnDevice;
        let confirmed;
        if (Boolean(mustVerifyNative) !== Boolean(shared)) throw Error('会话归属已变化，请重新打开历史');
        if (shared) {
          try {
            confirmed = await native.probe({ app, session, row: latest, expectedPiSources: body.coverage.sources,
              guard: source => {
                evidence = mergeNativeEvidence(evidence, source);
                access.assertDeviceReadable(app, row.id, currentActor(captured), evidence);
              } });
          } catch (error) {
            if (!borrowed || retried || error.code !== 'NATIVE_HISTORY_CHANGED') throw error;
            // An otherwise ordinary chat may have gained new turns. Let the
            // native reader classify its actual bytes once before retrying.
            lastVerified = null;
            return loadWindow(limit, before, true);
          }
        } else confirmed = native.matchesPiWindow(app, latest, body.coverage.sources);
        if (!confirmed && borrowed) throw Error('会话底座已变化，请重新打开历史');
        if (await store.deviceHistoryVersion(row.id) !== body.digest) {
          const error = Error('会话正文已变化，请重新打开历史');
          if (canRetryPreview && body === openingBody) error.code = 'HISTORY_PREVIEW_VERSION_CHANGED';
          throw error;
        }
        if (borrowed && !native.matchesPiWindow(app, latest, body.coverage.sources)) throw Error('会话底座已变化，请重新打开历史');
        access.assertLocalCurrent(app, captured, latest, identityOf());
        access.assertDeviceReadable(app, row.id, currentActor(captured), evidence);
        lastVerified = confirmed ? new WeakRef(body) : null;
      }
      // Only immutable SQLite-indexed projections share renderer pages across
      // opens. Attachment availability is obtained from the filesystem per read.
      const stablePage = historyPreview && !shared && !latest.deviceTransferId && !body.imported && !body.nativeReadError &&
        body.coverage?.complete && indexed && indexed === body.digest && ordinaryDeviceChat(latest) &&
        !items.some(item => item.attachments?.some(file => file.path));
      const pageRevision = stablePage && (checkedPi || await store.deviceHistoryVersion?.(row.id) === indexed) &&
        !access.assertDeviceReadable(app, row.id, currentActor(captured), latest)?.sharedOnDevice ? indexed : undefined;
      return { items: previewCache.owns(messages) ? structuredClone(items) : items, pageRevision, start, end, total: messages.length, userIndex, userSubmissionId: messages[userIndex]?.submissionId,
        userInstallOnly: require('../../core/named-deliverables').packageAuthoring(messages[userIndex]?.plugins), turnStartedAt: require('./message-time').epoch(messages[userIndex]?.sentAt),
        nextIsUser: messages[end]?.role === 'user' };
    } : undefined;
    // Only an authorized native original can advertise business attachments. A
    // downloaded copy or another account's ordinary branch is a local archive.
    const historyOutputTaskIds = !shared && actor.readScope && isNative(row) && !row.accountConversation && !row.source && !row.cached &&
      !row.importedHistory && !row.deviceTransferId ? [...new Set([
        row.taskId, row.activeTaskId, ...(row.taskIds || []), ...(row.taskBindings || []).map(binding => binding?.taskId),
      ].filter(id => typeof id === 'string' && id))] : [];
    const mayStartDraft = historyPreview && !content?.unconfirmedUserTail && !content?.pendingUserTail;
    const oversizedReplica = mayStartDraft && content?.nativeReadError?.code === 'HISTORY_TOO_LARGE' &&
      !shared && !content.historyProtection && ordinaryDeviceChat(row);
    const unavailableSegment = mayStartDraft && allowContinuation && actor.readScope && !shared &&
      content?.nativeReadError?.code === 'NATIVE_SEGMENT_UNAVAILABLE' &&
      !content.historyProtection && !content.imported && require('./requirement-history-preview.cjs').localRow(row) && ordinaryDeviceChat(row);
    const unresolvedPiDraft = mayStartDraft && allowContinuation && actor.readScope && !shared && !busyReason &&
      previewRow.historyContentState === 'unresolved-tools' && eligiblePiDraft(row, content);
    function ordinaryPi(source) {
      return source?.adapterId === 'pi' && requirements.localRow(source) && ordinaryDeviceChat(source) && !requirements.eligible(source);
    }
    function eligiblePiDraft(source, body) {
      if (!ordinaryPi(source) || !body?.coverage?.unresolvedTools?.length || body.imported || body.nativeConflict ||
          body.historyProtection || body.nativeReadError) return false;
      // A chat that started in Pi may now contain unresolved calls from a Runner.
      const record = require('./runtime-segments').read(app, source.id, true);
      return Boolean(require('./retired-pi-continuation.cjs').sourcesFor(record, body, source));
    }
    const nativeCode = content?.nativeReadError?.code;
    const incomplete = mayStartDraft && allowContinuation && previewRow.historyContentState === 'partial' &&
      !previewReason && !busyReason && !shared && !content?.imported && !content?.historyProtection &&
      ordinaryDeviceChat(row) && (!nativeUnavailable || ['TRANSCRIPT_CHECKSUM_MISMATCH', 'NATIVE_HISTORY_DIVERGED'].includes(nativeCode));
    let previewReasonCode, reason = previewReason;
    if (workspaceRelocationRequired && historyPreview && !allowContinuation && !shared &&
        !nativeUnavailable && previewRow.historyContentState === 'available') {
      previewReasonCode = 'WORKSPACE_RELOCATION_REQUIRED';
      reason = '原工作目录已变化，请重新定位工作目录';
    } else if (oversizedReplica) {
      previewReasonCode = nativeCode;
      reason = '这条会话的历史超过完整保存上限，当前显示已核验的记录。请新建会话继续工作。';
    } else if (unresolvedPiDraft) {
      previewReasonCode = 'HISTORY_UNRESOLVED_TOOLS';
      reason = '部分工具的结果未确认。可以在新对话中编辑草稿，原记录保留在这里。';
    } else if (mayStartDraft && allowContinuation && !previewReason &&
        ['NATIVE_HISTORY_UNAVAILABLE', 'NATIVE_HISTORY_CHANGED'].includes(nativeCode) && access.isDeviceChat(row, local)) {
      previewReasonCode = 'HISTORY_INCOMPLETE';
      reason = content.nativeReadError.reason;
    } else if (incomplete) {
      previewReasonCode = 'HISTORY_INCOMPLETE';
      reason = incompleteReason(content);
    } else {
      if (unavailableSegment) previewReasonCode = nativeCode;
      if (busyReason) reason = busyReason;
      else if (['TRANSCRIPT_CHECKSUM_MISMATCH', 'NATIVE_SEGMENT_UNAVAILABLE', 'RUNNER_HISTORY_BUSY'].includes(nativeCode))
        reason = content.nativeReadError.reason;
      else if (nativeUnavailable) reason = '可查看已有本机记录。原始档案暂时无法核验，请恢复后再继续';
    }
    const view = await require('./local-history-view.cjs').create({ historyPreview, allowContinuation: canContinue || canContinueCopy || canResumeOwner,
      ownerHistoryPreview: canResumeOwner, choice,
      deriveInputRefs: historyPreview && !shared && !content?.historyProtection && require('./requirement-history-preview.cjs').localRow(row),
      historyOutputTaskIds,
      pendingUserTail: canContinue && !shared ? content?.pendingUserTail : null,
      retiredTools: Boolean(retired) && require('./tool-terminal-receipts.cjs').hasUnresolvedToolsInLatestTurn(content.snapshot),
      unconfirmedUserTail: content?.unconfirmedUserTail === true,
      canForkOnDevice: previewReasonCode !== 'WORKSPACE_RELOCATION_REQUIRED' && access.isDeviceChat(row, local),
      previewReasonCode, previewReason: reason,
      row: previewRow, readWindow,
      read: bodyMissing ? async () => ({ items: [], nextCursor: null }) :
        (id, options) => read(id, ownerHistoryPreview ? { ...options, accountOnly: true } : options, captured, openingBody, historyPreview) });
    if ((canContinue || canResumeOwner) && !shared && require('node:path').isAbsolute(row.cwd || ''))
      view.workspaceName = require('node:path').basename(row.cwd);
    if (oversizedReplica || unavailableSegment) require('./oversized-runner-history.cjs').bindDraft(view, app, row);
    if (unresolvedPiDraft) {
      const verifySegments = require('./oversized-runner-history.cjs').bindDraft(view, app, row).verifyHistoryDraft;
      view.verifyHistoryDraft = async assertActive => {
        if (verifySegments) await verifySegments(assertActive);
        const latest = await resolve(row.id, captured);
        // The workdir handler checks the catalog before and after verifying the native history.
        const body = await deviceHistory.saved(row.id, { refresh: true, freshNativeRead: true, updateCatalog: false, verify(source) {
          assertActive();
          if (!ordinaryPi(source)) throw Error('会话已变化，请重新打开');
          access.assertOwner(app, row.id, currentActor(captured), source);
        } });
        assertActive();
        if (!eligiblePiDraft(latest, body)) throw Error('会话已变化，请重新打开');
        access.assertOwner(app, row.id, currentActor(captured), latest);
        return { messageCount: body.snapshot.messages.length, unknownTools: body.coverage.unresolvedTools.length };
      };
    }
    openingBody = null;
    scoped.guard(captured);
    const emptyCopy = row.cached && view.snapshot().history.totalMessages === 0;
    const independentDraft = !canContinueCopy && !emptyCopy && canFollowSavedExecution(row, actor.identity);
    const historyRecovery = emptyCopy
      ? { mode: 'metadata-only', bodyMissing: true, incomplete: true, reason: '这条历史副本没有保存正文。' }
      : independentDraft ? { mode: 'device-history', reasonCode: 'HISTORY_CACHED_TASK_COPY' } : null;
    const present = snapshot => {
      if (ownerHistoryPreview) access.assertReadable(app, row.id, currentActor(captured), row);
      return historyRecovery && snapshot ? { ...snapshot, historyRecovery } : snapshot;
    };
    if (independentDraft) {
      // The owner may open a fresh chat from the saved transcript. The archived
      // task and its workspace remain governed by the separate Hub execution.
      const assertSavedCopy = async () => {
        const latest = await resolve(row.id, captured);
        const current = currentActor(captured);
        if (!latest || latest.id !== row.id || latest.adapterId !== row.adapterId || latest.deleted ||
            !canFollowSavedExecution(latest, current.identity))
          throw Error('这条需求记录已变化，请重新打开会话');
        access.assertReadable(app, latest.id, current, latest);
      };
      view.verifyIndependentDraft = async () => {
        await assertSavedCopy();
        const page = await store.messages(row.id);
        if (!page.items.length) throw Error('这条需求记录当前没有可查看的消息');
        const tail = view.snapshot();
        const first = tail.history.totalMessages > tail.messages.length
          ? (await view.loadHistory({ messageEnd: 16 }))?.messages.find(message => message.role === 'user') : null;
        await assertSavedCopy();
        const messages = first && !tail.messages.some(message => message.id === first.id) ? [first, ...tail.messages] : tail.messages;
        return { adapterId: row.adapterId, contextPrompt: require('./device-history-handover.cjs').brief({ messages }) };
      };
    }
    for (const name of ['snapshot', 'uiSnapshot', 'historyRow', 'hasPresentedInputAttachment']) {
      const original = view[name];
      const get = name === 'snapshot' || name === 'uiSnapshot' ? (...args) => present(original(...args)) : original;
      view[name] = (...args) => { access.assertDeviceReadable(app, row.id, currentActor(captured), row); return get(...args); };
    }
    if (historyPreview) {
      let disposed = false;
      let artifactBackupIncomplete = Boolean(previewRow.artifactBackupIncomplete);
      const publications = new Map();
      const current = () => {
        if (disposed || closed) throw Error('会话已关闭，请重新打开成果');
        currentActor(captured);
      };
      if (content?.deferredHistoryImages) {
        const digest = content.digest;
        const imageTools = new Set(content.snapshot.tools.filter(tool => tool?.detailVersion === digest &&
          tool.readImageCount && tool.detailsDeferred).map(tool => String(tool.id)));
        const verify = async () => {
          current();
          const latest = await resolve(row.id, captured);
          current();
          if (!latest || latest.deleted || latest.revision !== row.revision || !ordinaryDeviceChat(latest) ||
              access.assertDeviceReadable(app, row.id, currentActor(captured), latest)?.sharedOnDevice ||
              await store.deviceHistoryVersion(row.id) !== digest) throw Error('会话已变化，请重新打开历史');
          current();
        };
        view.toolDetail = async id => {
          if (!imageTools.has(String(id))) return require('../pi-session/tool-detail').find(view.snapshot().tools, id);
          await verify();
          const result = await store.requirementToolDetail(row.id, id);
          await verify();
          return result?.digest === digest ? result.tool : null;
        };
      }
      for (const name of ['snapshot', 'uiSnapshot']) {
        const snapshot = view[name];
        view[name] = (...args) => {
          const value = snapshot(...args);
          return Boolean(value.artifactBackupIncomplete) === artifactBackupIncomplete ? value : { ...value, artifactBackupIncomplete };
        };
      }
      const messageRevision = messageDigest(content?.snapshot?.messages);
      function bindArtifacts(nextRow, nextContent) {
        const guards = artifactGuards(nextRow, nextContent, captured, current);
        if (!guards) return false;
        bindTurnArtifacts(view, () => row.id, captured, guards.guard, {
          previewRevision: messageRevision, disposed: () => disposed,
          initial: { body: new WeakRef(nextContent), row: nextRow, version: nextContent.digest, guards } });
        view.historyArtifacts = require('./device-history-artifacts.cjs').archivedView(
          app.getPath('userData'), row.id, nextRow.cwd, nextContent.localArtifactHistory, guards.guard, guards.authorize);
        const history = view.historyArtifacts;
        const list = history.snapshotAsync;
        history.snapshotAsync = async (...args) => {
          const result = await list(...args);
          if (result.pendingPackages) return result;
          for (const item of result.items) {
            const revision = item.pluginRevision || item.pluginManifestDigest;
            if (item.pluginDraft && revision) publications.set(item.artifactId, { revision, relative: item.relative });
          }
          return result;
        };
        history.forInstallation = async target => {
          const seen = publications.get(target);
          if (!seen) return { reader: history };
          const latest = await guards.currentArtifacts();
          // Resolve an old card against the current archive. A new generation may
          // contain other outputs; the caller can read only the selected revision.
          const authorize = async () => {
            const now = await guards.currentArtifacts();
            if (now.localArtifactHistory !== latest.localArtifactHistory && !require('node:util').isDeepStrictEqual(
              now.localArtifactHistory, latest.localArtifactHistory)) throw Error('成果版本已变化，请重新选择成果');
          };
          return { reader: require('./device-history-artifacts.cjs').archivedView(
            app.getPath('userData'), row.id, row.cwd, latest.localArtifactHistory, guards.guard, authorize), seen };
        };
        view.historyArtifacts.deliveryLink = guards.deliveryLink;
        artifactBackupIncomplete = Boolean(nextContent.localArtifactHistory.archivePending || nextContent.localArtifactHistory.archive?.omitted > 0);
        return true;
      }
      bindArtifacts(row, content);
      // A source-only preview must not acquire the ordinary output provider:
      // later native turns may have different transcript positions.
      if (!view.historyArtifacts && !shared && content?.digest && !content.imported && !content.historyProtection) {
        bindTurnArtifacts(view, () => row.id, captured, current, {
          replyOnly: true, previewRevision: messageRevision, initial: { body: new WeakRef(content) } });
      }
      const close = view.close;
      let stop = () => {};
      view.close = async () => { disposed = true; stop(); return close(); };
      if (followReceipts && previewRow.historyContentState === 'available' && !shared && actor.readScope &&
          ordinaryDeviceChat(row) && !row.deviceTransferId && !content?.imported && !content?.historyProtection) {
        const listeners = new Set();
        let boundHistory = content?.localArtifactHistory, version = content?.digest, pending, dirty = false;
        async function reconcile() {
          do {
            dirty = false;
            current();
            const digest = await store.deviceHistoryVersion(row.id);
            current();
            if (!digest || digest === version) continue;
            const latest = await resolve(row.id, captured);
            current();
            if (!latest || latest.deleted || latest.cwd !== row.cwd || latest.deviceTransferId || !ordinaryDeviceChat(latest)) return;
            access.assertDeviceReadable(app, row.id, currentActor(captured), latest);
            const body = await store.deviceHistory(row.id, { summary: true });
            current();
            if (!body || body.digest === version) continue;
            // An artifact-only refresh must retain the message positions that
            // authorize each turn. A changed transcript still requires reopening.
            if (body.historyProtection || body.imported || messageDigest(body.snapshot?.messages) !== messageRevision) return;
            if (await store.deviceHistoryVersion(row.id) !== body.digest) { dirty = true; continue; }
            current();
            if (isDeepStrictEqual(boundHistory, body.localArtifactHistory)) { version = body.digest; continue; }
            if (!bindArtifacts(latest, body)) return;
            boundHistory = body.localArtifactHistory;
            version = body.digest;
            for (const notify of listeners) {
              current();
              notify({ kind: 'delivery-sync' }, view.snapshot());
            }
          } while (dirty);
        }
        function changed() {
          if (disposed || closed) return;
          dirty = true;
          if (pending) return;
          pending = reconcile().catch(() => {
            // A stale account or unavailable archive cannot publish new access.
          }).finally(() => { pending = null; if (dirty) changed(); });
        }
        stop = () => { artifactUpdates.off(row.id, changed); listeners.clear(); };
        artifactUpdates.on(row.id, changed);
        view.on = notify => {
          if (disposed || closed) return () => {};
          listeners.add(notify);
          changed(); // The IPC listener may attach after the background commit.
          return () => listeners.delete(notify);
        };
        changed(); // Reconcile commits between reading content and subscribing.
      }
    }
    const load = view.loadHistory;
    view.loadHistory = async (...args) => {
      scoped.guard(captured);
      const page = await load(...args);
      scoped.guard(captured);
      return present(page);
    };
    if (followReceipts && historyPreview && allowContinuation && !shared &&
        previewRow.historyContentState === 'unresolved-tools') {
      const close = view.close, listeners = new Set();
      let disposed = false, replacement, timer, watcher, refreshing = false, dirty = false;
      const stop = () => {
        receipts.off(row.id, changed); watcher?.close(); clearTimeout(timer);
      };
      const refresh = async () => {
        if (disposed || replacement || refreshing) return;
        refreshing = true;
        try {
          do {
            dirty = false;
            scoped.guard(captured);
            const fresh = await open(row.id, { historyPreview, allowContinuation, previewReason }, false);
            if (!fresh) return;
            if (disposed || !fresh.snapshot().execution.canContinueOnDevice) { await fresh.close(); continue; }
            scoped.guard(captured);
            replacement = fresh;
            for (const name of ['snapshot', 'uiSnapshot', 'historyRow', 'loadHistory', 'hasPresentedInputAttachment', 'toolDetail']) view[name] = fresh[name];
            view.historyArtifacts = fresh.historyArtifacts;
            stop();
            for (const notify of listeners) notify({ kind: 'history' }, fresh.snapshot());
          } while (dirty && !disposed && !replacement);
        } catch (_) { /* The authoritative receipt or the original owner must be available. */ }
        finally { refreshing = false; }
      };
      function changed() {
        dirty = true;
        if (disposed || refreshing || replacement) return;
        clearTimeout(timer); timer = setTimeout(refresh, 50); timer.unref?.();
      }
      view.on = fn => { listeners.add(fn); return () => listeners.delete(fn); };
      view.close = async () => {
        disposed = true; stop(); listeners.clear(); await replacement?.close(); return close();
      };
      receipts.on(row.id, changed);
      if (row.adapterId === 'pi' && row.path) {
        try {
          require('../plugin-resources').assertNoLinks(app.getPath('userData'), row.path);
          watcher = require('node:fs').watch(row.path, { persistent: false }, changed);
          watcher.on('error', () => watcher.close());
        } catch (_) { /* The native journal is optional for a stored history. */ }
      }
      // Native notifications can race installation of the watch. Reconcile once
      // after subscribing so an already-written terminal receipt is visible.
      changed();
    }
    return bindInputDirectory(view, row, captured);
  }
  async function recordDialogue(row, snapshot, original, actor, retry = true) {
    if (row?.id !== original.id || row.deleted || row.cached || row.deviceTransferId) return;
    const evidence = mergeNativeEvidence(row, original.taskProjectionId ? { ...original, taskId: original.taskProjectionId } : original);
    // The registry may still deliver a closing handle after a profile switch.
    let current;
    try { current = scoped.captureActor(actor, () => ordinaryDeviceChat(evidence)); }
    catch (_) { return; }
    if (evidence.historyProtection) {
      if (!row.historyProtection) await register([{ ...row, historyProtection: evidence.historyProtection }],
        { expectedRevision: row.revision });
      return;
    }
    if (!ordinaryDeviceChat(evidence) || snapshot.history?.truncated || Number(snapshot.history?.messageStart || 0) !== 0) return;
    try { access.assertDeviceReadable(app, row.id, current, evidence); } catch (_) { return; }
    // Only verified display ranges from a restored prefix use Pi's live text
    // projection. Preserve the native messages for archive and tool checks.
    const recovery = snapshot.historyRecovery;
    const messages = conversationTranscriptEntries(snapshot.messages, {
      includePresentation: true, turnMetrics: snapshot.turnMetrics, tools: snapshot.tools,
      piDisplayRanges: recovery?.piDisplayRanges, prefixLength: recovery?.prefixMessageCount || 0,
    });
    if (!messages.length) return;
    const result = await store.saveConversationTranscript(row.id, messages, {
      expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '',
      ...(snapshot.historyRecovery?.transcriptTail ? { pendingTailDigest: snapshot.historyRecovery.transcriptTail.digest } : {}),
    });
    // Native capture can advance the catalog while the worker is saving text.
    // Reauthorize the new row before retrying the same append once.
    if (result?.stale && retry)
      await recordDialogue(await store.get(row.id), snapshot, original, actor, false);
  }
  async function capture(handle, identity, { initialReplay = false, onRegistered, completedJournal,
    openingActor = { ...scoped.actor(), ...access.actor(app, identity) } } = {}) {
    if (closed || handle.localReplica || typeof handle.snapshot !== 'function') return;
    const snapshot = handle.snapshot(), original = handle.historyRow?.(snapshot);
    if (!original?.id) return;
    const nativeId = handle.nativeSessionId;
    const previousImport = await store.get(original.id);
    if (previousImport?.deviceTransferId &&
        require('./runtime-segments').read(app, previousImport.id)?.deviceTransferId !== previousImport.deviceTransferId) return;
    if (original.accountProjection && !original.cloud) return;
    if (completedJournal) scoped.captureActor(openingActor, () => ordinaryDeviceChat(mergeNativeEvidence(previousImport || original, original)));
    // A cache has its own identity so deleting it cannot delete or hide the
    // account-authorized cloud original in the cloud directory.
    const remote = original.cloud || original.accountProjection;
    const remoteMessages = remote ? cachedProjectionMessages(snapshot) : [];
    // A cloud projection opens before its first event page arrives. An empty
    // view cannot establish that the previously cached transcript is gone.
    if (remote && !remoteMessages.some(message => message.text?.trim() ||
        message.blocks?.some(block => block.kind !== 'text' || block.text?.trim()) ||
        message.attachments?.length || message.historyTools?.length)) return;
    if (!remote && !handle.deliveryWorkspace && original.nativeSessionStarted === false && !String(original.title || '').trim() &&
        !(Number(original.count) > 0) && !(snapshot?.messages || []).length &&
        (!handle.inFlight?.() || (snapshot.runtimeSwitching && original.state === 'idle')) &&
        !original.workOnly && !original.taskId && !(original.taskIds || []).length &&
        !original.runtimeUnavailable) return;
    const id = remote ? capturedCopyId(identity?.hub, accountId(identity), original.id) : original.id;
    let displayed = remote ? { ...original } : require('./acceptance-session').projectHistory(app, original);
    if (!remote) {
      let retainedFailure = false;
      if (initialReplay) {
        const previous = previousImport;
        // An older successful answer cannot disprove a later preflight failure.
        if (previous?.state === 'failed' && executionOutcome.recover(previous)?.state !== 'completed' && displayed.state === 'completed') {
          displayed = { ...displayed, state: previous.state, status: previous.status };
          retainedFailure = true;
        }
      }
      const outcome = original.runtimeUnavailable && !retainedFailure ? original.executionOutcome : {
        version: 1, source: 'runtime', state: displayed.state || '', status: displayed.status || snapshot.status || '',
      };
      displayed = { ...displayed, runtimeUnavailable: original.runtimeUnavailable === true,
        runtimeFailure: original.runtimeUnavailable ? original.runtimeFailure : null,
        executionOutcome: outcome ? { ...outcome, owner: accountId(identity), hub: identity?.hub } : null };
    }
    // Some runtime rows omit task fields once the binding is no longer active.
    // A later snapshot cannot downgrade an already protected conversation.
    const protection = remote ? 'account' : mergeNativeEvidence(previousImport?.id === id ? previousImport : { id }, displayed).historyProtection;
    const localRequirement = !remote && require('./requirement-history-preview.cjs').eligible(displayed);
    const workspace = !remote && (!protection || localRequirement) && handle.deliveryWorkspace;
    // The runtime assigns the namespace. Native imports and remote rows cannot
    // choose a sibling's directory or replace an existing local allocation.
    delete displayed.deliveryWorkspaceKey;
    if (workspace) {
      require('./delivery-workspace.cjs').root(handle.cwd, workspace);
      if (previousImport?.deliveryWorkspaceKey && previousImport.deliveryWorkspaceKey !== workspace.key)
        throw Error('已记录的会话成果目录与当前运行不一致');
    }
    const metadata = { ...displayed, id, cloud: false, accountProjection: false,
      ...(workspace ? { deliveryWorkspaceKey: workspace.key } : {}),
      accountConversation: false,
      ...(protection ? { historyProtection: protection } : {}),
      ...(original.taskProjectionId && !original.taskId ? { taskId: original.taskProjectionId } : {}),
      remoteProjection: false, cached: !!remote, source: remote ? { hub: identity?.hub, id: original.id, account: accountId(identity) } : null,
      creator: { account: accountId(identity), hub: identity?.hub }, historyAliasIds: remote ? [] : original.historyAliasIds || [] };
    if (remote) delete metadata.modelSelection;
    if (remote && canFollowSavedExecution(metadata, identity)) {
      const rowSelection = { name: original.modelName, providerId: original.modelProviderId, model: { label: original.modelLabel } };
      const currentSelection = (!snapshot.adapterId || snapshot.adapterId === metadata.adapterId) && !snapshot.executionSelectionPending
        ? (Object.hasOwn(snapshot, 'modelSelection') ? snapshot.modelSelection : rowSelection) : null;
      const choice = savedCloudModelChoice(currentSelection);
      metadata.modelName = choice?.name || '';
      metadata.modelProviderId = choice?.providerId || '';
      metadata.modelLabel = choice?.label || '';
    }
    let localBadge;
    if (!remote && handle.workspaceBinding && !snapshot.runtimeSwitching && !snapshot.executionSelectionPending &&
        nativeId === handle.nativeSessionId) {
      try {
        const evidence = mergeNativeEvidence({ ...metadata, creator: previousImport?.creator || metadata.creator }, previousImport);
        localBadge = localHistoryBadge(app, handle, evidence, snapshot, currentActor(openingActor));
      } catch { localBadge = null; /* An unverifiable label must never block history capture. */ }
    }
    const [row] = await register([metadata], { localBadge });
    onRegistered?.(row);
    if (row.deleted || remote && !row.cached) return;
    if (!remote) {
      // Commit user-visible dialogue before any potentially slow native replay.
      if (!initialReplay && !onRegistered) {
        try { await recordDialogue(row, snapshot, displayed, openingActor); }
        catch (failure) { handle.localHistoryError = failure.message; }
      }
      if (completedJournal) {
        const userIndex = (snapshot.messages || []).findLastIndex(message => message.role === 'user');
        const userMessageIndex = userIndex >= 0 ? snapshot.history?.messageIndices?.[userIndex] ??
          (snapshot.history?.messageStart || 0) + userIndex : completedJournal.userMessageIndex;
        await deviceHistory.captureTurn(row.id, { workspace, ref: handle.ref,
          journal: { ...completedJournal, userMessageIndex }, snapshot,
          assertCurrent: evidence => scoped.captureActor(openingActor, () => ordinaryDeviceChat(evidence)) });
        return;
      }
      // A failure or pause need not publish a completed-turn journal. Preserve
      // rejections and unfinished creator checks through the ordinary refresh.
      try { await deviceHistory.refresh(row.id, { journal: workspace ? undefined : handle.fileChanges || snapshot.fileChanges,
        liveHandle: handle,
        ...require('./runtime-artifacts.cjs').historyPluginChecks(handle) }); }
      catch (error) {
        // A failed native read keeps the previous complete copy. The runtime
        // snapshot is still useful as explicitly partial crash-recovery data.
        if (error.historyAccessFailure || error.code === 'HISTORY_CONCURRENT_UPDATE') {
          handle.localHistoryError = error.message; return;
        }
        if (!await store.deviceHistory(row.id)) await store.saveDeviceHistory(row.id, {
          snapshot: require('./device-history-native.cjs').publicSnapshot(snapshot),
          coverage: { complete: false }, nativeReadError: { code: error.code || 'NATIVE_HISTORY_UNAVAILABLE', reason: error.message },
        }, { expectedRevision: row.replicaRevision, expectedTransferId: row.deviceTransferId || '', expectedHistoryDigest: null });
        handle.localHistoryError = String(error.message || error);
      }
      return;
    }
    const { display, MAX_MESSAGE_BYTES } = require('./history-message.cjs');
    const offset = Number(snapshot.history?.messageStart || 0);
    const complete = !snapshot.history?.truncated && offset === 0;
    let excerpted = false;
    const runDigest = complete && original.ref && isCachedTaskHistory(row, identity) ? crypto.createHash('sha256') : null;
    for (let start = 0; start < remoteMessages.length;) {
      let end = start, bytes = 0;
      while (end < remoteMessages.length && end - start < 100) {
        let size = Buffer.byteLength(JSON.stringify(remoteMessages[end]));
        if (size > MAX_MESSAGE_BYTES) {
          // Shorten only the oversized cached reply. The cloud journal retains
          // its full message and the display marker explains the excerpt.
          const excerpt = display(remoteMessages[end]);
          excerpted = true;
          remoteMessages[end] = excerpt.row;
          size = excerpt.size;
        }
        if (end > start && bytes + size > 8 * 1024 * 1024) break;
        bytes += size; end++;
      }
      const batch = remoteMessages.slice(start, end);
      if (runDigest && !excerpted) for (const item of batch)
        runDigest.update(crypto.createHash('sha256').update(JSON.stringify(item)).digest('hex'));
      const last = complete && end >= remoteMessages.length;
      const result = await store.cache(id, batch, {
        start: offset + start, expectedRevision: row.replicaRevision, complete: last,
        ...(last && runDigest && !excerpted ? { runSnapshot: { ref: original.ref, count: remoteMessages.length, digest: runDigest.digest('hex') } } : {}) });
      if (!result.ok) return;
      start = end;
    }
    if (complete && !excerpted) return { id, revision: row.revision };
  }
  function observe(handle, identity, notifyRestored) {
    if (!handle || observed.has(handle) || handle.localReplica) return;
    let pending, timer, disposed = false, error = '', dirty = false, executionObserved = false;
    let dialogueId, writing, dialogueDirty = false;
    let confirmWorkspace, failWorkspace;
    const workspaceReady = handle.deliveryWorkspace && new Promise((resolve, reject) => {
      confirmWorkspace = resolve;
      failWorkspace = reject;
    });
    workspaceReady?.catch(() => {});
    // Capture the actor while the opening credential is current. A renewed
    // credential must not invalidate a running turn from the same account.
    const captured = scoped.actor();
    const openingActor = { ...captured, ...access.actor(app, identity) };
    const current = () => {
      if (disposed || closed) throw Error('会话已关闭，请重新打开成果');
      scoped.guard(captured);
    };
    bindTurnArtifacts(handle, () => dialogueId || handle.sessionId, captured, current, { disposed: () => disposed });
    // Native replay can commit a private original after the live turn's
    // file-changes event. Publish only those late arrivals to the live view.
    const restored = recovered => {
      if (!recovered || disposed || closed) return;
      try { current(); notifyRestored(); }
      catch { /* A closed or expired renderer cannot consume this update. */ }
    };
    const unwatch = () => { if (notifyRestored && dialogueId) artifactUpdates.off(dialogueId, restored); };

    handle.captureArtifactTurn = async journal => {
      if (disposed || closed) throw Error('会话已关闭，请重新打开成果');
      await capture(handle, identity, { completedJournal: journal, openingActor });
    };
    const checkpoint = () => {
      if (!dialogueId || !executionObserved) return;
      dialogueDirty = true;
      if (writing) return;
      writing = (async () => {
        while (dialogueDirty) {
          dialogueDirty = false;
          const snapshot = handle.snapshot(), original = handle.historyRow?.(snapshot);
          if (original?.id !== dialogueId || original.cloud || original.accountProjection || original.remoteProjection) continue;
          const row = await store.get(original.id);
          if (row) await recordDialogue(row, snapshot, original, openingActor);
        }
      })().catch(failure => { handle.localHistoryError = failure.message; }).finally(() => { writing = null; });
    };
    const onRegistered = row => {
      if (confirmWorkspace) {
        if (row.deleted || row.deliveryWorkspaceKey !== handle.deliveryWorkspace.key) {
          failWorkspace(Error('无法保存本机会话成果目录'));
        } else confirmWorkspace();
        confirmWorkspace = null;
      }
      const nextId = !row.deleted && !row.cached && !row.historyProtection && !row.deviceTransferId ? row.id : null;
      if (nextId !== dialogueId) {
        unwatch();
        dialogueId = nextId;
        if (notifyRestored && dialogueId && !disposed) artifactUpdates.on(dialogueId, restored);
      }
      // An accepted turn may arrive before the first index commit or while
      // native replay is waiting. Persist the latest display independently.
      checkpoint();
    };
    const confirmDraftWorkspace = async () => {
      // Pi has an identity before its first turn, but intentionally has no
      // history row. Its private directory binding must be durable without
      // publishing an unused draft to the conversation catalog.
      const snapshot = handle.snapshot();
      if (handle.adapterId !== 'pi' || handle.historyRow?.(snapshot) ||
          snapshot.messages?.length || handle.inFlight?.() || handle.taskRef || handle.taskIds?.length)
        throw Error('无法确认本机会话标识');
      currentActor(captured);
      const workspaces = require('./workspace-binding.cjs');
      const binding = workspaces.read(app, handle.sessionId);
      if (!binding || binding.deliveryWorkspaceKey !== handle.deliveryWorkspace.key)
        throw Error('无法保存本机会话成果目录');
      workspaces.check(binding, handle.cwd);
      require('./delivery-workspace.cjs').root(handle.cwd, handle.deliveryWorkspace);
      const previous = await store.get(handle.sessionId);
      current();
      currentActor(captured);
      if (!isDeepStrictEqual(binding, workspaces.read(app, handle.sessionId)))
        throw Error('会话工作目录记录已变化，请重新打开会话');
      workspaces.check(binding, handle.cwd);
      require('./delivery-workspace.cjs').root(handle.cwd, handle.deliveryWorkspace);
      if (previous) {
        if (previous.deleted || previous.cached || previous.historyProtection || previous.deviceTransferId ||
            !ordinaryDeviceChat(previous)) throw Error('无法保存本机会话成果目录');
        access.assertDeviceReadable(app, previous.id, currentActor(captured), previous);
        onRegistered(previous);
      } else {
        confirmWorkspace();
        confirmWorkspace = null;
      }
    };
    const flush = () => {
      if (timer) clearTimeout(timer); timer = null;
      dirty = true;
      if (pending) return pending;
      pending = (async () => {
        while (dirty) {
          dirty = false;
          try {
            await capture(handle, identity, { initialReplay: !executionObserved, onRegistered, openingActor });
            if (confirmWorkspace) await confirmDraftWorkspace();
            error = '';
          } catch (failure) {
            failWorkspace?.(failure);
            error = failure.message;
            handle.localHistoryError = error;
          }
        }
      })().finally(() => { pending = null; });
      return pending;
    };
    const dispose = handle.on?.(event => {
      if (disposed) return;
      if (['user', 'message', 'run', 'started', 'settled', 'turn-queued', 'turn-dequeued', 'turn-finished'].includes(event?.kind)) {
        executionObserved = true;
        checkpoint();
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (pending) checkpoint();
        void flush();
      }, 1000); timer.unref?.();
    });
    const entry = { workspaceReady, flush: async () => { await flush(); await writing; }, error: () => error,
      dispose: () => { disposed = true; unwatch(); clearTimeout(timer); dispose?.(); } };
    observed.set(handle, entry);
    // Registry facades intercept close; decorating that facade would make the
    // native close await its own registry disposal and deadlock shutdown.
    const native = handle[Symbol.for('soduwork.agent-runtime.native-handle')] || handle;
    const originalClose = native.close;
    if (typeof originalClose === 'function') native.close = async function (...args) {
      const result = await originalClose.apply(this, args);
      if (result !== false) { entry.dispose(); await entry.flush(); observed.delete(handle); }
      return result;
    };
    void flush();
  }
  let refreshing, refreshedAt = 0;
  async function directory(after = 0, limit = 100) {
    const captured = scoped.actor();
    // Coalesce simultaneous phone/sidebar scans. Native providers own their
    // indexes; directory responses contain metadata only and use keyset cursors.
    if (!refreshing && Date.now() - refreshedAt > 5000) refreshing = Promise.all([session.history(app, Number.MAX_SAFE_INTEGER),
      session.archivedHistory(app, Number.MAX_SAFE_INTEGER)]).then(result => {
        if (result.some(row => row.ok === false)) throw Error('Local history inventory is temporarily unavailable');
        refreshedAt = Date.now();
      }).finally(() => { refreshing = null; });
    await refreshing;
    scoped.guard(captured);
    return scoped.directory(after, limit, captured);
  }
  return { resolve, read, open, openRequirementPreview, prepareSavedContinuation, promoteSavedCopy, register, projectRows, lifecycle, deleteCloudCaches, remoteLifecycle, accountDisplayLinks, capture, observe, store, directory,
    transferSources: deviceHistory.transferSources, exportPortable: deviceHistory.exportPortable, importPortable: deviceHistory.importPortable,
    deliveryWorkspaceReady(handle) {
      if (!observed.has(handle)) throw Error('本机会话尚未登记');
      return observed.get(handle).workspaceReady;
    },
    bindContinuationArtifacts, prepareContinuation: deviceHistory.prepareContinuation, verifyRecoverySend: deviceHistory.verifyRecoverySend,
    verifyRetiredToolSend: deviceHistory.verifyRetiredToolSend, checkpointRetiringRunner: deviceHistory.checkpointRetiringRunner,
    backfill: deviceHistory.refresh,
    captureScope: () => scoped.actor(), guardScope: captured => scoped.guard(captured),
    async indexedRow(id) {
      const captured = scoped.actor();
      const row = await store.get(id);
      scoped.guard(captured); return row && scoped.readable(row, captured) ? row : null;
    },
    list: options => scoped.list(options),
    async page(options) {
      const current = scoped.actor();
      const view = !current.readScope || options?.viewer?.user === '' ? signedOut : scoped;
      const captured = view === signedOut ? signedOut.actor() : current;
      const result = await view.page(options, captured);
      scoped.guard(current);
      upgradeStoredReceipts(captured);
      return { ...result, chats: result.chats.map(row => {
        const { displayCloudSourceId: ignored, ...entry } = row;
        const source = cloudCacheSourceId(row, captured.identity);
        return source ? { ...entry, displayCloudSourceId: source } : entry;
      }) };
    },
    lifecycleRows: () => scoped.lifecycleRows(),
    async indexedRows(archived, limit) {
      const captured = scoped.actor();
      const items = []; let after;
      do {
        const page = await scoped.list({ archived, after, limit: Math.min(200, Math.max(1, limit - items.length)) }, captured);
        items.push(...page.items); after = page.next;
      } while (after && items.length < limit);
      // The desktop IPC rechecks merged rows. Keep native owner evidence
      // inside the main process until that last check projects the public row.
      return access.authorizedRows(app, items, identityOf(), true);
    },
    close() { return closing ||= (async () => {
      for (const entry of observed.values()) entry.dispose();
      await Promise.all([...observed.values()].map(entry => entry.flush()));
      closed = true; artifactUpdates.removeAllListeners(); previewCache.clear(); observed.clear(); await upgradeWork; await deviceHistory.close(); await store.close();
    })(); } };
}
// Source locators permit passive transcript recovery, not lifecycle ownership
// or interception of an authenticated account original.
function isLocalIdentity(row, id) {
  return !!row && (row.id === id || Array.isArray(row.historyAliasIds) && row.historyAliasIds.includes(id));
}
module.exports = { create, isLocalIdentity, canFollowSavedExecution, cloudCacheSourceId };
