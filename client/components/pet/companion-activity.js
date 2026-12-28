/* Overlay only. Combine live execution signals without changing the task store,
   fetching conversation history or making the active workspace tab special. */
(function (host) {
  'use strict';
  const api = host.soduWorkAPI;
  const live = new Map();
  const settledTasks = new Set();
  const runnerVersions = new Map();
  let taskStates = new Map();
  let snapshot = [];
  let openTasks = false;
  let offline = false, signedOut = false, disposed = false;
  let pendingRead = null;
  let pose = 'resting', fallback = 'resting', endTimer;

  function phase(state) {
    switch (state) {
      case 'running': case 'working': case 'streaming': case 'compacting':
      case 'queued': case 'starting': case 'dispatching': return 'working';
      case 'waiting': case 'waiting-user': case 'waiting-permission':
      case 'waiting_human': case 'waiting_external': return 'waiting';
      case 'done': case 'completed': case 'complete': case 'success': case 'succeeded': return 'complete';
      case 'error': case 'errored': case 'failure': case 'failed': case 'interrupted': return 'failed';
      case 'cancel': case 'cancelled': case 'canceled': case 'aborted': case 'stopped': return 'stopped';
      default: return '';
    }
  }

  function isReview(task) {
    return task.canReview === true || task.requirementStage === 'reviewing' || task.status === 'reviewing';
  }

  function taskPhase(task) {
    if (task.archivedAt || task.requirementStage === 'closed' || phase(task.status) === 'stopped') return 'stopped';
    if (task.issueDeliveryCompleted || (task.status === 'done' && task.reviewedAt)) return 'complete';
    // Hub reports delivered before the creator accepts a direct review.
    if (task.requirementStage === 'delivered') {
      return task.status === 'done' && task.canReview === true ? 'waiting' : 'complete';
    }
    if (isReview(task)) return task.canReview === false ? 'ready' : 'waiting';
    if (task.status === 'done') return 'complete';
    if (task.status === 'paused') return 'ready';
    // A completed turn may leave a requirement open. Its receipt takes
    // precedence over the generic "doing" flag until a new run starts.
    const execution = phase(task.workRouting?.conversationTurn?.state) ||
      phase(task.ai?.executionState || task.ai?.state);
    if (execution) return execution;
    return task.status === 'doing' ? 'working' : phase(task.status) || 'ready';
  }

  // A second run can keep the animation working while a decision is pending.
  // Match notices to current, actionable records only. Neither unread status
  // nor an old completion message is evidence of permission to review.
  function action(eventId) {
    if (disposed || signedOut) return null;
    const reviewNotice = eventId?.startsWith('review:');
    const pending = new Map(), waiting = new Set(), running = new Set();
    let chat = null, latest = null, latestAt = -Infinity;
    for (const [key, run] of live) {
      if (offline && !key.startsWith('local:')) continue;
      if (run.taskId) (run.state === 'waiting' ? waiting : running).add(String(run.taskId));
      if (run.state === 'waiting' && run.chatId) chat = { kind: 'chat', id: run.chatId };
    }
    for (const task of snapshot) {
      const id = String(task.id || '');
      if (!id || (taskStates.get(id) !== 'waiting' && !waiting.has(id))) continue;
      if (host.Requirements && !host.Requirements.isRequirement(task)) continue;
      // Recheck the record on click in case it changed before the next render.
      const state = taskPhase(task);
      if (state === 'stopped' || state === 'complete' || state === 'failed') continue;
      const review = isReview(task);
      const target = { kind: review ? 'review' : 'task', id };
      if (review) {
        if (task.canReview === false || task.reviewedAt) continue;
        if (task.canReview !== true && !host.Requirements?.canReview?.(task) &&
            !(task.status === 'done' && task.createdBy && task.createdBy === host.__teamCap?.meId)) continue;
        for (const key of ['reviewRequestId', 'reviewArtifactId']) {
          if (typeof task[key] === 'string' && task[key]) target[key] = task[key];
        }
        // Use the drawer's synthetic ID so a direct review cannot turn into a formal one in transit.
        if (!target.reviewRequestId && task.requirementStage === 'delivered') target.reviewRequestId = 'direct:' + id;
      } else if (reviewNotice || task.canViewExecution === false ||
          (!waiting.has(id) && (state !== 'waiting' || running.has(id)))) continue;
      // A review invitation may precede its task snapshot or refer to a previous version.
      if (reviewNotice && target.reviewRequestId) {
        if ('review:' + target.reviewRequestId === eventId) return target;
        continue;
      }
      pending.set(id, target);
      const time = new Date(task.updatedAt || task.createdAt || task.created || 0).getTime() || 0;
      if (time > latestAt) { latestAt = time; latest = target; }
    }
    if (pending.size > 1 || (reviewNotice && pending.size)) {
      const rows = host.MateNoticeSync?.rows?.('received') || (typeof notices !== 'undefined' ? notices : []);
      let recent;
      for (const row of rows) {
        const target = row.folder !== 'sent' && pending.get(String(row.taskId || ''));
        if (!target) continue;
        if (eventId && (row.id === eventId || 'mate_notice_' + row.serverMessageId === eventId)) return target;
        if (!recent) recent = target;
      }
      if (!reviewNotice && recent) return recent;
    }
    return reviewNotice ? null : latest || chat;
  }

  // Hub also lists tasks executed on other devices. Even an assignee can
  // receive a read-only snapshot with the last turn still marked running.
  // Only use ownership to infer work from snapshots, never to veto live events.
  function canReportTaskWork(task) {
    return task.readOnly !== true && task.canViewExecution !== false;
  }

  function current() {
    const bound = new Set(settledTasks);
    let waiting = false;
    for (const run of live.values()) {
      if (run.state === 'working') return 'working';
      if (run.taskId) bound.add(run.taskId);
      waiting = true;
    }
    for (const task of snapshot) {
      const id = String(task.id);
      const state = taskStates.get(id);
      if (state === 'working' && !bound.has(id) && canReportTaskWork(task)) return 'working';
      if (state === 'waiting') waiting = true;
    }
    return waiting ? 'waiting' : openTasks ? 'ready' : 'resting';
  }

  function update(outcome, refresh = false) {
    host.syncPetAction?.();
    const next = current();
    const active = next === 'working' || next === 'waiting';
    const changed = next !== fallback;
    const actor = host.CompanionHost?.activeId;
    fallback = next;
    if (active || outcome === 'stopped' || actor === null) {
      clearTimeout(endTimer);
      endTimer = null;
    } else if (outcome === 'complete' || outcome === 'failed') {
      // A queue hand-off or a tool transition may publish a brief idle gap.
      // Keep the previous pose until the next run has had a chance to start.
      clearTimeout(endTimer);
      endTimer = setTimeout(() => {
        endTimer = null;
        pose = actor === host.CompanionHost?.activeId ? outcome : fallback;
        host.CompanionHost?.sync(pose, fallback);
      }, 300);
    }
    if (!endTimer && (active || changed || outcome === 'stopped' || actor === null)) pose = next;
    if (refresh || changed || outcome === 'stopped') host.CompanionHost?.sync(pose, fallback);
  }

  function sync(tasks) {
    if (disposed) return;
    const next = new Map();
    let outcome;
    openTasks = false;
    snapshot = signedOut || offline ? [] : tasks;
    for (const task of snapshot) {
      const id = String(task.id);
      const state = taskPhase(task);
      if (!task.archivedAt && task.requirementStage !== 'closed' &&
          ['todo', 'doing', 'paused'].includes(task.status)) openTasks = true;
      const previous = taskStates.get(id);
      if (!settledTasks.has(id) && ['working', 'waiting', 'ready'].includes(previous) &&
          ['complete', 'failed', 'stopped'].includes(state) && (!outcome || state === 'failed')) outcome = state;
      if (previous !== state) settledTasks.delete(id);
      next.set(id, state);
    }
    for (const id of settledTasks) if (!next.has(id)) settledTasks.delete(id);
    // A snapshot can settle a Runner even when its last WS frame was lost.
    for (const [key, run] of live) {
      if (!key.startsWith('runner:')) continue;
      const state = next.get(run.taskId);
      const previous = taskStates.get(run.taskId);
      if (state === previous || state === 'working') continue;
      // The first execution event may precede even the first task snapshot.
      // An absent task alone tells us nothing about a scheduled automation.
      const terminal = ['complete', 'failed', 'stopped'].includes(state);
      if (terminal || previous || state === 'waiting') live.delete(key);
      if (terminal && (!outcome || state === 'failed')) outcome = state;
    }
    taskStates = next;
    update(outcome, true);
  }

  function receive({ key, state, taskId, chatId } = {}) {
    if (disposed || signedOut || !key) return;
    pendingRead?.add(key);
    const previous = live.get(key);
    if (state === 'working' || state === 'waiting') {
      if (state === previous?.state && taskId === previous.taskId && chatId === previous.chatId) return;
      live.set(key, { state, taskId, chatId });
      update();
    } else if (previous && ['complete', 'failed', 'stopped'].includes(state)) {
      live.delete(key);
      const id = previous.taskId || taskId;
      if (id && taskStates.get(id) === 'working') settledTasks.add(id);
      update(state);
    }
  }

  function execution({ detail }) {
    const row = detail?.session;
    const taskId = String(row?.taskId || detail?.taskId || '');
    const ref = row?.ref || row?.id;
    const state = phase(row?.status);
    if (offline || signedOut || !taskId || !ref || !state) return;
    const key = 'runner:' + JSON.stringify([taskId, ref]);
    const round = Number(row.round) || 0, seq = Number(row.seq) || 0;
    const previous = runnerVersions.get(key);
    // A continued Runner can reuse both its ref and its last event number.
    // Older servers without rounds only provide the increasing sequence.
    if (previous?.round > round) return;
    if (previous?.round === round) {
      if (previous.seq > seq || (previous.terminal && (round > 0 || previous.seq === seq))) return;
    }
    runnerVersions.set(key, { round, seq, terminal: state !== 'working' && state !== 'waiting' });
    if (runnerVersions.size > 256) runnerVersions.delete(runnerVersions.keys().next().value);
    receive({ key, state, taskId });
  }

  async function restore() {
    if (!api?.getCompanionActivity || signedOut || disposed) return;
    // Subscribe first. A terminal event during the read must beat an older
    // snapshot, even when that run was never seen by this renderer.
    const touched = pendingRead = new Set();
    try {
      const rows = await api.getCompanionActivity();
      if (pendingRead !== touched || !Array.isArray(rows)) return;
      for (const key of live.keys()) {
        if (key.startsWith('local:') && !touched.has(key)) live.delete(key);
      }
      for (const row of rows) {
        if (!row?.key || touched.has(row.key) || !['working', 'waiting'].includes(row.state)) continue;
        live.set(row.key, { state: row.state, taskId: row.taskId, chatId: row.chatId });
      }
      update();
    } catch (_) { /* Live events still work if the overlay is being recreated. */ }
    finally { if (pendingRead === touched) pendingRead = null; }
  }

  function reset() {
    pendingRead = null;
    live.clear();
    runnerVersions.clear();
    settledTasks.clear();
    taskStates.clear();
    snapshot = [];
    openTasks = false;
    update('stopped');
  }

  function source({ detail }) {
    if (detail?.environmentChanged) {
      offline = true;
      reset();
      return;
    }
    if (detail?.online) {
      const reconnect = offline;
      offline = false;
      if (reconnect) {
        if (typeof tasks !== 'undefined') sync(tasks);
        void restore();
      }
    } else if (detail?.state === 'offline' || detail?.state === 'stale') {
      offline = true;
      for (const key of live.keys()) if (!key.startsWith('local:')) live.delete(key);
      runnerVersions.clear();
      sync([]);
    }
  }

  function signOut() {
    signedOut = true;
    reset();
  }

  function auth({ detail }) {
    if (detail?.state === 'pending') return signOut();
    if (signedOut || offline) {
      signedOut = false;
      void restore();
    }
  }

  host.CompanionActivity = Object.freeze({ sync, action, canReportTaskWork });
  const unsubscribe = api?.onCompanionActivity?.(receive);
  const events = {
    'soduwork-work-execution': execution,
    'soduwork-task-source': source,
    'soduwork-client-auth-required': signOut,
    'soduwork-device-auth': auth,
  };
  for (const [name, fn] of Object.entries(events)) host.addEventListener(name, fn);
  host.addEventListener('pagehide', () => {
    disposed = true;
    pendingRead = null;
    clearTimeout(endTimer);
    unsubscribe?.();
    for (const [name, fn] of Object.entries(events)) host.removeEventListener(name, fn);
  }, { once: true });
  void restore();
})(globalThis);
