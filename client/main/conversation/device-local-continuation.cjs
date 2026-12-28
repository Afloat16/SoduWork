'use strict';

// A desktop grant is process-local authority, never a renderer flag or a saved credential.
const access = require('./history-access');
const segments = require('./runtime-segments');
const grants = new WeakMap(), handles = new WeakMap();
const PRIVATE = '这条本机共享会话不能关联账号私有资料，请从当前账号的需求、记忆或项目入口操作';
function assertSelections(options = {}) {
  if (access.requestsAccountContext(options)) throw Error(PRIVATE);
}
// Once a different account has continued the transcript, the active native
// segment is independent of the creator's saved requirement and memory bindings.
function sharedContext(app, row, captured) {
  const local = access.classifyLocal(app, row.id, row);
  const result = access.assertDeviceReadable(app, row.id, captured, row, local);
  const record = segments.read(app, row.id, true);
  if (!result?.sharedOnDevice && !record?.deviceShared) return null;
  if (!access.isDeviceChat(row, local)) throw Error(PRIVATE);
  // A verified legacy transcript can predate account attribution. Keep a
  // stable non-account owner instead of assigning it to the first reader.
  const original = result?.originalOwner || record?.owner ||
    require('node:crypto').createHash('sha256').update('local-history:' + row.id).digest('hex').slice(0, 32);
  return { original, record };
}
function grant(app, row, identity, options = {}) {
  const captured = access.actor(app, identity);
  const shared = sharedContext(app, row, captured);
  if (!shared) return null;
  assertSelections(options);
  const { original, record } = shared;
  const token = Object.freeze({});
  const executionOwner = segments.scope(identity), executionHub = new URL(identity.hub).origin;
  grants.set(token, { app, row, captured, original, executionOwner, executionHub,
    fresh: !segments.matchesExecution(record, executionOwner, executionHub) });
  return token;
}
function assert(token, app, identity, id, observed) {
  const value = grants.get(token);
  if (!value || value.app !== app || value.row.id !== id || segments.scope(identity) !== value.executionOwner ||
      new URL(identity.hub).origin !== value.executionHub)
    throw Error('本机续聊授权已失效，请重新打开会话');
  access.assertCurrent(app, value.captured);
  const row = observed ? require('./history-evidence.cjs').mergeNativeEvidence(value.row, observed) : value.row;
  const shared = sharedContext(app, row, value.captured);
  if (!shared || shared.original !== value.original) throw Error('本机会话归属已变化，请重新打开会话');
  if (!value.fresh && !segments.matchesExecution(shared.record, value.executionOwner, value.executionHub))
    throw Error('执行账号已变化，请重新打开会话');
  return value;
}
function bind(handle, token) {
  const value = grants.get(token);
  if (value) { value.fresh = false; handles.set(handle, token); }
}
function tokenOf(handle) { return handle && handles.get(handle); }
function guard(handle, identity, options = {}) {
  const token = tokenOf(handle);
  if (!token) return false;
  const value = grants.get(token);
  assert(token, value.app, identity, handle.sessionId); assertSelections(options);
  return true;
}
async function nativePolicySource(app, row, actor, session, adapterId, cwd, display) {
  const record = segments.read(app, row.id);
  if (record?.deviceShared) return null;
  const rules = require('../access-control/policy');
  const workspaces = require('./workspace-binding.cjs');
  let recorded;
  const stored = workspaces.read(app, row.id, stat => { recorded = stat; });
  let binding = stored;
  if (stored && !workspaces.at(stored, cwd)) {
    if (!display) return null;
    binding = await workspaces.previewRemount(app, row, stored, recorded, { ...display, actor, session });
    if (!binding || !workspaces.at(binding, cwd)) return null;
  }
  const live = session.findBySessionId(row.id);
  if (live && !live.localReplica) {
    const owner = live.usageIdentity;
    if (live.adapterId !== adapterId || !owner || owner.accountScope !== actor.owner ||
        owner.clientId !== actor.identity?.clientId || owner.hub !== actor.identity?.hub) return null;
    const snap = live.snapshot();
    return { record, binding, live: true,
      policy: rules.normalize(workspaces.rebasePolicy(snap.nextAccessPolicy || snap.accessPolicy, binding), cwd) };
  }
  return { record, binding };
}
// A new fork has a local archive before its selected Runner's first dispatch.
async function forkPolicy(app, row, adapterId, cwd, binding) {
  const archive = require('../pi-session/session');
  const choice = await archive.archivedModelSelection(app, row.id, { preview: true });
  if (choice?.adapterId !== adapterId) return null;
  return archive.archivedAccessPolicy(app, row.id, cwd, binding);
}
function ownsDeviceChat(app, row, actor) {
  return access.usesDeviceChatContext(app, { chatId: row.id }, row) &&
    !access.assertDeviceReadable(app, row.id, actor, row)?.sharedOnDevice;
}
// Display only. A real continuation must resolve the workspace again and
// commit any verified remount before reading its execution policy.
async function ownerAccessLabel(app, row, actor, session, adapterId, display) {
  if (!actor.authenticated || !row.cwd) return {};
  if (display?.ordinary) {
    if (!ownsDeviceChat(app, row, actor)) return {};
  } else access.assertOwner(app, row.id, actor, row);
  const source = await nativePolicySource(app, row, actor, session, adapterId, row.cwd, display);
  if (!source) return {};
  if (display?.ordinary && !source.live && !source.record && (row.adapterId || 'pi') === 'pi' && adapterId !== 'pi') {
    const policy = await forkPolicy(app, row, adapterId, row.cwd, source.binding);
    return policy ? { accessMode: policy.mode } : {};
  }
  if ((source.record?.active.adapterId || row.adapterId || 'pi') !== adapterId) return {};
  if (source.live && !source.policy && adapterId === 'pi') return { legacyAccess: true };
  if (!source.live && adapterId === 'pi')
    return require('../pi-session/session').archivedAccessLabel(app, source.record?.active.sessionId || row.id, row.cwd, source.binding);
  const policy = source.live ? source.policy : await runnerPolicy(app, row, adapterId, row.cwd, source, true);
  return policy ? { accessMode: policy.mode } : {};
}
// A portable transcript carries content only. Restore permissions exclusively from
// this account's original native runtime, for the same adapter and workspace.
async function nativeAccessPolicy(app, row, actor, session, adapterId, cwd) {
  if (!cwd || !ownsDeviceChat(app, row, actor)) return null;
  const source = await nativePolicySource(app, row, actor, session, adapterId, cwd);
  if (!source || source.live) return source?.policy || null;
  const { record, binding } = source;
  if (!record && (row.adapterId || 'pi') === 'pi' && adapterId !== 'pi')
    return forkPolicy(app, row, adapterId, cwd, binding);
  if ((record?.active.adapterId || row.adapterId || 'pi') !== adapterId) return null;
  if (adapterId === 'pi') return require('../pi-session/session').archivedAccessPolicy(app, record?.active.sessionId || row.id, cwd, binding);
  return runnerPolicy(app, row, adapterId, cwd, source, false);
}
async function runnerPolicy(app, row, adapterId, cwd, { record, binding }, preview) {
  const rules = require('../access-control/policy');
  const workspaces = require('./workspace-binding.cjs');
  if (record?.accessPolicy) return rules.normalize(workspaces.rebasePolicy(record.accessPolicy, binding), cwd);
  // Older Runner chats have no switch manifest. Use their original local
  // archive for display. The Runner revalidates the policy before execution.
  const ref = record?.active.sessionId || row.id;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(ref)) return null;
  const path = require('node:path'), root = app.getPath('userData');
  let metadata;
  try { metadata = require('./metadata-snapshot.cjs').read(root, path.join(root, 'runner', 'data', 'local-runs', ref, 'meta.json')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const native = JSON.parse(metadata.bytes);
  if (metadata.stat.nlink !== 1n || native.ref !== ref || native.cli !== adapterId || native.eventDestination !== 'local' ||
      !native.taskId?.startsWith('chat-') || !path.isAbsolute(native.ws || '') || !workspaces.samePath(native.ws, cwd) ||
      !['done', 'failed', 'stopped', 'interrupted'].includes(native.state) || native.detached) return null;
  const restore = policy => policy?.schema ? workspaces.rebasePolicy(policy, binding) : null;
  const state = rules.restoreState(restore(native.accessPolicy), restore(native.nextAccessPolicy), cwd);
  const policy = state.nextAccessPolicy || state.accessPolicy;
  if (preview || !policy) return policy;
  const confirmed = await workspaces.runnerPolicy(app, { id: row.id, path: ref, adapterId, cwd }, binding || workspaces.capture(cwd));
  return confirmed?.mode === policy.mode && confirmed.revision === policy.revision ? confirmed : null;
}
function matchesLiveSelection(handle, options, identity, owner) {
  const actor = handle.usageIdentity;
  if (handle.localReplica || handle.adapterId !== options.adapterId || !actor || actor.accountScope !== owner ||
      actor.hub !== identity.hub || actor.clientId !== identity.clientId) return false;
  const snap = handle.snapshot();
  const selection = snap.modelSelection;
  const mode = options.mode === 'readonly' ? 'readonly' : options.accessMode || 'standard';
  const policy = snap.nextAccessPolicy || snap.accessPolicy || snap.accessControl;
  const thinking = snap.thinking?.level || '';
  const levels = [options.reasoningEffort, options.thinkingLevel].filter(Boolean);
  return Boolean(options.modelName && selection?.name === options.modelName && selection.activeName === options.modelName &&
    !selection.pending && !selection.model?.unavailable && !selection.activeModel?.unavailable &&
    !snap.runtimeUnavailable && !snap.execution?.modelRecovery && policy?.mode === mode &&
    (levels.length ? levels.every(level => level === thinking) : !thinking || thinking === 'off'));
}
async function prepare(token, history, identity, session) {
  const value = grants.get(token);
  if (!value) throw Error('本机续聊授权无效');
  assert(token, value.app, identity, value.row.id);
  if (!value.fresh) return null;
  let recovery, nativeArchiveMissing = false;
  if (typeof history.backfill === 'function') {
    const found = await require('./native-history-opening.cjs').resolve({ app: value.app, session, history, row: value.row });
    assert(token, value.app, identity, value.row.id);
    if (found.readOnly) throw found.error;
    recovery = found.recovery;
    nativeArchiveMissing = Boolean(recovery);
    if (!recovery) {
      // A complete cache can predate a crash. Read the latest native archive
      // before retiring its execution identity; only proven absence permits fallback.
      try { await history.backfill(value.row.id); }
      catch (error) { if (error.code !== 'NATIVE_HISTORY_MISSING') throw error; nativeArchiveMissing = true; }
    }
  }
  recovery ||= await history.prepareContinuation(value.row.id);
  assert(token, value.app, identity, value.row.id);
  return { ...recovery, historyRecovery: { ...recovery.historyRecovery,
    mode: 'device-account-continuation', nativeArchiveMissing } };
}
module.exports = { sharedContext, grant, assert, bind, tokenOf, guard, prepare, assertSelections, nativeAccessPolicy, ownerAccessLabel, matchesLiveSelection };
