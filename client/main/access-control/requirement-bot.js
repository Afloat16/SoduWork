'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const { accountId } = require('../device-auth-request');
const { assertNoLinks } = require('../plugin-resources');
const { isTrusted } = require('./preferences');
const pending = new Map();
const reworkSessions = new WeakMap();
const invalid = '机器人执行范围已变化，请重新确认需求';
const validId = value => typeof value === 'string' && !!value && value === value.trim() && value.length <= 120;

// Only the Hub adds botFileIds to a rejected automatic delivery. Keep that
// fixed version and its files on the new native handle, never in renderer input.
function reworkScope(task, identity, options) {
  const { requirementBotReworkId: requestId, requirementBotVersion: version, taskRef, projectId, adapterId } = options;
  const routing = task.workRouting || {}, turn = routing.conversationTurn || {};
  const prior = turn.requirementBot, review = routing.reworkPending;
  const files = review?.botFileIds;
  if (!validId(requestId) || !projectId || task.id !== taskRef || task.projectId !== projectId ||
      task.ownerClientId !== identity.clientId || !task.assigneeUserId || task.assigneeUserId !== accountId(identity) ||
      task.requirementVersion !== version || task.status !== 'doing' || task.requirementStage !== 'delivering' ||
      task.archivedAt || task.reviewedAt || task.maintenanceBlocked || task.canClaim || task.readOnly !== false ||
      task.canViewExecution !== true || task.canContinueExecution !== true ||
      !task.myRoles?.includes('executor') || !task.myRoles.includes('assignee') ||
      task.repoId || task.repo?.id || task.repo?.path || task.repositoryIssue ||
      task.extRepo || task.workflow || task.workflowBindingId || task.automationScheduleId || routing.issueDelivery ||
      routing.workflowBindingId || routing.selectedWorkflowBindingId || routing.selectedStrategy !== 'direct' ||
      ['repository-change', 'production-release'].includes(routing.outputContract?.kind) ||
      turn.executor !== 'native' || turn.state !== 'completed' || turn.botAgentId !== 'local:' + adapterId ||
      !turn.conversationId || !turn.turnId || turn.reworkRequestId || prior?.allowRework !== true ||
      prior.reworkRequestId || prior.artifactOnly !== false || prior.projectId !== projectId || prior.requirementVersion !== version ||
      review?.state !== 'awaiting_executor' || review.requestId !== requestId || !validId(review.versionId) ||
      review.ref !== 'conversation:' + turn.conversationId || typeof review.feedback !== 'string' || !review.feedback.trim() ||
      !Array.isArray(files) || !files.length || files.length > require('../pi-session/attachments').MAX_FILES ||
      !files.every(validId) || new Set(files).size !== files.length) throw Error(invalid);
  return { requestId, versionId: review.versionId, feedback: review.feedback, files: files.slice(),
    conversationId: turn.conversationId, turnId: turn.turnId };
}

function reworkFiles(handle, identity, task, requested, turnId) {
  const bound = reworkSessions.get(handle), bot = requested.requirementBot;
  if (!bound || !handle.requirementBotStart || handle.adapterId !== bound.options.adapterId ||
      connectionScope(identity) !== bound.owner || !validId(turnId) || turnId === bound.scope.turnId ||
      requested.reworkSession !== true || requested.expectedReworkRequestId !== bound.scope.requestId ||
      bot.reworkRequestId !== bound.scope.requestId || bot.allowRework !== undefined || bot.artifactOnly !== false ||
      requested.model || requested.executionContext || requested.assignmentPluginId || requested.retryOfTurnId ||
      Object.hasOwn(requested, 'inputManifest') ||
      !require('node:util').isDeepStrictEqual(reworkScope(task, identity, bound.options), bound.scope))
    throw Error(invalid);
  return bound.scope.files;
}

// Keep an explicit bot grant separate from the device default and chat grants.
// Only the main process writes these receipts, after a native confirmation.
function receipt(app, scope) {
  const root = app.getPath('userData');
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  const file = path.join(root, 'requirement-bot-access', key + '.json');
  assertNoLinks(root, file);
  return {
    saved() {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 256) return false;
        const row = JSON.parse(fs.readFileSync(file, 'utf8'));
        return row.version === 1 && row.key === key && row.mode === 'full';
      } catch { return false; }
    },
    save() {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      assertNoLinks(root, file);
      const tmp = file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, key, mode: 'full' }), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
    },
    file,
  };
}

async function prepare({ app, event, options, identity, currentIdentity, request, confirm }) {
  const { requirementBotMode: mode, requirementBotVersion: version, requirementBotPluginId: pluginId = '',
    taskRef, adapterId, accessMode } = options;
  const runtime = require('../agent-runtime/runtime-catalog').runtime(adapterId);
  const review = mode === 'review';
  const rework = options.requirementBotReworkId !== undefined;
  let scope;
  if (!isTrusted(event) || options.taskSession !== true || !['execute', 'review'].includes(mode) ||
      (review && rework) ||
      !Number.isSafeInteger(version) || version < 1 || typeof taskRef !== 'string' || !taskRef.trim() ||
      taskRef !== taskRef.trim() || taskRef.length > 120 || typeof pluginId !== 'string' ||
      pluginId !== pluginId.trim() || pluginId.length > 320 || /[\x00-\x1f\x7f]/.test(pluginId) ||
      !runtime?.accessControl.supported || !runtime.accessControl.modes.includes('standard') ||
      !['standard', 'full'].includes(accessMode) || !runtime.accessControl.modes.includes(accessMode) ||
      options.chatId || options.cwd || options.intent || options.goal || options.mode === 'readonly' ||
      options.automationId || options.nativeRelay || options.appRequestId || options.pluginEditId ||
      options.skills?.length || options.attachments?.length || (options.acceptanceSession === true) !== review)
    throw Error(invalid);
  const owner = connectionScope(identity);
  const assertCurrent = async () => {
    if (connectionScope(await currentIdentity()) !== owner || !isTrusted(event)) throw Error(invalid);
  };
  // Renderer flags alone cannot authorize a session. Check a live Hub assignment
  // before opening the runtime. Task input and review repeat this at dispatch.
  const route = '/tasks/' + encodeURIComponent(taskRef);
  if (review) {
    const packet = await request(identity, route + '/acceptance-context');
    if (options.acceptanceMode !== 'auto' || options.acceptanceRequirementVersion !== version ||
        packet.task?.id !== taskRef || packet.canDecide !== true || packet.requirementVersion !== version ||
        packet.readiness?.canApprove !== true || packet.readiness.requiresHumanConfirmation ||
        packet.task.issueDeliveryAwaitingMerge || !packet.criteria?.length ||
        !packet.approvalId || packet.approvalId !== options.approvalId ||
        !packet.artifactVersionId || packet.artifactVersionId !== options.acceptanceArtifactId ||
        packet.requirementTimelineRevision !== options.acceptanceTimelineRevision) throw Error(invalid);
  } else {
    const task = await request(identity, route);
    const assignee = task.assigneeUserId || (task.origin === 'local' && task.createdBy);
    if (rework) scope = reworkScope(task, identity, options);
    else if (task.id !== taskRef || task.ownerClientId !== identity.clientId || assignee !== accountId(identity) ||
        task.requirementVersion !== version || (task.projectId || '') !== (options.projectId || '') ||
        task.status !== 'todo' || task.triageStage !== 'ready' || task.requirementStage !== 'ready' ||
        task.archivedAt || task.repoId || task.canClaim || task.readOnly !== false ||
        task.canViewExecution !== true || !task.myRoles?.includes('executor')) throw Error(invalid);
  }
  await assertCurrent();
  return {
    async confirmFullAccess(parent) {
      const grant = receipt(app, [owner, mode, runtime.id, pluginId]);
      if (!grant.saved()) {
        if (!pending.has(grant.file)) {
          const choose = async () => {
            if (await confirm(parent, { scope: 'requirement-bot', mode, adapterId, pluginId }) !== true) return false;
            await assertCurrent();
            grant.save();
            return true;
          };
          pending.set(grant.file, choose().finally(() => pending.delete(grant.file)));
        }
        if (!await pending.get(grant.file)) return false;
        await assertCurrent();
      }
      return true;
    },
    // A fresh bot handle can only begin with the verified task, role and
    // selection. Ordinary follow-ups retain their existing conversation path.
    bind(handle) {
      if (handle.adapterId !== adapterId || handle.taskRef !== taskRef) throw Error(invalid);
      if (rework) {
        if (!handle.sessionId || handle.sessionId === scope.conversationId) throw Error(invalid);
        reworkSessions.set(handle, { owner, scope, options });
      }
      handle.requirementBotStart = (sender, input, files) => {
        const action = input?.taskExecution, plugins = input?.plugins || [];
        if (rework ? action?.reworkSession !== true || action.expectedReworkRequestId !== scope.requestId ||
            action.requirementBot?.reworkRequestId !== scope.requestId || action.requirementBot.allowRework !== undefined
          : action?.reworkSession || action?.expectedReworkRequestId !== undefined ||
            action?.requirementBot?.reworkRequestId !== undefined) throw Error(invalid);
        if (connectionScope(sender) !== owner || handle.adapterId !== adapterId || input?.taskId !== taskRef ||
            input.source || input.workflowContinuation || input.pluginIds?.length || input.skills?.length ||
            input.clearPluginSelection || input.pluginSelection === 'clear' ||
            files?.length || !Array.isArray(plugins) || plugins.length !== (pluginId ? 1 : 0) ||
            (pluginId && (plugins[0]?.pluginId !== pluginId || plugins[0].inputValues)) ||
            (review ? !action?.acceptanceOnly || action.approvalId !== options.approvalId
              : action?.requirementBot?.requirementVersion !== version || action.agentId !== 'local:' + adapterId))
          throw Error(invalid);
      };
    },
  };
}

module.exports = { prepare, reworkFiles };
