'use strict';
const { randomUUID, createHash } = require('node:crypto');
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}
function digest(value) { return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
function grantOperation(operation) {
  const result = structuredClone(operation);
  // A session approval is for the operation's stable target. File contents,
  // byte ranges and other request payloads naturally change on the next turn;
  // including them in the grant key caused session-scoped approval to repeat for every
  // edit of the same file. Keep command and extension-tool arguments strict,
  // because they can change the side effect even when the label is unchanged.
  if (result.action === 'file.read' || result.action === 'file.write') {
    delete result.arguments;
    // read/list/grep and write/edit are equivalent permission classes for a
    // canonical target. A model switching built-in tools should not turn one
    // approved file operation into a new prompt.
    delete result.tool;
  }
  // Only the built-in shell's display/timeout metadata may vary. Never strip
  // fields from arbitrary MCP tools, where these names can be actual inputs.
  if (result.action === 'command.execute' && result.tool === 'bash' &&
      result.arguments && typeof result.arguments.command === 'string') {
    delete result.arguments.description;
    delete result.arguments.timeout;
  }
  return result;
}
function create({ policy, onChange = () => {}, timeoutMs = 10 * 60 * 1000, grantStore } = {}) {
  const pending = new Map(), grants = new Map(), denials = new Set();
  // Read the host-owned grant index once per executing segment. Every key
  // includes the complete effective policy and normalized operation; revisions
  // retired by an explicit policy change can never match a later request.
  const grantView = require('./grant-view.cjs');
  try {
    const rows = grantStore?.list ? grantStore.list() : (grantStore?.load() || []).map(key => grantView.descriptor(key));
    for (const row of rows) grants.set(row.key, row);
  }
  catch { /* An unreadable grant store confers no authority. */ }
  let closed = false;
  function changed() { onChange(); }
  function finish(id, decision, remember = true) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id); clearTimeout(item.timer);
    if (item.signal) item.signal.removeEventListener('abort', item.abort);
    if (remember && decision === 'session') grants.set(item.grantKey, item.descriptor);
    if (remember && decision === 'deny') denials.add(item.denyKey);
    item.resolve(decision !== 'deny'); changed();
  }
  return {
    manageGrants(revision, key) {
      if (closed || policy.revision !== revision) throw Error('授权范围已变化');
      if (grantStore?.current && !grantStore.current()) throw Error('工作目录或账号已变化');
      if (key !== undefined) {
        if (!grantView.valid(key) || !grants.has(key)) throw Error('授权已变化，请重新打开权限列表');
        grantStore?.remove(key);
        grants.delete(key); changed();
      }
      return { ok: true, grants: [...grants.values()].filter(row => !row.revision || row.revision === revision) };
    },
    pending: () => [...pending.values()].map(item => structuredClone(item.view)),
    upgradeToFull(next) {
      if (closed || policy.mode !== 'standard' || next?.mode !== 'full' ||
          next.workspaceRoot !== policy.workspaceRoot || next.revision !== policy.revision + 1) {
        throw Error('Invalid live access upgrade');
      }
      policy = next;
      grants.clear(); denials.clear();
      // Consent to full access supersedes these waits. Keep the original call,
      // AbortSignal and post-approval target checks; never replay its effects.
      for (const [id, item] of pending) finish(id, item.signal?.aborted ? 'deny' : 'once', false);
    },
    // Only a real user turn may reopen an operation refused in the previous turn.
    beginTurn() { if (!pending.size) denials.clear(); },
    async authorize(operation, signal) {
      if (closed || signal?.aborted || grantStore?.ownerCurrent?.() === false || operation.verdict === 'deny') return false;
      if (operation.verdict === 'allow') return true;
      const grantKey = digest({ policy, operation: grantOperation(operation) });
      const denyKey = digest({ policy, operation });
      if (denials.has(denyKey)) return false;
      const allowSession = operation.allowSession !== false && grantStore !== null;
      if (allowSession && grants.has(grantKey) && (!grantStore?.current || grantStore.current())) return true;
      if (pending.size >= 32) return false;
      const requestId = randomUUID();
      return new Promise(resolve => {
        const view = { method: 'permission', agent: 'pi', requestId, grantDigest: grantKey, policyRevision: policy.revision,
          action: operation.action, tool: operation.tool, target: operation.target,
          arguments: structuredClone(operation.arguments), createdAt: Date.now(),
          expiresAt: Date.now() + timeoutMs, allowSession,
          choices: allowSession ? ['once', 'session', 'deny'] : ['once', 'deny'] };
        const item = { grantKey, denyKey, view, descriptor: grantView.describe(grantKey, operation, policy.revision), resolve, signal, abort: () => finish(requestId, 'deny') };
        pending.set(requestId, item);
        item.timer = setTimeout(item.abort, timeoutMs);
        item.timer.unref?.();
        signal?.addEventListener('abort', item.abort, { once: true });
        if (signal?.aborted) item.abort(); else changed();
      });
    },
    answer(value = {}) {
      const item = pending.get(value.requestId);
      if (!item || value.policyRevision !== policy.revision || !['once', 'session', 'deny'].includes(value.decision)) {
        return { ok: false, reason: '这条权限请求已失效，请使用当前请求' };
      }
      if (closed || item.signal?.aborted || Date.now() >= item.view.expiresAt) {
        finish(value.requestId, 'deny');
        return { ok: false, reason: '这条权限请求已失效，请使用当前请求' };
      }
      if (value.decision === 'session' && !item.view.allowSession) {
        return { ok: false, reason: '此操作需要单次授权' };
      }
      if (value.decision !== 'deny' && grantStore) {
        try {
          if (value.decision === 'session') grantStore.remember(item.grantKey, item.descriptor);
          else grantStore.assertCurrent?.();
        }
        catch (error) {
          if (['GRANT_OWNER_CHANGED', 'GRANT_WORKSPACE_CHANGED'].includes(error?.code)) {
            finish(value.requestId, 'deny', false);
            return { ok: false, code: error.code, reason: error.message };
          }
          const sqlite = Number(error?.errcode) & 255;
          if (sqlite === 5 || sqlite === 6)
            return { ok: false, code: 'GRANT_STORE_BUSY', reason: '本地授权库正忙，请重试' };
          if (sqlite === 13 || error?.code === 'ENOSPC')
            return { ok: false, code: 'GRANT_STORE_FULL', reason: '磁盘空间不足，会话授权未保存' };
          return { ok: false, code: 'GRANT_STORE_UNAVAILABLE', reason: '会话授权未保存，请检查本地存储后重试或仅允许本次' };
        }
      }
      finish(value.requestId, value.decision);
      // A session choice also covers identical work already queued in parallel.
      // Allow once still resolves exactly one request.
      if (value.decision === 'session') {
        for (const [id, queued] of pending) {
          if (queued.grantKey !== item.grantKey) continue;
          if (queued.signal?.aborted || Date.now() >= queued.view.expiresAt) finish(id, 'deny', false);
          else if (queued.view.allowSession) finish(id, value.decision);
        }
      }
      return { ok: true };
    },
    cancel() { for (const id of [...pending.keys()]) finish(id, 'deny'); },
    close() { closed = true; this.cancel(); grants.clear(); denials.clear(); },
  };
}
module.exports = { create, digest };
