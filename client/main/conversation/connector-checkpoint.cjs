'use strict';

// The queued turn remains the sole owner of the original input and attachments.
// Persist only a non-authorizing receipt. A restarted process never consumes a
// callback from an earlier window or replays a tool invocation.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { assertNoLinks } = require('../plugin-resources');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const active = new WeakMap();
const TTL = 15 * 60 * 1000;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function location(app, owner, sessionId, submissionId) {
  const base = app.getPath('userData');
  const root = path.join(base, 'connector-waits');
  const file = path.join(root, digest([owner, sessionId, submissionId]) + '.json');
  assertNoLinks(base, file);
  return file;
}
function write(file, record) {
  const temp = file + '.' + crypto.randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
function interrupted(app, owner, row) {
  if (!row.sessionId) return false;
  try {
    const file = location(app, owner, row.sessionId, row.nativeSubmissionId || row.attemptId || row.intentId);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record.state === 'waiting' && record.process !== processId;
  } catch { return false; }
}
const processId = crypto.randomUUID();

function project(handle, snapshot) {
  const entry = active.get(handle);
  if (snapshot.pendingUi?.method === 'connector') snapshot = { ...snapshot, pendingUi: null };
  if (!entry || snapshot.pendingUi || snapshot.pendingPermissions?.length) return snapshot;
  return { ...snapshot, pendingUi: entry.view, status: 'waiting-user', statusText: entry.view.title,
    execution: { ...snapshot.execution, waitingForStart: false } };
}
function answer(handle, value) {
  const entry = active.get(handle);
  if (!entry || !entry.reply(value)) return { ok: false, reason: '连接请求已失效，请在当前会话重试' };
  return { ok: true };
}
function create({ app, openingConnection, identityOf, getHandle, publish, timeout = TTL }) {
  return async function ask(question, turn, signal) {
    const handle = getHandle();
    const sessionId = handle?.sessionId;
    if (!openingConnection || !sessionId || !turn.submissionId || signal.aborted) throw Error('无法在当前会话确认连接');
    // The opening token may have expired. Verify the live session against its original owner.
    const current = await identityOf(app);
    if (connectionScope(current) !== openingConnection || getHandle() !== handle ||
        handle.sessionId !== sessionId || active.has(handle) || signal.aborted ||
        handle.taskRef || handle.taskIds?.length || handle.appPluginId) throw Error('无法在当前会话确认连接');
    // An in-flight read must finish inside its existing bridge timeout.
    const ttl = question.renewing ? Math.min(timeout, 240000) : timeout;
    const requestId = crypto.randomUUID(), expiresAt = Date.now() + ttl;
    const file = location(app, openingConnection, sessionId, turn.submissionId);
    const record = { state: question.kind === 'confirm' || question.renewing ? 'confirming' : 'waiting', process: processId, requestId, expiresAt,
      action: digest([turn.text, question.provider, question.kind]) };
    write(file, record);
    return new Promise((resolve, reject) => {
      let done = false;
      const view = { ...question, method: 'connector', requestId, expiresAt };
      const stop = () => finish(null);
      const timer = setTimeout(stop, ttl);
      timer.unref?.();
      function finish(value) {
        if (done) return;
        done = true;
        active.delete(handle);
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        try {
          // Consume before unblocking the queue, even if the window disappears.
          fs.rmSync(file);
          if (getHandle() === handle) publish(handle);
          resolve(value);
        } catch (error) { reject(error); }
      }
      function reply(value) {
        if (done || value?.requestId !== view.requestId || getHandle() !== handle ||
            Date.now() >= expiresAt || signal.aborted) return false;
        if (value.action === 'pause' && !view.paused && view.kind !== 'confirm' && !view.renewing) {
          view.paused = true;
          view.requestId = crypto.randomUUID();
          view.title = '已暂停连接';
          publish(handle);
          return true;
        }
        if (view.paused) {
          if (!['resume', 'cancel'].includes(value.action) || value.requestId !== view.requestId) return false;
        } else if (value.action === 'approve') {
          if (question.kind !== 'confirm') return false;
        } else if (value.action === 'select') {
          if (!question.options?.some(row => row.key === value.key)) return false;
        } else if (value.action === 'connected') {
          if (!question.setup || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,36}$/.test(value.id)) return false;
        } else if (value.action !== 'cancel' && (value.action !== 'retry' || !question.retry)) return false;
        finish({ action: value.action, key: value.key, id: value.id });
        return true;
      }
      active.set(handle, { view, reply });
      signal.addEventListener('abort', stop, { once: true });
      try { publish(handle); } catch { stop(); }
    });
  };
}
module.exports = { create, answer, project, interrupted };
