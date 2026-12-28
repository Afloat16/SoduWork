'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const segments = require('../conversation/runtime-segments');
const titles = require('../conversation/titles');
const windowed = require('../pi-session/snapshot-window');
const inputAttachments = require('../conversation/presented-input-attachments.cjs');
const taskTools = require('../pi-session/requirement-tool-page.cjs');
const clone = value => JSON.parse(JSON.stringify(value));
const nativeSource = require('../conversation/native-agent-source.cjs');
const harnesses = require('../conversation/used-harnesses');
const localModels = require('../local-model-store.cjs');
const agentModels = require('../local-agent-model-store.cjs');
const capabilities = require('../model-capability-contract.cjs');
const accessRules = require('../access-control/policy');
const BUSY = '请等待本轮和排队消息完成后切换 Agent';

function switchPolicy(target, ready, sourcePolicy, legacyReadOnly, cwd) {
  const declared = target.accessControl;
  // Only the bundled Pi adapter lives in this desktop. A Runner installation
  // probe without a matching permission contract cannot authorize a switch.
  const support = ready.accessControl ?? (target.transport === 'direct' ? declared : null);
  if (declared?.supported === false && (sourcePolicy || legacyReadOnly)) {
    throw Error('目标 Agent 不支持统一权限，请在新会话中选择该 Agent');
  }
  if (!declared || support?.schema !== accessRules.SCHEMA || support.supported !== declared.supported ||
      (declared.approval === 'acp-request' && support.approval !== 'acp-request')) {
    throw Error('执行机尚未确认目标 Agent 的权限支持，请更新执行机后重试');
  }
  if (!declared.supported) return null;
  // The legacy full/work flag was not consent to unrestricted access.
  const policy = sourcePolicy || accessRules.create(legacyReadOnly ? 'readonly' : 'standard', cwd);
  if (!Array.isArray(support.modes) || !support.modes.includes(policy.mode)) {
    throw Error('目标 Agent 不支持当前权限模式，请先选择兼容的权限');
  }
  return policy;
}

function busy(handle, s = handle.snapshot()) {
  return handle.inFlight?.() || s.execution?.recoveryRequired ||
    s.status === 'unreachable' && s.execution?.terminalConfirmed !== true ||
    ['streaming', 'queued', 'compacting', 'waiting-user'].includes(s.status) ||
    s.pendingUi || s.pendingPermissions?.length || s.queue?.length || s.execution?.queue?.length ||
    s.execution?.turnQueue?.active || s.execution?.turnQueue?.pending?.length;
}
const TERMINAL_GOAL_STATES = new Set(['completed', 'done', 'failed', 'stopped', 'interrupted', 'cancelled', 'canceled']);
function goalSwitchBlocked(snapshot) {
  const execution = snapshot?.execution || {};
  if (!execution.configured) return false;
  if (execution.active || execution.running || execution.recoveryRequired || execution.paused ||
      execution.pendingPermissions?.length || execution.queue?.length ||
      execution.turnQueue?.active || execution.turnQueue?.pending?.length) return true;
  if (execution.terminalConfirmed) return false;
  const state = String(execution.harness?.state || '').toLowerCase();
  return !TERMINAL_GOAL_STATES.has(state);
}
function implicitDeviceModel(identity, agentId, resolveSaved = false) {
  try {
    // Let the model resolver honor a saved preference, including a removed model.
    const preference = agentModels.configured() && agentModels.fromIdentity(identity, agentId);
    if (preference?.configured) return resolveSaved ? preference.modelName : '';
    const required = agentId === 'pi' ? ['streaming'] : [];
    return localModels.get().usable.find(model => !capabilities.incompatibility(model, required))?.name || '';
  } catch {
    // An unreadable device catalog must still allow normal default resolution.
    return '';
  }
}
function descriptor(raw, history = raw.historyRow?.()) {
  const nativeDispatchId = history?.nativeDispatchId;
  return { sessionId: raw.sessionId, adapterId: raw.adapterId, ref: raw.ref,
    ...(typeof history?.nativeSessionStarted === 'boolean' ? { started: history.nativeSessionStarted } : {}),
    ...(nativeDispatchId ? { nativeDispatchId } : {}),
    path: raw.resumeLocation?.() || (raw.adapterId !== 'pi' ? raw.sessionId : '') };
}
function resumeOptions({ ownerModelReplacement, ...options }) {
  let row = segments.read(options.app, options.runtimeConversationId);
  if (!row) return { options, row: null };
  if (options.deviceContinuationGrant) {
    const granted = require('../conversation/device-local-continuation.cjs').assert(
      options.deviceContinuationGrant, options.app, options.identity, row.id);
    if (!segments.matchesExecution(row, granted.executionOwner, granted.executionHub))
      throw Error('执行账号已变化，请从本机历史新建执行段');
  } else {
    segments.assertOwner(options.app, row, options.identity);
    if (row.deviceShared && !segments.matchesExecution(row, segments.scope(options.identity), options.identity.hub))
      throw Error('执行账号已变化，请在本机桌面重新打开会话');
  }
  if (options.workspaceBinding) {
    const workspaces = require('../conversation/workspace-binding.cjs');
    workspaces.check(options.workspaceBinding);
    row = { ...row, cwd: options.workspaceBinding.cwd,
      accessPolicy: workspaces.rebasePolicy(row.accessPolicy, options.workspaceBinding) };
  }
  const runner = row.active.adapterId !== 'pi';
  const canResume = runner ? row.active.path : row.active.path && fs.existsSync(row.active.path);
  // Only the main process can confirm a new picker choice from a private
  // owner preview. Ordinary opens may still carry the previous chat's picker.
  const replaceModel = ownerModelReplacement === true && !row.deviceShared && !options.deviceContinuationGrant &&
    typeof options.modelName === 'string' && Boolean(options.modelName.trim());
  const choice = replaceModel ? {
    modelName: options.modelName.trim(), modelProviderId: String(options.modelProviderId || '').trim(),
    reasoningEffort: '', thinkingLevel: '',
  } : {
    modelName: row.active.adapterId === 'codex' ? row.active.modelName : row.active.modelName || undefined,
    modelProviderId: row.active.modelProviderId,
    reasoningEffort: row.active.reasoningEffort ?? options.reasoningEffort,
    ...(row.active.adapterId === 'pi' && row.active.reasoningEffort ? { thinkingLevel: row.active.reasoningEffort } : {}),
  };
  return { row, replaceModel, options: { ...options, adapterId: row.active.adapterId, cwd: row.cwd,
    resumeCwd: row.cwd, resumePath: canResume ? row.active.path : '',
    ...(runner ? { nativeDispatchId: row.active.nativeDispatchId || '',
      nativeSessionStarted: row.active.nativeDispatchId ? row.active.started !== false : undefined,
      verifyLegacySegment: !row.active.nativeDispatchId } : {}),
    resumedConversation: true, sessionTitle: segments.title(row), ...choice,
    accessPolicy: row.accessPolicy, readOnly: row.readOnly, activePluginIds: row.activePluginIds,
    contextPrompts: [...(options.contextPrompts || []), row.deviceHistoryComplete
      ? require('../conversation/device-history-handover.cjs').brief(row.prefix, { row: row.deviceHistoryContext || row,
        cwd: row.cwd, attachments: row.deviceHistoryContext?.attachments || row.historyRecovery?.attachments || [] })
      : segments.brief(row.prefix)] } };
}
function create({ raw: initial, options, restored, openNative, disposeNative, probe, catalog, changed,
  verifyRecoveredTurn, checkpointRetiringRunner }) {
  let raw = initial, record = restored, switching = false, closed = false, unsub = null, switchingCompletion = null, pendingModel = null;
  let pendingPiAdmission = null, piAdmissionError = null, pendingAccess = null;
  let prefix = restored?.prefix || { messages: [], tools: [] }, persistError = '';
  const listeners = new Set(), overlays = Object.create(null), methods = new Map();
  const pagedInputs = inputAttachments.create();
  const publicId = restored?.id || initial.sessionId, publicRef = options.ref || initial.ref;
  let generatedTitle = options.app?.getPath && titles.read(options.app, publicId)?.generatedTitle;
  // UI/service decorations live on the conversation, not the disposable native segment.
  overlays.ui = initial.ui || {};
  const originAdapter = restored?.originAdapter || initial.adapterId;
  // Fix account ownership when opening the conversation; do not first resolve expired historical credentials during a later runtime switch.
  // Validate current credentials for each operation and retain only the identity fingerprint, not a login token.
  let owner = '';
  try { if (options.identity?.session) owner = segments.scope(options.identity); }
  catch (_) { /* Expired credentials permit local history viewing but cannot authorize runtime switching. */ }
  const environment = { hub: options.identity?.hub, clientId: options.identity?.clientId };
  function switchIdentity(selection) {
    const current = selection.identity || options.identity;
    if (options.deviceContinuationGrant) require('../conversation/device-local-continuation.cjs').assert(
      options.deviceContinuationGrant, options.app, current, publicId);
    if (!owner || segments.scope(current) !== owner || current.hub !== environment.hub || current.clientId !== environment.clientId)
      throw Error('账号或服务已变化，请重新打开这条会话');
    return current;
  }
  function snapshot(value) {
    const s = nativeSource.snapshot(value || raw.snapshot(), raw.adapterId);
    if (!record) return { ...s, runtimeSwitching: switching };
    return { ...s, runtimeSwitching: switching, ...(record.historyRecovery ? {
      historyRecovery: { ...record.historyRecovery, prefixMessageCount: prefix.messages.length },
    } : {}),
      usageReceipts: [...(prefix.usageReceipts || []), ...(s.usageReceipts || [])],
      turnMetrics: [...(prefix.turnMetrics || []), ...(s.turnMetrics || []).map(metric => ({ ...metric,
        fromMessage: metric.fromMessage + prefix.messages.length, toMessage: metric.toMessage + prefix.messages.length }))],
      messages: [...prefix.messages, ...(s.messages || [])],
      tools: [...prefix.tools, ...(s.tools || []).map(t => ({ ...t, after: Number(t.after || 0) + prefix.messages.length }))] };
  }
  function emit(event, value) {
    const snap = snapshot(value);
    for (const fn of listeners) { try { fn(event, snap); } catch (_) { /* independent observers */ } }
  }
  function admitPiTurn(key, args) {
    const native = raw, access = require('../conversation/history-access');
    const actor = options.app && access.actor(options.app);
    const workspace = handle.workspaceBinding || options.workspaceBinding;
    const refuse = error => {
      const result = { ok: false, reason: String(error.message || error) };
      return key === 'submit' ? { accepted: false, result } : result;
    };
    if (piAdmissionError) return refuse(piAdmissionError);
    // Pi creates its journal lazily. The manifest queue dispatches all turns
    // waiting on this first fence, or restores the previous state if none ran.
    if (!pendingPiAdmission) {
      const before = record;
      const attempt = { requests: [], sealed: false, identity: require('node:crypto').randomUUID() };
      pendingPiAdmission = attempt;
      record = { ...before, active: { ...before.active, piAdmissionAttempt: attempt.identity, started: true } };
      attempt.done = segments.save(options.app, record, undefined, current => {
        if (!current || current.owner !== before.owner || current.executionOwner !== before.executionOwner ||
            current.executionHub !== before.executionHub ||
            current.active.sessionId !== native.sessionId || current.active.piAdmissionVersion !== 1 || current.active.started !== false)
          throw Error('会话的执行段已变化，请重新打开');
      }, () => {
        attempt.sealed = true;
        let entered = false;
        for (const request of attempt.requests) if (request.dispatch()) entered = true;
        return entered;
      }).then(entered => {
        if (entered === false) record = before;
      }, error => {
        // A failed write or a changed manifest cannot license a retry unless
        // the original allocation is still explicitly marked as unstarted.
        let current;
        try { current = segments.read(options.app, publicId, true); } catch { /* Keep an uncertain allocation fenced. */ }
        if (current && current.owner === before.owner && current.executionOwner === before.executionOwner &&
            current.executionHub === before.executionHub &&
            current.active.sessionId === native.sessionId && current.active.piAdmissionVersion === 1 &&
            current.active.started === false) record = before;
        else piAdmissionError = error;
        for (const request of attempt.requests) request.deny(error);
      }).finally(() => { pendingPiAdmission = null; });
    }
    const attempt = pendingPiAdmission;
    if (attempt.sealed) return attempt.entered ? native[key](...args) : refuse(Error('会话状态正在确认，请稍后重试'));
    const admission = new Promise((resolve, reject) => {
      attempt.requests.push({
        deny: error => resolve(refuse(error)),
        dispatch() {
          try {
            if (closed || switching || native !== raw) throw Error('会话已变化，请重新打开');
            if (actor) access.assertLocalCurrent(options.app, actor);
            if (workspace) require('../pi-session/resume-cwd').check(workspace, native.cwd);
            if (options.deviceContinuationGrant) switchIdentity({});
          } catch (error) {
            // Complete the rejection after the safe rollback has finished.
            void attempt.done.then(() => resolve(refuse(error)));
            return false;
          }
          attempt.entered = true;
          try {
            const reply = native[key](...args);
            void Promise.all([reply, attempt.done]).then(([value]) => resolve(value), reject);
          } catch (error) { reject(error); }
          return true;
        },
      });
    });
    if (key === 'send') return admission;
    // Local callers await receipt.completion directly. The desktop IPC awaits
    // admission first so a denied turn can keep its unsent composer draft.
    return {
      accepted: true, queued: true,
      get completion() { return admission.then(reply => reply.completion || reply.result || reply); },
      then(resolve, reject) { return admission.then(resolve, reject); },
    };
  }
  function subscribe() {
    unsub?.(); unsub = raw.on?.((event, value) => {
      if (closed) return;
      // A newly-created Runner segment has no archive until the first dispatch.
      // Persist admission immediately, then recovery can load its native journal.
      if (record && event.kind !== 'block' && !(pendingPiAdmission && !pendingPiAdmission.entered)) {
        const snap = value || raw.snapshot();
        const current = raw.historyRow?.();
        const accessPolicy = snap.nextAccessPolicy || snap.accessPolicy || record.accessPolicy;
        const next = { ...record, title: segments.title(record) || current?.title || '', accessPolicy,
          readOnly: accessPolicy ? accessPolicy.mode === 'readonly' : record.readOnly,
          activePluginIds: snap.activePlugins || record.activePluginIds,
          active: { ...record.active, ...descriptor(raw, current),
            ...segments.modelChoice(snap.modelSelection, record.active),
            ...(raw.adapterId === 'codex' || snap.thinking?.supported ? { reasoningEffort: snap.thinking?.level || '' } : {}),
            usedHarnesses: harnesses.merge(record.active.usedHarnesses,
              current?.usedHarnesses || harnesses.fromSnapshot(snap, raw.adapterId)),
            started: record.active.piAdmissionVersion === 1 ? record.active.started
              : typeof current?.nativeSessionStarted === 'boolean' ? current.nativeSessionStarted
              : record.active.started || Number(current?.count || 0) > 0 } };
        if (next.title !== record.title || JSON.stringify(next.active) !== JSON.stringify(record.active) ||
            JSON.stringify(next.accessPolicy) !== JSON.stringify(record.accessPolicy) ||
            JSON.stringify(next.activePluginIds) !== JSON.stringify(record.activePluginIds)) {
          record = next;
          void segments.save(options.app, record).then(() => { persistError = ''; }, error => { persistError = String(error.message || error); });
        }
      }
      emit(event, value);
    });
  }
  async function selectAgent(agentId, selection = {}) {
    if (closed || switching) return { ok: false, reason: '正在切换会话，请稍候' };
    if (pendingPiAdmission) return { ok: false, code: 'EXECUTION_SWITCH_BUSY', reason: BUSY };
    if (pendingModel) return { ok: false, reason: '正在切换模型，请稍候再切换 Agent' };
    if (pendingAccess) return { ok: false, reason: '正在保存权限，请稍候再切换 Agent' };
    if (String(agentId) === raw.adapterId) return { ok: true, snapshot: snapshot() };
    if (busy(raw)) return { ok: false, code: 'EXECUTION_SWITCH_BUSY', reason: BUSY };
    let before = snapshot();
    if (goalSwitchBlocked(before))
      return { ok: false, reason: '请先结束目标模式，再切换 Agent' };
    const target = catalog.runtime(agentId);
    if (!target) return { ok: false, reason: '未知 Agent，请刷新后重试' };
    switching = true; emit({ kind: 'runtime-switching' });
    let candidate = null;
    try {
      // Routine process projections deliberately defer large tool bodies.
      // Freeze the complete old segment before it is disposed, so historical
      // tool details and a later reopen retain the original receipts.
      const archive = raw.adapterId === 'pi' && before.archiveWindow;
      if (archive || typeof raw.snapshotAsync === 'function') {
        const options = archive ? { completeHistory: true } : undefined;
        const full = typeof raw.snapshotAsync === 'function' ? await raw.snapshotAsync(options) : raw.snapshot(options);
        if (archive && full.archiveWindow) throw Error('未能取得完整的会话历史，请重新打开后再切换 Agent');
        before = snapshot(full);
        if (closed || busy(raw)) throw Error(closed ? '会话已关闭，本次切换已取消' : BUSY);
        if (goalSwitchBlocked(before)) throw Error('请先结束目标模式，再切换 Agent');
      }
      await selection.validate?.();
      const identity = switchIdentity(selection);
      if (persistError) { await segments.save(options.app, record); persistError = ''; }
      let recovery = record?.historyRecovery;
      if (recovery?.retiredRunnerSources?.length && raw.adapterId !== 'pi') {
        await segments.flush(options.app, publicId);
        const sources = await checkpointRetiringRunner?.(publicId, raw);
        if (!sources?.length) throw Error('无法核验当前执行段的原始记录，请稍后再切换 Agent');
        recovery = { ...recovery, retiredRunnerSources: sources };
      }
      if (recovery?.transcriptTail) {
        const visible = require('../conversation/conversation-transcript.cjs').conversationTranscriptMessages;
        const index = recovery.transcriptTail.prefixLength;
        const displayed = visible(before.messages)[index];
        if (displayed) {
          // Once retired, this segment will be read from the frozen display.
          // Commit the user's actual native receipt while the source is active.
          await segments.flush(options.app, publicId);
          const confirmed = await verifyRecoveredTurn?.(publicId);
          const signed = visible(confirmed?.prefix?.messages)[index];
          if (displayed.role !== 'user' || signed?.role !== 'user' || displayed.text !== signed.text)
            throw Error('这条消息的执行回执尚未确认，请稍后再切换 Agent');
          const { transcriptTail, ...settled } = recovery;
          recovery = settled;
        }
      }
      const ready = await probe(options.app, agentId);
      if (!ready?.ok) throw Error(ready?.reason || '此 Agent 尚不可用');
      const sourcePolicy = accessRules.normalize(before.nextAccessPolicy || before.accessPolicy, raw.cwd);
      if (!sourcePolicy && (record?.accessPolicy || options.accessPolicy)) throw Error('无法确认当前会话权限，请重新打开后重试');
      const legacyReadOnly = Boolean(before.readOnly || raw.readOnly || record?.readOnly || options.readOnly ||
        before.mode === 'readonly' || options.mode === 'readonly');
      const policy = switchPolicy(target, ready, sourcePolicy, legacyReadOnly, raw.cwd);
      let modelName = typeof selection.modelName === 'string' ? selection.modelName : '';
      if (typeof selection.modelName !== 'string' && target.modelMode === 'managed') {
        const carried = catalog.runtime(raw.adapterId)?.modelMode === 'managed' && before.modelSelection?.name;
        const modelChoice = require('../../core/model-choice');
        if (ready.vendorAccountOnly && target.vendorModels) {
          // This Runner lacks an enterprise model. A saved device model can
          // still run locally; otherwise the new segment uses its CLI account.
          const deviceModel = typeof carried === 'string' && carried.startsWith('local:') ? carried :
            implicitDeviceModel(identity, agentId, true);
          modelName = deviceModel || modelChoice.vendorModelRef(agentId, '');
        } else modelName = (carried && !modelChoice.parseVendorModelRef(carried) ? carried : '') || implicitDeviceModel(identity, agentId);
      }
      const nextOptions = { ...options, ref: 'chat-' + crypto.randomUUID(), cwd: raw.cwd, adapterId: agentId,
        accessConversationId: publicId,
        sessionTitle: segments.title(record) || raw.historyRow?.()?.title || '',
        modelName, modelProviderId: typeof selection.modelProviderId === 'string' ? selection.modelProviderId : modelName && target.modelMode === 'managed' &&
          catalog.runtime(raw.adapterId)?.modelMode === 'managed' && before.modelSelection?.name === modelName
          ? before.modelSelection.providerId || '' : '',
        reasoningEffort: typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort : '',
        thinkingLevel: typeof selection.thinkingLevel === 'string' ? selection.thinkingLevel : '',
        resumePath: '', resumeCwd: '', runtimeConversationId: '',
        nativeDispatchId: '', nativeSessionStarted: undefined, verifyLegacySegment: false,
        // A fresh native segment does not replay the original archive's failure receipt.
        retainedHistoryId: '', retainedExecutionFailure: false,
        intent: '', mode: '', goal: '', acceptance: '', accessPolicy: policy, readOnly: policy?.mode === 'readonly',
        activePluginIds: before.activePlugins || [],
        contextPrompts: [...(options.contextPrompts || []), segments.brief(before)] };
      candidate = await openNative({ ...nextOptions, identity });
      await selection.validate?.();
      if (closed || busy(raw)) throw Error(closed ? '会话已关闭，本次切换已取消' : BUSY);
      const next = candidate.raw;
      for (const binding of raw.taskBindings || []) {
        const result = await next.bindTask?.(binding.taskId, binding.title || binding.taskTitle);
        if (result?.ok === false) throw Error(result.reason || '需求关联无法保留');
      }
      const old = raw, oldDescriptor = { ...descriptor(old), usedHarnesses:
        old.historyRow?.()?.usedHarnesses || harnesses.fromSnapshot(old.snapshot(), old.adapterId) };
      // Freeze the exact trusted index before retiring the old native segment.
      // Its original scan boundary cannot be reconstructed from chat text later.
      const artifactSnapshot = await require('../conversation/artifact-runtime').snapshotAsync(handle);
      const versions = require('../conversation/runtime-artifacts.cjs');
      const artifactHistory = versions.capture(require('../conversation/delivery-workspace.cjs').root(old.cwd, old.deliveryWorkspace), artifactSnapshot, { sessionId: old.sessionId, adapterId: old.adapterId },
        versions.continuedPlugins(handle)?.receipt);
      await selection.validate?.();
      switchIdentity(selection);
      if (closed) throw Error('会话已关闭，本次切换已取消');
      const latest = raw.snapshot();
      if (busy(raw, latest)) throw Error(BUSY);
      const currentPolicy = accessRules.normalize(latest.nextAccessPolicy || latest.accessPolicy, raw.cwd);
      if (currentPolicy?.revision !== sourcePolicy?.revision || currentPolicy?.mode !== sourcePolicy?.mode)
        throw Error('会话权限已变化，请重新切换 Agent');
      const candidateState = next.snapshot();
      const received = accessRules.normalize(candidateState.accessPolicy, raw.cwd);
      if (candidateState.nextAccessPolicy || received?.mode !== policy?.mode || received?.revision !== policy?.revision ||
          (policy && candidateState.accessControl?.supported === false)) {
        throw Error('目标 Agent 未确认当前会话权限，已取消切换');
      }
      // The sealed prefix is immutable. Copy only this runtime's new messages
      // before namespacing native IDs, keeping old references stable.
      const messages = clone((before.messages || []).slice(prefix.messages.length));
      const tools = clone((before.tools || []).slice(prefix.tools.length));
      const ids = new Map(tools.map(tool => [tool.id, old.sessionId + ':' + tool.id]));
      for (const tool of tools) tool.id = ids.get(tool.id);
      for (const message of messages) for (const block of message.blocks || [])
        if (block.toolCall?.id && ids.has(block.toolCall.id)) block.toolCall.id = ids.get(block.toolCall.id);
      const historical = { messages: [...prefix.messages, ...messages], tools: [...prefix.tools, ...tools],
        usageReceipts: [...(prefix.usageReceipts || []), ...clone((before.usageReceipts || []).slice(prefix.usageReceipts?.length || 0))],
        turnMetrics: [...(prefix.turnMetrics || []), ...clone((before.turnMetrics || []).slice(prefix.turnMetrics?.length || 0))] };
      const nextRecord = { version: 1, id: publicId, owner: record?.deviceShared ? record.owner : owner,
        ...(record?.savedCopy ? { savedCopy: record.savedCopy, savedCopyRunRef: record.savedCopyRunRef, hub: record.savedCopy.hub } : {}),
        ...(record?.deviceShared ? { deviceShared: true, executionOwner: owner, executionHub: record.executionHub } : {}),
        ...(record?.deviceHistoryComplete ? { deviceHistoryComplete: true, usedHarnesses: record.usedHarnesses, deviceTransferId: record.deviceTransferId || '',
          deviceHistoryContext: record.deviceHistoryContext, historyRecovery: recovery } : {}),
        title: segments.title(record) || old.historyRow?.()?.title || '', cwd: old.cwd, originAdapter,
        at: Date.now(), prefix: historical, artifactHistory,
        accessPolicy: policy, readOnly: nextOptions.readOnly,
        activePluginIds: before.activePlugins || [],
        segments: [...(record?.segments || []), oldDescriptor],
        active: { ...descriptor(next), ...segments.modelChoice(candidateState.modelSelection, nextOptions),
          ...(record?.deviceShared ? { executionOwner: owner } : {}),
          ...(record?.deviceHistoryComplete && agentId === 'pi' ? { piAdmissionVersion: 1 } : {}),
          ...(agentId === 'codex' || candidateState.thinking?.supported ? { reasoningEffort: candidateState.thinking?.level || '' } : {}),
          started: false, usedHarnesses: [] } };
      if (closed) throw Error('会话已关闭，本次切换已取消');
      await segments.save(options.app, nextRecord, prefix);
      if (closed) {
        if (record) await segments.save(options.app, record);
        else await segments.remove(options.app, publicId);
        throw Error('会话已关闭，本次切换已取消');
      }
      record = nextRecord; prefix = record.prefix; raw = next;
      overlays.bindSwitchedBackgroundProof?.(record.historyRecovery);
      pagedInputs.clear();
      changed(candidate); subscribe(); candidate = null;
      // Old native close must not unsubscribe the conversation's memory observer.
      if (old.ui === overlays.ui) old.ui = {};
      raw.ui = overlays.ui;
      for (const key of ['captureDelivery', 'captureArtifactTurn']) {
        if (typeof overlays[key] === 'function') raw[key] = overlays[key];
      }
      await disposeNative(oldDescriptor).catch(() => {});
      overlays.usageAgentKey = agentId;
      switching = false; emit({ kind: 'runtime-changed' });
      return { ok: true, adapterId: agentId, displayName: raw.displayName, snapshot: snapshot() };
    } catch (error) {
      if (candidate) await disposeNative(descriptor(candidate.raw)).catch(() => {});
      return { ok: false, reason: String(error.message || error) };
    } finally { switching = false; if (!closed) emit({ kind: 'runtime-switch-settled' }); }
  }
  function beginSwitch(...args) {
    if (switchingCompletion) return Promise.resolve({ ok: false, reason: '正在切换 Agent，请稍候' });
    const job = selectAgent(...args).finally(() => { if (switchingCompletion === job) switchingCompletion = null; });
    switchingCompletion = job; return job;
  }
  function segmentWindow(value) {
    const end = windowed.requestedEnd(value);
    return { ...windowed.limits(value), toolBefore: value?.toolBefore, ...(end === null ? {} : { messageEnd: Math.max(0, end - prefix.messages.length) }) };
  }
  function recoveryPage(page) {
    if (!record.historyRecovery) return page;
    const prefixMessageCount = prefix.messages.length;
    const first = page.history.messageIndices[0];
    // A page can begin at an old reply whose user message is on the preceding
    // page. Use its original turn when resolving archived delivery links.
    if (first < prefixMessageCount && page.messages[0]?.role === 'assistant') {
      for (let i = first - 1; i >= 0; i--) {
        if (prefix.messages[i]?.role !== 'user') continue;
        page.history.leadingUserMessageIndex = i;
        delete page.history.leadingUserSubmissionId;
        delete page.history.leadingUserSentAt;
        delete page.history.leadingInstallOnly;
        Object.assign(page.history, windowed.leadingUserMetadata(prefix.messages[i]));
        break;
      }
    }
    return { ...page, historyRecovery: { ...record.historyRecovery, prefixMessageCount } };
  }
  function combinedArchivePage(value, nativePage) {
    const page = nativeSource.snapshot(nativePage, raw.adapterId), nativeHistory = page.history;
    const { messageLimit, toolLimit } = windowed.limits(value), offset = prefix.messages.length;
    const total = offset + nativeHistory.totalMessages, end = Math.min(windowed.requestedEnd(value) ?? total, total);
    const prefixEnd = Math.min(offset, end);
    // A synchronous Pi process projection may contain only its latest 240 raw
    // rows. Never put frozen prefix entries on the other side of an unread gap.
    const prefixCount = nativeHistory.messageStart === 0 ? prefixEnd - Math.max(0, end - messageLimit) : 0;
    const requirement = taskTools.bound(page), cursor = requirement && taskTools.cursor(value);
    const cursorInPrefix = cursor && prefix.tools.some(tool => tool.id === cursor);
    const earlier = prefixCount > 0 ? windowed.limitSnapshot(prefix, {
      messageEnd: prefixEnd, messageLimit: prefixCount, toolLimit, ...(cursorInPrefix ? { toolBefore: cursor } : {}),
    }, { requirementTools: requirement }) : null;
    const leading = earlier?.messages.length || 0;
    const messages = [...(earlier?.messages || []), ...page.messages];
    const laterTools = page.tools.map(tool => ({ ...tool, after: leading + tool.after }));
    const joined = requirement && taskTools.join({ tools: earlier?.tools || [], before: earlier?.history?.toolPageBefore },
      { tools: laterTools, before: nativeHistory.toolPageBefore });
    const tools = joined ? joined.tools : windowed.selectTools([...(earlier?.tools || []), ...laterTools], 0, toolLimit);
    const indices = [...(earlier?.history.messageIndices || []), ...nativeHistory.messageIndices.map(index => offset + index)];
    const start = earlier?.history.messageStart ?? Math.min(end, offset + nativeHistory.messageStart);
    const totalTools = prefix.tools.length + nativeHistory.totalTools;
    return recoveryPage({ ...page, runtimeSwitching: switching,
      messages, tools, turnMetrics: [...(earlier?.turnMetrics || []), ...(page.turnMetrics || []).map(turn => ({
        ...turn, fromMessage: offset + turn.fromMessage, toMessage: offset + turn.toMessage }))],
      toolPreparations: (page.toolPreparations || []).map(row => ({ ...row, after: leading + row.after })),
      history: { ...nativeHistory, ...(requirement ? { toolPageBefore: joined.before } : {}), ...(leading ? { leadingUserSubmissionId: earlier.history.leadingUserSubmissionId,
        leadingUserSentAt: earlier.history.leadingUserSentAt, leadingInstallOnly: earlier.history.leadingInstallOnly } : {}),
        ...(end < offset ? { nextIsUser: prefix.messages[end]?.role === 'user' } : {}),
        messageLimit, messageStart: start, messageEnd: end, messageIndices: indices, totalMessages: total, totalTools,
        loadedMessages: messages.length, loadedTools: tools.length, truncated: start > 0 || end < total || !requirement && tools.length < totalTools } });
  }
  const own = {
    selectAgent: beginSwitch, snapshot,
    // Generation receipts are keyed by the native handle, not this facade.
    pluginValidationRecords: () => require('../pi-session/plugin-generation-gate.cjs').records(raw),
    toolDetail(id) {
      const old = prefix.tools.find(tool => String(tool.id) === String(id));
      if (old) return old;
      const detail = raw.toolDetail?.(id);
      const fallback = value => value || raw.snapshot().tools?.find(tool => String(tool.id) === String(id)) || null;
      return detail?.then ? Promise.resolve(detail).then(fallback) : fallback(detail);
    },
    uiSnapshot(value) {
      if (!record) return { ...nativeSource.snapshot(raw.uiSnapshot?.(value) || windowed.limitSnapshot(snapshot(), value), raw.adapterId), runtimeSwitching: switching };
      const state = raw.snapshot();
      if (raw.adapterId === 'pi' && state.archiveWindow && raw.uiSnapshot) return combinedArchivePage(value, raw.uiSnapshot(segmentWindow(value)));
      return recoveryPage(windowed.limitSnapshot(snapshot(state), value));
    },
    async readHistoryPage(value) {
      if (!raw.readHistoryPage || (record && (raw.adapterId !== 'pi' || !raw.snapshot().archiveWindow))) return own.uiSnapshot(value);
      const owner = raw, request = record ? segmentWindow(value) : value;
      const page = await owner.readHistoryPage(request);
      if (closed || raw !== owner || switching) throw Error('执行底座已变化，请重新打开历史');
      const result = record ? combinedArchivePage(value, page) : { ...nativeSource.snapshot(page, owner.adapterId), runtimeSwitching: switching };
      pagedInputs.remember(result.messages);
      return result;
    },
    hasPresentedInputAttachment(token, size) {
      return !closed && !switching && (pagedInputs.has(token, size) || inputAttachments.contains(snapshot().messages, token, size));
    },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    applyGeneratedTitle(title) {
      generatedTitle = title;
      emit({ kind: 'renamed' });
    },
    inFlight: () => switching || Boolean(pendingPiAdmission || raw.inFlight?.()),
    historyRow(s) {
      const current = raw.historyRow?.(s);
      if (!current && (!record || (!raw.taskIds?.length && !segments.hasHistory(record)))) return null;
      const base = current || { ...segments.row(record), count: (prefix.messages || []).length };
      return { ...base, id: publicId, ref: publicRef,
        ...(record?.deviceShared ? { workOwner: record.owner } : {}),
        usedHarnesses: harnesses.merge(harnesses.fromRecord(record),
          current?.usedHarnesses || harnesses.fromSnapshot(raw.snapshot(), raw.adapterId)),
        ...(record ? { title: segments.title(record) || current?.title || '' } : {}),
        ...(generatedTitle ? { title: generatedTitle } : {}), adapterId: raw.adapterId };
    },
    async close() { closed = true; unsub?.(); listeners.clear(); pagedInputs.clear(); overlays.ui?.memorySubscription?.();
      await switchingCompletion;
      await pendingModel;
      await pendingPiAdmission?.done;
      if (record) await segments.flush(options.app, publicId); return true; },
  };
  const handle = new Proxy({}, {
    get(_target, key) {
      if (key === 'ref') return publicRef;
      if (key === 'sessionId') return publicId;
      if (key === 'nativeSessionId') return raw.sessionId;
      if (key === 'runtimeOriginAdapter') return originAdapter;
      if (key === 'artifactHistory') return record?.artifactHistory;
      if (key === 'artifactState') return record ? raw.snapshot() : undefined;
      if (key === 'runtimeAdapters') return [...new Set([originAdapter, ...(record?.segments || []).map(s => s.adapterId), raw.adapterId])];
      if (Object.hasOwn(overlays, key)) return overlays[key];
      if (Object.hasOwn(own, key)) return own[key];
      const value = raw[key];
      if (typeof value !== 'function') return value;
      if (methods.get(key)?.source !== value) methods.set(key, { source: value, call: (...args) => {
        if (options.deviceContinuationGrant && ['submit', 'send', 'bindTask'].includes(key)) {
          const continuation = require('../conversation/device-local-continuation.cjs');
          continuation.assert(options.deviceContinuationGrant, options.app, options.identity, publicId);
          continuation.assertSelections(key === 'bindTask' ? { taskId: args[0] } : args[2]);
        }
        if ((closed || switching) && ['send', 'submit', 'selectModel', 'setThinkingLevel', 'setAccessPolicy', 'manageGrants', 'bindTask'].includes(key)) {
          const result = { ok: false, reason: closed ? '会话已关闭，请重新打开' : '正在切换 Agent，请稍候再发送' };
          return key === 'submit' ? { accepted: false, result } : result;
        }
        if (key === 'setThinkingLevel' && pendingModel) return { ok: false, reason: '正在切换模型，请稍候' };
        if (key === 'setAccessPolicy') {
          if (pendingAccess) return { ok: false, reason: '正在保存权限，请稍候' };
          const result = raw[key](...args);
          if (!result?.then) return result;
          const job = Promise.resolve(result).finally(() => { pendingAccess = null; });
          pendingAccess = job; return job;
        }
        if (key === 'selectModel') {
          if (pendingModel) return { ok: false, reason: '正在切换模型，请稍候' };
          const result = raw[key](...args);
          if (!result?.then) return result;
          const job = Promise.resolve(result).finally(() => { if (pendingModel === job) pendingModel = null; });
          pendingModel = job; return job;
        }
        if ((key === 'submit' || key === 'send') && record?.active.piAdmissionVersion === 1 &&
            (piAdmissionError || pendingPiAdmission || record.active.started === false)) return admitPiTurn(key, args);
        return raw[key](...args);
      } });
      return methods.get(key).call;
    },
    set(_target, key, value) { overlays[key] = value;
      if (key === 'captureDelivery' || key === 'captureArtifactTurn' || typeof value !== 'function') Reflect.set(raw, key, value); return true; },
  });
  subscribe(); return handle;
}
module.exports = { create, resumeOptions, busy, goalSwitchBlocked };
