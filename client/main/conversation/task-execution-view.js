'use strict';

// Resolve a formal requirement through its authoritative execution, not a
// same-title local creation/review conversation. This never dispatches work.
const PREFIX = 'task-execution:';
const text = value => String(value || '').trim();
function workflowRecovery(page, runId, ref) {
  const recovery = page?.workflowRecovery;
  if (!runId || !ref || recovery?.runId !== runId || recovery.ref !== ref ||
      !text(recovery.nodeKey) || recovery.canRetry !== true) return null;
  return { runId, ref, nodeKey: recovery.nodeKey, canRetry: true, reason: text(recovery.reason) };
}
function workflowAttempt(page) {
  const attempt = page?.workflowAttempt;
  if (!attempt || !Number.isSafeInteger(attempt.attempt) || attempt.attempt < 2) return null;
  return { attempt: attempt.attempt, state: text(attempt.state), latestRef: text(attempt.latestRef) };
}
function taskId(sessionId) {
  if (!String(sessionId || '').startsWith(PREFIX)) return '';
  const id = String(sessionId).slice(PREFIX.length);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('需求执行记录标识无效');
  return id;
}
async function resolve(sessionId, identity, request, directoryRef = '') {
  const id = taskId(sessionId);
  if (!id) return null;
  const route = '/tasks/' + encodeURIComponent(id);
  const task = await request(identity, route);
  const context = task?.workRouting?.executionContext || {};
  const issue = task?.workRouting?.issueDelivery;
  const runId = issue?.state === 'started' ? text(issue.runId) : '';
  const runnerId = text(context.runner?.runnerId);
  if (task?.id !== id || task.canViewExecution === false || (directoryRef && !runId) ||
      !['requirement', 'bug', 'ticket', 'improvement', 'other'].includes(task.kind) ||
      (runId ? task.archivedAt || task.status === 'cancel' || (context.location?.mode && context.location.mode !== 'remote')
        : context.location?.mode !== 'remote' || !runnerId)) {
    throw Error('这条需求的远程执行位置已变化或无权查看，请刷新需求后重试');
  }
  const ref = runId ? text(directoryRef) : '';
  const page = await request(identity, route + '/ai-session?since=0&limit=1' +
    (ref ? '&ref=' + encodeURIComponent(ref) : ''));
  const frozen = page?.executionContext || {};
  const actualRunner = text(page?.runnerId);
  if (!page || page.ok === false || page.taskId !== id || !text(page.ref) ||
      !actualRunner || (runnerId && actualRunner !== runnerId) || frozen.location?.mode !== 'remote' ||
      (runId && (page.workflowRunId !== runId || frozen.strategy !== 'workflow' ||
        text(frozen.runner?.runnerId) !== actualRunner || !identity.clientId ||
        text(page.runnerClientId) !== identity.clientId ||
        (frozen.runner?.clientId && frozen.runner.clientId !== identity.clientId) ||
        (ref && ref !== page.ref)))) {
    throw Error('远程执行记录尚未就绪或归属不一致，请稍后重试');
  }
  const workflow = Boolean(page.workflowRunId || task.workRouting?.selectedStrategy === 'workflow');
  return {
    sessionId, taskId: id, ref: page.ref, title: task.title,
    at: page.updatedAt || page.createdAt, adapterId: page.engine || frozen.agent?.cli || 'pi',
    model: page.model || '', remoteState: page.status,
    activeExecutionSelection: page.activeExecutionSelection,
    ...(runId ? { issueExecution: true, ownerClientId: identity.clientId, workflowRunId: runId,
      canStartFollowup: page.canStartFollowup === true,
      canOpenHistoryCopy: page.canOpenHistoryCopy === true,
      workflowRecovery: workflowRecovery(page, runId, page.ref), workflowAttempt: workflowAttempt(page) } : {}),
    workflow, canSend: page.canSend === true && !workflow,
    canContinue: page.canSend === true && !workflow,
    target: { runnerId: actualRunner, runnerName: page.host || frozen.runner?.host || context.runner?.host || actualRunner,
      // The session owner client may be the requesting mobile device. Only
      // the frozen runner binding identifies a personal work computer.
      runnerKind: text(frozen.runner?.clientId) ? 'work-computer' : 'cloud', agentId: page.engine || frozen.agent?.cli || 'pi',
      model: page.model || '' },
  };
}
// Recover an empty local copy from the same authorized task projection used
// by the live view. Pin one settled execution across every transcript page.
async function replay(sessionId, identity, request, verify) {
  const source = await resolve(sessionId, identity, request);
  verify();
  const snapshot = await replaySource(source, identity, request, verify);
  if (!source?.issueExecution || !snapshot || snapshot.messages.length || source.remoteState !== 'failed') return snapshot;
  // A failed preflight can create a new execution with no conversation at
  // all. The task copy represents the workflow; recover its prior delivered
  // turn only when the Hub identifies one unambiguous source for this run.
  const trace = await request(identity, '/tasks/' + encodeURIComponent(source.taskId) + '/trace');
  verify();
  if (trace?.task?.id !== source.taskId || trace.execution?.truncated || !Array.isArray(trace.execution?.sessions)) return null;
  const delivered = trace.execution.sessions.filter(row => row.taskId === source.taskId && row.workflowRunId === source.workflowRunId &&
    row.runnerId === source.target.runnerId && row.runnerClientId === identity.clientId && row.engine === source.adapterId &&
    ['done', 'completed'].includes(row.status) && row.persistedThrough > 0 && row.ref && row.ref !== source.ref);
  if (delivered.length !== 1) return null;
  const original = await resolve(sessionId, identity, request, delivered[0].ref);
  verify();
  if (original.workflowRunId !== source.workflowRunId) return null;
  return replaySource(original, identity, request, verify);
}
async function replaySource(source, identity, request, verify) {
  if (!source || !['done', 'completed', 'failed', 'stopped', 'interrupted', 'cancelled', 'canceled', 'error'].includes(source.remoteState)) return null;
  const { taskId, ref } = source;
  const handle = await require('./cloud-conversation-view').create({ ref, record: source,
    replayOnly: true, saved: { adapterId: source.adapterId, snapshot: {} } });
  try {
    const output = require('./task-live-output').create(handle, taskId, { includeUser: true, coalesceText: true,
      sourceAgent: { agentId: source.adapterId, runId: ref } });
    const { MAX_REPLAY_BYTES } = require('./history-message.cjs');
    let cursor = 0, totalBytes = 0, totalEvents = 0;
    for (;;) {
      verify();
      const page = await request(identity, '/tasks/' + encodeURIComponent(taskId) + '/ai-session?ref=' +
        encodeURIComponent(ref) + '&since=' + cursor + '&limit=400');
      verify();
      if (page.taskId !== taskId || page.ref !== ref || page.runnerId !== source.target.runnerId ||
          page.engine && page.engine !== source.adapterId || page.status !== source.remoteState || page.historyGap ||
          source.workflowRunId && page.workflowRunId !== source.workflowRunId || !Array.isArray(page.items) ||
          !Number.isSafeInteger(page.last) || page.last < cursor ||
          page.persistedThrough !== undefined && page.last > page.persistedThrough ||
          page.items.some(event => !Number.isSafeInteger(event?.seq) || event.seq <= cursor || event.seq > page.last)) return null;
      totalEvents += page.items.length;
      totalBytes += Buffer.byteLength(JSON.stringify(page.items));
      if (page.items.length > 400 || totalEvents > 100000 || totalBytes > MAX_REPLAY_BYTES) return null;
      await output.consume(ref, page.items);
      if (require('./cloud-execution-projection').outputDrained(page, page.last)) {
        await output.finish(ref);
        return handle.snapshot();
      }
      if (!page.hasMore || page.last <= cursor) return null;
      cursor = page.last;
    }
  } finally { handle.close(); }
}
module.exports = { taskId, resolve, replay, workflowRecovery, workflowAttempt };
