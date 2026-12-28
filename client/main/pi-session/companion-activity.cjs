'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const overlayURL = pathToFileURL(path.resolve(__dirname, '../../index.html')).href;

// Pi supplies a normalized state alongside status. Runner supplies its native
// status in state, without a live flag. Cloud synchronization has no local ref.
function phase(row, snapshot) {
  const execution = snapshot?.execution;
  if (row.runtimeUnavailable || snapshot?.runtimeUnavailable) return 'failed';
  if (snapshot?.pendingUi || snapshot?.pendingPermissions?.length || execution?.waitingPermission ||
      snapshot?.status === 'waiting-user' || row.status === 'waiting-user') return 'waiting';
  if (execution?.stopKind === 'agent-stall' && !execution.queued) return 'failed';
  const queue = execution?.turnQueue;
  // A failed preflight can leave other submissions in a paused Pi queue.
  // Its history row still says running because the queue is not empty.
  if (queue?.paused && !queue.activeQueueId && !execution.running) {
    if (queue.failure || ['failed', 'unreachable', 'incomplete', 'no-output'].includes(snapshot.status)) return 'failed';
    return snapshot.status === 'aborted' ? 'stopped' : 'waiting';
  }
  if (row.state === 'waiting' && (row.status === 'queued' || snapshot?.status === 'queued')) return 'working';
  if (queue?.activeQueueId && (queue.tasks?.some(item => item.queueId === queue.activeQueueId && item.status === 'completed') ||
      (execution.timingTurn === queue.activeQueueId && execution.controlled?.status === 'completed'))) return 'complete';
  switch (row.state || row.status || snapshot?.status) {
    case 'streaming': case 'working': case 'running': case 'compacting':
    case 'queued': case 'starting': case 'dispatching': return 'working';
    case 'waiting-user': case 'waiting': case 'waiting-permission': case 'paused': return 'waiting';
    case 'failed': case 'error': case 'unreachable': case 'incomplete': case 'no-output': return 'failed';
    case 'interrupted': case 'aborted': case 'cancelled': case 'canceled': case 'stopped': return 'stopped';
    case 'idle': case 'done': case 'completed': return 'complete';
  }
}

function activity(key, state, taskId, sessionId) {
  const item = { key, state };
  if (taskId) item.taskId = String(taskId);
  // Only a waiting conversation needs a navigation target. Use the public
  // workspace identity, never a runtime ref, turn ID or permission payload.
  if (state === 'waiting' && typeof sessionId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) {
    item.chatId = sessionId;
  }
  return item;
}
function local(handle, row, snapshot) {
  if (handle.ref && (row?.archived || row?.deleted)) return activity('local:' + handle.ref, 'stopped');
  if (!handle.ref || handle.historyPreview || handle.ephemeral || !row || row.workOnly ||
      row.accountConversation || row.accountProjection ||
      row.cloud || row.remoteProjection || snapshot?.execution?.accountConversation) return null;
  const state = snapshot?.cloudHandoff?.phase === 'committed' ? 'stopped' : phase(row, snapshot);
  const taskId = handle.activeTaskId || handle.taskRef;
  return state && activity('local:' + handle.ref, state, taskId, taskId ? undefined : handle.sessionId);
}
function active(item) { return item?.state === 'working' || item?.state === 'waiting'; }

function install({ ipcMain, session, getOverlayWindow }) {
  const current = new Map();
  function trusted(win, sender, frame) {
    return win && !win.isDestroyed() && sender === win.webContents && !sender.isDestroyed() &&
      frame && frame === sender.mainFrame && !frame.detached && frame.url === overlayURL && sender.getURL() === overlayURL;
  }

  function send(win, item) {
    if (!item || !win) return;
    const previous = current.get(item.key);
    // Idle history and repeated final receipts never trigger a celebration.
    if (!previous && !active(item)) return;
    if (previous?.state === item.state && previous.taskId === item.taskId && previous.chatId === item.chatId) return;
    const sender = win.webContents;
    if (!trusted(win, sender, sender.mainFrame)) return;
    sender.send('overlay-companion-activity', item);
    if (active(item)) current.set(item.key, item);
    else current.delete(item.key);
  }

  ipcMain.handle('window-get-companion-activity', event => {
    if (!trusted(getOverlayWindow(), event.sender, event.senderFrame)) return [];
    // Rebuild after a renderer reload or account change. No history, network
    // requests or transcript fields are needed for this local snapshot.
    // A fresh local read must not swallow a later cloud terminal receipt.
    // Retain only the key until the next authenticated cloud update. Never
    // replay a previous account's cloud state or task binding to a new window.
    for (const key of current.keys()) {
      if (key.startsWith('cloud:')) current.set(key, { key });
      else current.delete(key);
    }
    const rows = [];
    for (const handle of session.list()) {
      if (handle.historyPreview || handle.ephemeral || !handle.ref) continue;
      try {
        const presence = handle.historyRow?.();
        if (!active(local(handle, presence))) continue;
        const item = local(handle, presence, handle.snapshot?.());
        if (active(item)) {
          current.set(item.key, item);
          rows.push(item);
        }
      } catch { /* A closing session cannot block the rest. */ }
    }
    return rows;
  });

  return {
    observe(win, handle, row, snapshot) {
      try {
        if (win === getOverlayWindow()) send(win, local(handle, row, snapshot));
      } catch { /* The companion cannot interrupt ordinary session delivery. */ }
    },
    cloud(row) {
      if (!row?.id || row.accountConversation) return;
      try {
        const state = row.deleted || row.archived ? 'stopped' : phase(row);
        // Cloud conversations have a backing task but collect approvals in the chat.
        // Incomplete artifact sync and history gaps alone do not ask for a decision.
        const prompt = row.cloudApprovals?.length || (!row.taskId && !row.outputPending && !row.historyGap);
        if (state) send(getOverlayWindow(), activity('cloud:' + row.id, state, row.taskId, prompt ? row.id : undefined));
      } catch { /* Cloud settlement must not depend on the companion. */ }
    },
    close(handle) {
      try {
        const item = current.get('local:' + handle.ref);
        if (item) send(getOverlayWindow(), activity(item.key, 'stopped', item.taskId));
      } catch { /* A closing window must not block session disposal. */ }
    },
    dispose() {
      current.clear();
      ipcMain.removeHandler('window-get-companion-activity');
    },
  };
}
module.exports = { install };
