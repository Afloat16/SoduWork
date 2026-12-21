'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { epoch } = require('../conversation/message-time');
const access = require('../conversation/history-access');
const workspaces = require('../conversation/workspace-binding.cjs');
const { localRow } = require('../conversation/requirement-history-preview.cjs');
const { mergeNativeEvidence } = require('../conversation/history-evidence.cjs');
const { isScratchDirectory } = require('../conversation/device-history-artifacts.cjs');

const unavailable = () => Error('未找到可核验的本机会话工作目录');
const relocated = '原工作目录已移动、被替换或无法验证，请重新定位工作目录';

function inSessionScratch(cwd) {
  // The work root may have changed since the archive was written. Walk the
  // verified native path so old allocations and their subdirectories stay private.
  for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const candidateRoot = path.dirname(path.dirname(dir));
    if (isScratchDirectory(candidateRoot, dir, dir, path.basename(dir))) return true;
  }
  return false;
}

async function openArchive(app, session, id, actor, assertActive, openDirectory, draft, verifyDraft) {
  function authorize(row) {
    if (!localRow(row) || row.id !== id || draft && !access.usesDeviceChatContext(app, { chatId: id }, row)) throw unavailable();
    access.assertReadable(app, id, actor, row);
  }
  // Only use this after account, handle and catalog ownership have been checked.
  function withoutDirectory(error) {
    if (draft) return deliver();
    throw error;
  }
  async function deliver(binding) {
    if (verifyDraft) {
      await verifyDraft(assertActive);
      const latest = await session.indexedHistoryRow(id);
      assertActive();
      authorize(latest);
      if (latest.revision !== row.revision || latest.replicaRevision !== row.replicaRevision ||
          latest.cwd !== row.cwd || latest.adapterId !== row.adapterId) throw unavailable();
    }
    return binding ? openDirectory(binding) : { ok: true };
  }
  const row = await session.indexedHistoryRow(id);
  assertActive();
  if (row?.deviceTransferId) {
    if (draft) throw unavailable();
    // Only the local receiver's activated transfer can identify its workspace.
    if (row.id !== id || !localRow({ ...row, deviceTransferId: undefined })) throw unavailable();
    access.assertOwner(app, id, actor, row);
    const received = session.deviceTransfer?.()?.receivedWorkspace(id, row.deviceTransferId, actor.identity);
    const binding = workspaces.read(app, id);
    if (!received || !binding || !workspaces.matches(binding, received) || !workspaces.matches(binding, row.cwd)) throw unavailable();
    return openDirectory(binding);
  }
  authorize(row);
  const binding = workspaces.read(app, id);
  if (binding) return deliver(binding);

  // Older chats may predate directory bindings. Corroborate their catalog
  // entry with native archive metadata, without resuming or relocating them.
  const native = await session.archivedConversation(app, id, { nativeOnly: true, strict: true, metadataOnly: true });
  const latest = await session.indexedHistoryRow(id);
  assertActive();
  authorize(latest);
  if (!native) return withoutDirectory(unavailable());
  if (!localRow(native) || native.id !== id) throw unavailable();
  const evidence = mergeNativeEvidence(latest, native);
  authorize(evidence);
  if (native.creator) authorize({ ...evidence, creator: native.creator });
  if (!path.isAbsolute(native.cwd || '') || !path.isAbsolute(latest.cwd || '') ||
      latest.cwd !== row.cwd || !workspaces.samePath(latest.cwd, native.cwd)) return withoutDirectory(unavailable());
  if (workspaces.read(app, id)) return withoutDirectory(Error(relocated));
  let observed;
  try { observed = workspaces.capture(native.cwd); }
  catch (error) {
    if (error.code === 'WORKSPACE_RELOCATION_REQUIRED' || error.syscall) return withoutDirectory(error);
    throw error;
  }
  if (!workspaces.samePath(observed.cwd, native.cwd)) return withoutDirectory(Error(relocated));
  const indexedAt = epoch(latest.replicaUpdatedAt), nativeAt = epoch(native.at);
  if (indexedAt && nativeAt) {
    // Some Unix filesystems substitute ctime for an unavailable birth time.
    // Timestamps can rule a directory out, but can never grant access to it.
    const stat = fs.statSync(observed.cwd);
    const knownBirth = process.platform === 'darwin' || process.platform === 'win32' || stat.birthtimeMs !== stat.ctimeMs;
    if (knownBirth && stat.birthtimeMs > Math.max(indexedAt, nativeAt) + 2000) return withoutDirectory(Error(relocated));
  }
  return deliver(observed);
}

async function settledHistoryCopy(app, handle, actor, history, assertActive) {
  const source = handle.historyRow();
  const liveOwner = require('../platform-connections/runtime.cjs').connectionScope(actor.identity);
  if (!history || !actor.authenticated || !handle.passiveCloudView || !source.workflow ||
      source.owner !== liveOwner || !actor.identity.clientId || actor.identity.clientId !== source.ownerClientId ||
      !source.ref || source.id !== 'task-execution:' + source.taskId) throw unavailable();
  // Verify this exact Hub run before reading its full journal. A selected
  // sidebar title, a cached status, or a transcript excerpt cannot prove it.
  await handle.verifyIndependentDraft('settled-history');
  assertActive();
  const snapshot = handle.snapshot();
  const handoff = snapshot.cloudHandoff;
  if (handle.historyRow().ref !== source.ref || snapshot.history?.truncated || !snapshot.messages?.length ||
      !handoff || handoff.historyGap || handoff.pendingApprovals || handoff.pendingMessages ||
      handoff.outputError || handoff.outputPending || snapshot.deliveryPending) throw unavailable();
  const account = require('../device-auth-request').accountId(actor.identity);
  const id = require('../conversation/history-cache-policy.cjs').capturedCopyId(actor.identity.hub, account, source.id);
  const existing = await history.indexedRow(id);
  assertActive();
  if (existing?.archived || existing?.deleted) throw unavailable();
  if (existing?.continuedSavedCopy) {
    const segments = require('../conversation/runtime-segments'), record = segments.read(app, id, true);
    if (!record || record.savedCopyRunRef !== source.ref || !require('node:util').isDeepStrictEqual(record.savedCopy, existing.source) ||
        existing.importedHistory || existing.importDigest || existing.id !== id ||
        existing.source?.hub !== actor.identity.hub || existing.source?.account !== account ||
        existing.source?.id !== source.id || existing.savedCopyRunRef !== source.ref || handle.historyRow().ref !== source.ref)
      throw unavailable();
    segments.assertOwner(app, record, actor.identity);
    return { ok: true, chatId: id };
  }
  const receipt = await history.capture(handle, actor.identity);
  assertActive();
  if (receipt?.id !== id) throw unavailable();
  const row = await history.indexedRow(id);
  assertActive();
  if (!row || row.archived || row.deleted || row.capturedRunRef !== source.ref || row.source?.id !== source.id ||
      row.revision !== receipt.revision || !require('../conversation/shared-history.cjs').canFollowSavedExecution(row, actor.identity))
    throw unavailable();
  await handle.verifyIndependentDraft('settled-history');
  assertActive();
  const current = handle.snapshot(), { isDeepStrictEqual } = require('node:util');
  if (handle.historyRow().ref !== source.ref || !isDeepStrictEqual(snapshot.messages, current.messages) ||
      !isDeepStrictEqual(snapshot.tools, current.tools) || current.cloudHandoff?.pendingApprovals ||
      current.cloudHandoff?.historyGap || current.deliveryPending) throw unavailable();
  return { ok: true, chatId: row.id };
}

function create({ app, session, sharedHistory, shell, isRemote = () => false }) {
  return async (event, ref, purpose) => {
    try {
      const handle = session.get(ref);
      if (!handle) throw Error('会话不在了，请重新打开');
      const id = handle.sessionId, actor = access.actor(app);
      function assertActive() {
        if (session.get(ref) !== handle || handle.detached || handle.attachedWindow?.isDestroyed?.() ||
            event.sender?.isDestroyed?.() || !event.sender?.mainFrame || event.senderFrame !== event.sender.mainFrame ||
            handle.attachedWindow?.webContents !== event.sender) throw Error('会话已变化，请重新打开');
        access.assertLocalCurrent(app, actor);
        const settledWorkflow = handle.passiveCloudView && typeof handle.verifyIndependentDraft === 'function' &&
          (purpose === 'settled-history' ? handle.snapshot().cloudHandoff?.canOpenHistoryCopy === true :
            purpose === 'new-chat' && handle.snapshot().historyRecovery?.reasonCode === 'HISTORY_CACHED_TASK_COPY');
        if ((!settledWorkflow && (handle.passiveCloudView || handle.adapterId === 'account-sync' || isRemote(handle))) ||
            session.deviceTransfer?.()?.blocked(id))
          throw Error('此会话没有可打开的本机工作目录');
      }
      assertActive();
      if (purpose === 'settled-history') {
        if (typeof handle.verifyIndependentDraft !== 'function') throw unavailable();
        return await settledHistoryCopy(app, handle, actor, sharedHistory, assertActive);
      }
      if (purpose === 'device-dialogue') {
        // This transition authorizes a text handover only. The fresh chat
        // chooses its own model, workspace, capabilities and account.
        const row = await session.indexedHistoryRow(id);
        assertActive();
        if (!handle.localReplica || !row || row.deleted || row.id !== id) throw unavailable();
        const local = access.classifyLocal(app, id, row);
        if (!access.isDeviceChat(row, local)) throw unavailable();
        access.assertDeviceReadable(app, id, actor, row, local);
        const snapshot = handle.snapshot();
        if (!snapshot.execution?.canForkOnDevice || snapshot.cloudHandoff) throw unavailable();
        const messages = (snapshot.messages || []).filter(message =>
          ['user', 'assistant'].includes(message.role) && !message.nativeStatusOnly && !message.legacyAcpPlan);
        const contextPrompt = messages.length
          ? require('../conversation/device-history-handover.cjs').brief({ messages }) : '';
        return { ok: true, contextPrompt };
      }
      const draft = purpose === 'new-chat';
      const reasonCode = draft && (handle.localReplica || handle.passiveCloudView) && handle.snapshot().historyRecovery?.reasonCode;
      const piDraft = reasonCode === 'HISTORY_UNRESOLVED_TOOLS';
      const cachedTaskDraft = reasonCode === 'HISTORY_CACHED_TASK_COPY';
      if (draft && (!actor.readScope || !handle.localReplica && !(handle.passiveCloudView && cachedTaskDraft) ||
          !['HISTORY_TOO_LARGE', 'NATIVE_SEGMENT_UNAVAILABLE', 'HISTORY_UNRESOLVED_TOOLS', 'HISTORY_CACHED_TASK_COPY'].includes(reasonCode) ||
          piDraft && typeof handle.verifyHistoryDraft !== 'function' ||
          cachedTaskDraft && typeof handle.verifyIndependentDraft !== 'function')) throw unavailable();
      if (draft && typeof handle.verifyIndependentDraft === 'function') {
        // A saved task copy or retired enrollment can only authorize a fresh workspace.
        await handle.verifyHistoryDraft?.(assertActive);
        const continuation = await handle.verifyIndependentDraft();
        assertActive();
        if (!cachedTaskDraft) return { ok: true };
        if (!continuation?.adapterId || !continuation.contextPrompt?.trim()) throw unavailable();
        return { ok: true, continuation: { adapterId: continuation.adapterId, contextPrompt: continuation.contextPrompt } };
      }
      async function openDirectory(binding, cwd = binding.cwd) {
        assertActive();
        try { workspaces.check(binding, cwd); }
        catch (error) {
          if (draft && error.code === 'WORKSPACE_RELOCATION_REQUIRED') return { ok: true };
          throw error;
        }
        if (draft) {
          if (inSessionScratch(binding.cwd)) return { ok: true };
          return { ok: true, cwd: binding.cwd };
        }
        try {
          if (!await shell.openPath(binding.cwd)) return { ok: true };
        } catch { /* The file manager can reject instead of returning an error string. */ }
        return { ok: false, reason: '系统文件管理器无法打开这个目录' };
      }
      if (handle.localReplica) {
        let reference;
        const verifyDraft = piDraft ? async guard => {
          const counts = await handle.verifyHistoryDraft(guard);
          const files = [], artifacts = handle.historyArtifacts;
          const items = (await artifacts?.snapshotAsync?.())?.delivery?.items || [];
          for (const item of items.slice(0, 8)) {
            if (typeof item.relative !== 'string' || !await artifacts.prepare(item.path) || !artifacts.verify(item.path)) continue;
            files.push(path.basename(item.relative).replace(/[\r\n\t]/g, ' ').slice(0, 160));
          }
          guard();
          if (handle.snapshot().historyRecovery?.reasonCode !== reasonCode) throw unavailable();
          const title = String(handle.historyRow()?.title || '').replace(/[\r\n\t]/g, ' ').slice(0, 160);
          reference = { title, messageCount: counts.messageCount, unknownTools: counts.unknownTools, files };
        } : handle.verifyHistoryDraft;
        const result = await openArchive(app, session, id, actor, assertActive, openDirectory, draft,
          draft ? verifyDraft : undefined);
        return reference ? { ...result, reference } : result;
      }
      const cwd = handle.cwd;
      if (!path.isAbsolute(cwd || '')) throw unavailable();
      const binding = handle.workspaceBinding || workspaces.read(app, id) || workspaces.capture(cwd);
      return await openDirectory(binding, cwd);
    } catch (error) {
      if (error.code === 'WORKSPACE_RELOCATION_REQUIRED' || error.syscall) return { ok: false, reason: relocated };
      return { ok: false, reason: String(error.message || error) };
    }
  };
}

module.exports = { create };
