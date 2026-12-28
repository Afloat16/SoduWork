'use strict';
const pluginGeneration = require('../pi-session/plugin-generation-gate.cjs');

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const runnerRuntime = require('../runner-runtime');
const modelConfig = require('../pi-session/model-config');
const contextWindow = require('../conversation/context-window');
const outputs = require('../pi-session/outputs');
const attachmentContract = require('../pi-session/attachment-contract');
const attachmentStaging = require('../pi-session/attachments');
const { createBindings } = require('../conversation/task-bindings');
const { createTurnQueue } = require('../pi-session/turn-queue');
const toolGuard = require('../pi-session/tool-guard');
const agentContract = require('../conversation/agent-contract');
const nativeLocale = require('../native-locale.cjs');
const { CAPABILITIES, RuntimeContractError } = require('./contract');
const { createEventFactory } = require('./events');
const runtimeCatalog = require('./runtime-catalog');
const { createRunnerGoalControls, continuationBlocked } = require('./runner-goal-control');
const taskGoal = require('./runner-task-goal');
const protocolGuard = require('./protocol-guard');
const chatEvents = require('../pi-session/event-stream');
const pluginTurn = require('../pi-session/plugin-turn');
const skillTurn = require('../pi-session/skill-turn');
const TURN_SKILLS = Symbol('trusted-turn-skills');
const creation = require('../pi-session/creation-turn.cjs');
const taskOutputJournal = require('../conversation/task-output-journal');
const fileChangeJournal = require('../conversation/file-change-journal');
const deliveryWorkspaces = require('../conversation/delivery-workspace.cjs');
const messageTime = require('../conversation/message-time');
const agentSource = require('../conversation/agent-source.cjs');
const _runnerConfig = require('./runner-config.cjs').createForConversation;
const executionModelId = model => String(model?.localOnly ? model.wireModelId || '' : model?.selectionName || model?.id || '');
const executionProviderId = model => model?.localOnly ? '' : model?.quotaProvider || '';
const modelChoice = require('../../core/model-choice');
function restoredModelName(agent, selection) {
  return selection?.agentModelSource === 'vendor' ? modelChoice.vendorModelRef(agent, selection.modelName) : selection?.modelName;
}
const ADAPTER_ID = 'codex-harness';
const EXECUTION_NAMESPACE = '9af442c8-cd1d-4b91-a668-22da2b2635bf';
const POLL_MS = 420;
const TOOL_CLEANUP_STOPPED = '后台工具收尾超过时限，本轮已停止；工具回执已保存，可以继续对话。';
const RECONNECT_GRACE_MS = 2 * 60 * 1000;
const RECONNECT_MAX_DELAY_MS = 5000;
const RECOVERY_POLL_MS = 10000;
const RECOVERY_MAX_ATTEMPTS = 12;
const OBSERVED_STATES = new Set(['queued', 'running', 'dispatching', 'starting', 'access-changing',
  'waiting-permission', 'completed', 'done', 'failed', 'stopped', 'interrupted', 'cancelled', 'canceled']);
const TERMINAL_STATES = new Set(['completed', 'done', 'failed', 'stopped', 'interrupted', 'cancelled', 'canceled']);
const RECOVERY_PAUSE_REASON = '发送尚未确认，请检查后继续队列';
const RUNNER_SESSION_DETAILS = new WeakMap();
const RUNNER_INVENTORIES = new WeakMap();
const RUNNER_CAPABILITIES = Object.freeze([
  { id: CAPABILITIES.SESSION_RESUME, level: 'native' },
  { id: CAPABILITIES.TURN_QUEUE, level: 'native' },
  { id: CAPABILITIES.TURN_CANCEL, level: 'native' },
  { id: CAPABILITIES.GOAL_CONTROL, level: 'delegated', native: {
    namespace: 'runner', operations: ['continue', 'pause', 'disable'],
  } },
  { id: CAPABILITIES.ARTIFACT_LIST, level: 'native' },
  { id: CAPABILITIES.ATTACHMENTS, level: 'native' },
  { id: CAPABILITIES.MODEL_SELECT, level: 'native' },
  { id: CAPABILITIES.SKILLS, level: 'delegated' },
  { id: CAPABILITIES.MCP, level: 'delegated' },
  { id: CAPABILITIES.WORKSPACE, level: 'native' },
  { id: CAPABILITIES.NATIVE_EVENTS, level: 'native', native: { namespace: 'runner' } },
]);

function runnerCapabilities(runtimeSpec) {
  return runtimeSpec.goalMode === 'native' ? RUNNER_CAPABILITIES
    : Object.freeze(RUNNER_CAPABILITIES.filter(item => item.id !== CAPABILITIES.GOAL_CONTROL));
}

function _uuidBytes(value) {
  return Buffer.from(String(value || '').replace(/-/g, ''), 'hex');
}

function _uuidV5(namespace, name) {
  const bytes = crypto.createHash('sha1')
    .update(Buffer.concat([_uuidBytes(namespace), Buffer.from(String(name), 'utf8')]))
    .digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16),
    hex.slice(16, 20), hex.slice(20)].join('-');
}

const runnerRefForDispatch = dispatchId => _uuidV5(EXECUTION_NAMESPACE, dispatchId);

function _legacyOptions(request) {
  const native = request && request.native || {};
  return native.runner && native.runner.openOptions ||
    native.pi && native.pi.openOptions || {};
}

function freeHandAccess(capability) {
  return capability?.schema === 'soduwork.access-policy/v1' && capability.supported === true &&
    capability.approval === 'native-acp' && capability.sandbox === false &&
    Array.isArray(capability.modes) && capability.modes.length === 1 && capability.modes[0] === 'full';
}

function _text(value, limit = 20000) {
  return String(value == null ? '' : value).trim().slice(0, limit);
}

// A plugin selected for a conversation remains the conversation's active
// capability until the caller explicitly clears it. Each turn still gets a
// fresh grant from the trusted resolver; this only carries the selection.
function _pluginIds(value) {
  const source = Array.isArray(value) ? value : [];
  return [...new Set(source.map((item) => String(item && item.pluginId || item || '').trim())
    .filter(Boolean))].slice(0, 3);
}

function _assistantText(value) {
  return require('./assistant-text.cjs').clean(_text(value, 20000));
}

function _proxyError(value) {
  const clean = _text(value, 20000);
  if (!clean.startsWith('{')) return '';
  try {
    const payload = JSON.parse(clean);
    const outer = payload && payload.error;
    if (!outer || typeof outer !== 'object') return '';
    let inner = {};
    if (typeof outer.upstream === 'string' && outer.upstream.trim().startsWith('{')) {
      try { inner = JSON.parse(outer.upstream); } catch (error) { inner = {}; }
    }
    const message = _text(inner && inner.error && inner.error.message || outer.message, 1000);
    if (/not a multimodal model/i.test(message)) {
      return '\u5f53\u524d\u6a21\u578b\u4e0d\u80fd\u76f4\u63a5\u8bfb\u53d6\u56fe\u7247\u3002\u672c\u8f6e\u5df2\u505c\u6b62\uff1b\u8bf7\u91cd\u8bd5\uff0cSoduWork \u4f1a\u6539\u7528\u89c6\u89c9\u89c2\u5bdf\u6216\u7f51\u9875\u7ed3\u6784\u7ee7\u7eed\u68c0\u67e5\u3002';
    }
    return message || '\u6a21\u578b\u670d\u52a1\u672a\u80fd\u5b8c\u6210\u8fd9\u4e00\u8f6e';
  } catch (error) {
    return '';
  }
}

function _fatalHarnessText(value) {
  const clean = _text(value, 20000);
  const proxy = _proxyError(clean);
  if (proxy) return proxy;
  if (/^unexpected status\s+404\b/i.test(clean) && /\/v1\/responses\b/i.test(clean))
    return '当前模型网关不支持 Codex Harness 所需的 Responses 接口，请更换支持 Responses 的模型，或改用 OpenCode、Pi 等底座。';
  return /^(?:unexpected status\s+[45]\d\d\b|request timed out\b|error sending request\b)/i.test(clean)
    ? clean : '';
}

// A harness can emit a request error as assistant text and then retry. A
// successful terminal alone (or progress before another error) is insufficient.
function answeredAfterDiagnostic(messages, from, stream) {
  for (let i = messages.length - 1; i >= from; i--) {
    const message = messages[i];
    if (message.role === 'user') break;
    if (message.role !== 'assistant' || message.taskId || message.taskOutputKey) continue;
    const answer = message.blocks?.findLast(block => block.kind === 'text' && block.text?.trim());
    if (answer) return stream.finished(message) && !_fatalHarnessText(answer.text);
  }
  return false;
}

const ACCOUNT_MODEL_UNAVAILABLE = '当前 Codex 账号无法使用所选模型。请在此会话中选择其他可用模型，再发送消息。';

function rejectedAccountModel(adapterId, data) {
  if (adapterId !== 'codex' || data?.status !== 'failed') return null;
  if (data.failureKind === 'native_model_unavailable') return data.activeExecutionSelection?.modelName || '';
  // Older Runners retained the provider's model name inside the ACP failure.
  const error = typeof data.error === 'string' ? data.error : '';
  const match = /The '([A-Za-z0-9][A-Za-z0-9._-]{0,159})' model is not supported when using Codex with a ChatGPT account/i.exec(error);
  return match && /model_not_found/.test(error) ? match[1] : null;
}

function _resumeCredentialError(value) {
  const text = typeof value === 'string' ? value : (() => {
    const message = value && (value.message || value.reason || value.error);
    if (message) return String(message);
    try { return JSON.stringify(value || ''); } catch (_) { return String(value || ''); }
  })();
  return /acpbridge|unauthori[sz]ed|凭证|credential|expired|session.*(?:invalid|expired|not found)|\b401\b/i.test(text);
}

function _eventAt(item) {
  const parsed = Date.parse(String(item && item.at || ''));
  return Number.isFinite(parsed) ? Math.min(Date.now(), parsed) : Date.now();
}

function _title(value, fallback) {
  const clean = _text(value, 120).replace(/\s+/g, ' ');
  return clean ? clean.slice(0, 40) : String(fallback || 'Agent 工作会话');
}

function _status(value) {
  const raw = String(value || '');
  if (raw === 'waiting-permission') return 'waiting-user';
  if (raw === 'queued') return 'queued';
  if (raw === 'running' || raw === 'dispatching' || raw === 'starting' || raw === 'access-changing') return 'streaming';
  if (raw === 'completed' || raw === 'done') return 'idle';
  if (raw === 'failed') return 'unreachable';
  if (raw === 'stopped' || raw === 'interrupted' || raw === 'cancelled' || raw === 'canceled') return 'aborted';
  return 'idle';
}

function _executionTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  // Native Runner metadata uses epoch seconds. Accept millisecond snapshots
  // from existing callers, but publish one millisecond clock to the renderer.
  return Math.min(Date.now(), value > 0 && value < 1e11 ? Math.round(value * 1000) : value);
}

function _localFiles(items) {
  return (Array.isArray(items) ? items : []).map((item) => {
    const source = String(item && (item.path || item.stagedPath) || '');
    if (!source || !path.isAbsolute(source)) return null;
    let stat;
    try { stat = fs.statSync(source); } catch (error) { return null; }
    if (!stat.isFile()) return null;
    return {
      path: source,
      filename: String(item.name || item.filename || path.basename(source)).slice(0, 240),
      // Staged desktop attachments use `mimeType`; renderer-native references
      // historically used `type`/`contentType`. Preserve all three so Runner
      // can recognise pasted images even when the Electron bridge supplied a
      // copied staging path instead of the original File object.
      contentType: String(item.type || item.contentType || item.mimeType || 'application/octet-stream').slice(0, 160),
      size: stat.size,
    };
  }).filter(Boolean).slice(0, 20);
}

/*
 * Renderer attachments normally arrive with an absolute path. Clipboard and
 * drag/drop files can only carry bytes, though, because Chromium does not
 * expose their original path. Pi stages those bytes before dispatch; Runner
 * must do the same or a non-Pi turn loses the file when its optimistic bubble
 * is replaced by the runtime snapshot.
 */
async function _prepareRunnerAttachments(items, cwd, app, ref) {
  const source = Array.isArray(items) ? items : [];
  const pending = source.map((item, index) => ({ item, index }))
    .filter(({ item }) => item && item.data != null &&
      !path.isAbsolute(String(item.path || item.stagedPath || '')));
  if (!pending.length) return source;
  const { createConfiguration } = require('../pi-session/environment-ipc');
  const stagingDir = app ? path.join(createConfiguration(() => app).workDir(app), 'temp', ref, '.soduwork-inputs') : '';
  const staged = await attachmentStaging.stage(cwd, pending.map(({ item }) => item), { stagingDir });
  if (!staged?.files || staged.files.length !== pending.length) {
    throw Error('有附件无法复制到当前会话，请重新选择后发送');
  }
  const next = source.slice();
  pending.forEach(({ index }, offset) => { next[index] = staged.files[offset]; });
  return next;
}

function _skillRows(skillDirs, includeExplicitOnly = false, readScope) {
  return (Array.isArray(skillDirs) ? skillDirs : []).map((source) => {
    const skillPath = String(source || '');
    if (!skillPath) return null;
    const file = path.join(skillPath, 'SKILL.md');
    try {
      if (readScope && !readScope.allows(file, fs.realpathSync.native(file))) return null;
      const fields = require('../conversation/skill-frontmatter').parse(fs.readFileSync(file), undefined, undefined, { fallbackName: path.basename(skillPath) });
      if (!includeExplicitOnly && fields['disable-model-invocation'] === true) return null;
      return { name: fields.name, description: fields.description, path: skillPath };
    } catch { return null; }
  }).filter(Boolean);
}

function publicPluginBadges(value) {
  return require('../conversation/plugin-badges').publicBadges(value);
}

/*
 * Append the language contract after the entire message. Runner has no shared system
 * prompt, so each turn must preserve this ordering to maintain the intended response
 * language.
 */
function _languageContract() {
  return agentContract.outputLanguage(nativeLocale.getLocale());
}

function _goalBrief(options) {
  if (String(options.intent || '') !== 'goal') return '';
  const rows = [];
  if (_text(options.goal)) rows.push('【本次目标】\n' + _text(options.goal));
  if (_text(options.acceptance)) rows.push('【完成标准】\n' + _text(options.acceptance));
  rows.push('这是完整交付目标。先理解与规划，再实施、验证和收尾；不要只完成其中一层。');
  return rows.join('\n\n');
}

function _conversationPrompt(text, options, messages, end) {
  const value = String(text ?? '');
  if (String(options && options.intent || '') === 'goal') return value;
  const readOnly = options?.accessPolicy ? options.accessPolicy.mode === 'readonly' : options?.readOnly;
  return [
    '【SoduWork 普通对话规则】',
    // Plugin and recovery context is appended later; keep the shared language
    // rule at the end of the complete dispatch/comment, exactly once.
    ...agentContract.prompts({ readOnly }, readOnly ? [] : [agentContract.floorPlanGuide(value, messages, end)]).slice(0, -1),
    '【用户原话】\n' + value,
  ].join('\n\n');
}

function _nativeExecution(adapterId, options) {
  if (String(adapterId || '') !== 'codex') return {};
  const opts = options || {};
  const model = _text(opts.modelName, 160);
  const reasoningEffort = _text(opts.reasoningEffort, 24).toLowerCase();
  return {
    kind: 'local:codex',
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function _snapshot(state, forWindow = false) {
  const nativeReceipts = state.usageReceipts || (state.usage ? [{ usage: { ...state.usage },
    at: state.updatedAt || 0, model: state.model?.id || '', agent: state.adapterId, cumulative: true,
    ...(state.model?.localOnly || state.localUsageObserved ? { reportable: false } : {}) }] : null);
  const usageReceipts = state.imageUsage ? [...(nativeReceipts || []), ...state.imageUsage] : nativeReceipts;
  const turn = state.turnQueue?.active();
  const controlled = turn?.options.controlled && !turn.options.pluginDebug &&
    state.taskExecutions?.find(row => row.taskId === turn.options.taskId);
  const controlledView = require('../pi-session/controlled-execution-snapshot.cjs').project(controlled, turn?.id);
  const validating = Boolean((state.pluginGenerationActive || state.pluginGenerationPreparing) &&
    !state.goalPaused && !state.cancelRequested && (state.status === 'idle' ||
      state.pluginGenerationPreparing && state.status === 'aborted'));
  // A host-side quota, model or plugin check can outlive the view that sent
  // this turn. Its queue item owns the wait even before the first native RPC.
  const preparingTurn = turn && !turn.options.controlled && !turn.nativeSubmissionStarted &&
    !turn.stopRequested && !state.cancelRequested && !state.goalPaused;
  const waitingForStart = Boolean(preparingTurn) || (state.status === 'streaming' || state.status === 'queued') &&
    (state.status === 'queued' || state.executionStartedAt === 0);
  const executing = !waitingForStart && (state.status === 'streaming' || validating);
  const running = executing || Boolean(state.pendingPermissions?.length);
  const occupied = running || waitingForStart;
  const stoppingNative = state.manualStopRequested && (state.turnSubmissionPending || state.stopPending || state.stopAwaitingTerminal);
  const statusText = stoppingNative && state.statusText === '已停止' ? '正在停止…' : state.statusText;
  const now = Date.now();
  const executionStart = preparingTurn ? 0 : state.executionStartedAt;
  const submittedAt = preparingTurn ? turn.at : state.submittedAt;
  const elapsedStart = executionStart === null ? state.startedAt : executionStart;
  const elapsed = elapsedStart ? Math.max(0, (state.turnEndedAt || now) - elapsedStart) : 0;
  const queueEnd = preparingTurn ? now : executionStart || state.turnEndedAt || now;
  const queueWaitMs = submittedAt && executionStart !== null ? Math.max(0, queueEnd - submittedAt) : null;
  const active = state.tools.find((tool) => tool.state === 'running') || null;
  const latestProgressAt = Math.max(
    Number(state.lastActivityAt || elapsedStart || now),
    Number(executionStart || 0),
    Number(active && (active.lastProgressAt || active.startedAt) || 0),
  );
  const idleMs = executing ? Math.max(0, now - latestProgressAt) : 0;
  const queue = state.turnQueue ? state.turnQueue.view() : [];
  const goalPhase = state.goalPaused ? (state.taskGoal?.status === 'blocked' ? 'blocked' : 'paused') :
    ['unreachable', 'aborted'].includes(state.status) && state.taskGoal?.status !== 'disabled' ? 'blocked' : state.taskGoal?.status;
  // Project settled native receipts using the same turn ownership as Pi.
  // Missing provider usage remains unknown for the presentation to estimate.
  const metrics = require('../pi-session/turn-metrics').collector(state, state._turnMetricsCache ||= {}, 0);
  state.messages.forEach(metrics.visit);
  return {
    status: controlledView?.status || (validating ? 'streaming' : state.status),
    activePlugins: state.activePluginIds ? state.activePluginIds.slice() : [],
    ...(state.thinking ? { thinking: { ...state.thinking, levels: state.thinking.levels.slice() } } : {}),
    ...(state.modelSelection ? { modelSelection: state.modelSelection.view() } : {}),
    ...(state.taskBindings ? state.taskBindings.view() : {}),
    statusText: controlledView?.statusText ?? (validating ? '\u6b63\u5728\u6574\u7406\u672c\u8f6e\u6210\u679c\u2026' : statusText),
    messages: state.messages.map((row) => ({ ...row,
      attachments: attachmentContract.publicFiles(row.attachments),
      blocks: Array.isArray(row.blocks) ? row.blocks.map((block) => ({ ...block })) : row.blocks })),
    turnMetrics: metrics.finish(),
    tools: forWindow ? state.tools : state.tools.map((row) => ({ ...row })),
    toolPreparations: require('../pi-session/tool-preparation').list(state),
    // `usage` is cumulative consumption, while `contextUsage`/`tokens` is
    // the current context watermark returned by the runner. Keep both so the
    // context meter never has to guess from cumulative billing data.
    usage: state.usage ? { ...state.usage } : null,
    ...(usageReceipts ? { usageReceipts } : {}),
    contextUsage: state.contextUsage ? { ...state.contextUsage } : null,
    tokens: state.contextUsage ? { ...state.contextUsage } : null,
    contextWindow: Number(state.contextWindow || 0) || 0,
    contextWindowKnown: Boolean(state.contextWindowKnown),
    contextWindowEstimated: Boolean(state.contextWindowEstimated),
    contextWindowSource: String(state.contextWindowSource || ''),
    accessPolicy: state.accessPolicy || null,
    nextAccessPolicy: state.nextAccessPolicy || null,
    accessControl: { ...state.accessControl,
      canChangeDuringSession: Boolean(state.accessControl?.canChangeDuringSession && !state.accessRestorePending) },
    adapterId: state.adapterId, displayName: state.displayName,
    appliedAccessPolicy: state.appliedAccessPolicy || null,
    pendingPermissions: state.pendingPermissions || [],
    fileChanges: (state.deliveryWorkspace ? state.deliveryFileChanges : state.fileChanges) || null,
    ...(state.artifactCaptureWarning ? { artifactCaptureWarning: state.artifactCaptureWarning } : {}),
    pendingUi: state.pendingPermissions?.length ? { ...state.pendingPermissions[0], method: 'permission' } : null,
    completion: state.completion ? { ...state.completion } : null,
    ...(state.taskGoal ? { taskGoal: { ...state.taskGoal, objective: state.goal, acceptance: state.acceptance } } : {}),
    running: controlledView ? controlledView.execution.running : running,
    queue,
    queued: queue.length,
    execution: {
      configured: state.goalVisible,
      visible: state.goalVisible,
      active: occupied,
      stopped: state.status === 'aborted' && !state.goalPaused,
      manualStopPending: state.manualStopRequested,
      running,
      step: state.taskGoal?.steps ?? state.step,
      maxSteps: state.taskGoal?.maxSteps ?? Number(state.maxSteps || 0),
      elapsedMs: state.taskGoal?.elapsedMs ?? elapsed,
      ...(state.taskGoal ? { elapsedObservedAt: state.taskGoalElapsedAt || null } : {}),
      executionStartedAt: executionStart,
      submittedAt: submittedAt || null,
      waitingForStart,
      queueWaitMs,
      startupWaitSince: (preparingTurn ? turn.at : state.startupWaitSince) || null,
      budgetMs: state.taskGoal?.budgetMs ?? Math.max(0, Number(state.budgetMinutes || 0) * 60000),
      paused: state.goalPaused,
      limitRequest: state.goalLimit ? { ...state.goalLimit,
        canContinue: state.goalLimit.canContinue !== false && !continuationBlocked(state, state.turnQueue) } : null,
      canContinue: Boolean(state.goalPaused && state.goalLimit?.canContinue !== false &&
        !taskGoal.exhausted(state.taskGoal) && !continuationBlocked(state, state.turnQueue)),
      ...(state.goalVisible && state.taskGoal ? { quality: {
        phase: goalPhase === 'working' ? 'implementing' : goalPhase,
        reason: state.taskGoal.reason,
      } } : {}),
      reason: statusText,
      queuePosition: Number(state.queuePosition || 0),
      queueClass: String(state.queueClass || ''),
      longRunning: Boolean(executing && active &&
        now - Number(active.startedAt || now) >= toolGuard.SOFT_NOTICE_MS),
      stalled: Boolean(executing && elapsedStart &&
        idleMs >= toolGuard.STALL_NOTICE_MS),
      idleMs,
      tool: active ? {
        id: active.id, name: active.name,
        elapsedMs: Math.max(0, now - Number(active.startedAt || now)),
        idleMs: Math.max(0, now - Number(active.lastProgressAt || active.startedAt || now)),
        kind: 'runner', timeoutMs: 0,
      } : null,
      queue,
      queued: queue.length,
      tokens: state.contextUsage ? { ...state.contextUsage } : null,
      usage: state.usage ? { ...state.usage } : null,
      contextWindow: Number(state.contextWindow || 0) || 0,
      contextWindowKnown: Boolean(state.contextWindowKnown),
      contextWindowEstimated: Boolean(state.contextWindowEstimated),
      contextWindowSource: String(state.contextWindowSource || ''),
      turnQueue: state.turnQueue ? state.turnQueue.state() : {},
      recoveryRequired: Boolean(state.recoveryRequired),
      // Admission and transient status reads fence resubmission while the local process is observed.
      // A manual verification is actionable only after automatic observation has failed.
      observingLocally: Boolean(state.recoveryRequired && state.status !== 'unreachable' &&
        !state.stopAwaitingTerminal && (state.turnSubmissionPending || state.reconnectSince)),
      terminalConfirmed: Boolean(state.terminalConfirmed),
      queueImmediate: state.queueImmediate?.view(),
      taskExecutions: state.taskExecutions || [],
      harness: {
        schemaVersion: 1,
        runId: state.runnerRef,
        node: state.status === 'queued' ? 'queue' : (waitingForStart ? 'prepare' : (executing ? 'execute' : 'deliver')),
        phase: state.goalPaused ? 'paused' : state.goalVisible && state.taskGoal ? state.taskGoal.status : state.status === 'queued' ? 'queued' :
          (waitingForStart ? 'starting' : (executing ? 'working' : (state.status === 'idle' ? 'completed' : 'blocked'))),
        state: state.status,
        decision: '', reason: state.statusText,
        attempts: state.round, iteration: state.taskGoal?.steps ?? state.step,
        revision: state.taskGoal?.continuations || 0,
        workKind: state.adapterId, updatedAt: state.updatedAt,
        phases: [], tasks: [], progress: [],
      },
      ...controlledView?.execution,
    },
  };
}

function _eventKind(touched, state) {
  const kind = String(touched && touched.kind || '');
  if (kind === 'queued') return 'turn.queued';
  if (kind === 'started') return 'turn.started';
  if (kind === 'cancelled') return 'turn.cancelled';
  if (kind === 'failed') return 'turn.failed';
  if (kind === 'settled') return state.status === 'idle' ? 'turn.completed' : 'turn.failed';
  return 'state.changed';
}

async function probeRuntime(runtime, adapterId) {
  const timeout = 15000;
  const deadline = performance.now() + timeout;
  const probe = budget => runtime.rpc('runtime.detect', { key: adapterId }, budget);
  let reply = await probe(timeout);
  // The chooser and session can probe the same runtime at the same time.
  // The Runner explicitly rejects the second request before executing it.
  for (const delay of [100, 250, 500, 1000]) {
    if (reply?.ok !== false || reply.code !== 'RUNNER_RPC_BUSY' ||
        reply.retryable !== true || reply.uncertain !== false) break;
    // rpc() imposes a one-second minimum timeout on each request.
    if (deadline - performance.now() < delay + 1000) break;
    await new Promise(resolve => setTimeout(resolve, delay));
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1000) break;
    reply = await probe(remaining);
  }
  return reply;
}
function detectAccessControl(runtime, adapterId, waitForDiscovery) {
  return require('./runner-dispatch-absence.cjs').readQuery(runtime, 'runtime.detect',
    { key: adapterId, accessControlOnly: true }, 15000,
    reply => new RuntimeContractError(reply.code, reply.error || '执行底座检测没有成功'), waitForDiscovery);
}

async function createRunnerHandle(request, defaults, initialSession, pendingSession) {
  const opts = _legacyOptions(request);
  const runtime = defaults.runnerRuntime || runnerRuntime;
  const models = defaults.modelConfig || modelConfig;
  const runtimeSpec = defaults.runtimeSpec || runtimeCatalog.runtime(ADAPTER_ID);
  const adapterId = String(runtimeSpec && runtimeSpec.id || ADAPTER_ID);
  const displayName = String(runtimeSpec && runtimeSpec.displayName || 'Codex Harness');
  if (runtimeSpec.goalMode !== 'native' &&
      (request.consumer === 'goal' || opts.intent === 'goal' || opts.mode === 'goal')) {
    throw new RuntimeContractError('GOAL_MODE_UNSUPPORTED',
      displayName + ' 暂不支持目标模式，请选择其他 Agent 或取消目标后发送');
  }
  const accountModel = runtimeSpec && runtimeSpec.modelMode === 'account';
  const app = opts.app || defaults.app;
  const identity = opts.identity || request.identity;
  const alias = String(opts.ref || 'chat-' + crypto.randomUUID());
  const dispatchId = String(opts.nativeDispatchId || 'chat:' + alias + ':' + adapterId);
  const predictedRef = runnerRefForDispatch(dispatchId);
  const resumedRef = String(opts.resumePath || '');
  const runnerRef = resumedRef || predictedRef;
  const resumeNative = Boolean(resumedRef && opts.nativeSessionStarted !== false);
  const fullOnly = adapterId === 'freehand';
  if (fullOnly && (opts.readOnly || opts.taskSession || opts.taskRef || opts.automationId ||
      opts.nativeRelay || opts.appContext || request.consumer === 'automation' ||
      (!resumeNative || opts.accessPolicy) && opts.accessPolicy?.mode !== 'full')) {
    throw new RuntimeContractError('ACCESS_POLICY_UNSUPPORTED', 'FreeHand 仅支持已确认完全访问的本机普通对话');
  }
  if (opts.nativeDispatchId && predictedRef !== runnerRef)
    throw new RuntimeContractError('RUNNER_SEGMENT_IDENTITY_INVALID', '原会话执行状态尚未确认，请稍后再次核实');
  // File discovery is scoped to the conversation, while startedAt tracks the
  // current user turn. Reopened legacy archives follow Pi's workspace recovery.
  let outputSince = resumedRef ? 0 : Date.now();
  let outputSinceRestored = !resumedRef;
  const taskBindings = createBindings(app, runnerRef);
  const taskJournal = await taskOutputJournal.create(app, runnerRef);
  const selectionModule = require('../conversation/model-selection');
  const modelPreference = selectionModule.preference(app, runnerRef);
  const savedSelection = modelPreference.readSelection();
  const allowHistoricalModel = !opts.startDeviceSegment && Boolean(resumedRef || opts.resumedConversation);
  const explicitModel = typeof opts.modelName === 'string';
  let modelName = explicitModel ? opts.modelName : savedSelection.name || '';
  let archivedProviderId = '';
  if (resumeNative && !explicitModel && !modelName && (adapterId !== 'codex' || savedSelection.name === undefined)) {
    // Only job.session carries the picker alias, provider and vendor source.
    // The inventory's wire id alone cannot identify the original picker row.
    const unavailable = () => new RuntimeContractError('RUNNER_MODEL_UNAVAILABLE',
      '历史会话的原模型无法确认，请重新选择模型后发送');
    const readPage = async request => {
      let timer;
      try {
        const reply = await Promise.race([request, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
        if (!reply?.ok || reply.data?.ok === false || reply.data?.ref !== resumedRef) throw unavailable();
        if (Array.isArray(reply.data.items)) initialSession = reply;
        return reply.data;
      } catch (_) { throw unavailable(); }
      finally { clearTimeout(timer); }
    };
    let row = pendingSession ? await readPage(pendingSession) : initialSession?.data;
    if (row?._modelMetadataPrivate === false && !row.activeExecutionSelection && !(accountModel && row.model)) {
      row = await readPage(runtime.rpc('job.session', { ref: resumedRef, since: 0, limit: 1, historyRead: true }, 1500));
    }
    if (row?._modelMetadataPrivate === true) throw unavailable();
    if (row?._modelMetadataPrivate === false || row?.model || row?.activeExecutionSelection?.modelName) {
      const choice = row.activeExecutionSelection;
      if (row.ref !== resumedRef || row.cli && row.cli !== adapterId || row._modelMetadataPrivate !== false ||
          (choice ? choice.agentId !== adapterId || typeof choice.modelName !== 'string' : !(accountModel && row.model)))
        throw unavailable();
      modelName = choice ? restoredModelName(adapterId, choice) : row.model;
      if (!modelName && row.model) throw unavailable();
      if (choice && choice.agentModelSource !== 'vendor' && !accountModel)
        archivedProviderId = String(choice.providerId || '').trim();
    }
  }
  // The queued name alone cannot pick a catalog row: two rows can share a name
  // while pointing at different provider credentials. Carry the explicit turn's
  // provider id, or the saved picker choice, into the Hub resolution.
  const restoreNativeProvider = (allowHistoricalModel || opts.runtimeConversationId) &&
    opts.modelProviderId === undefined && savedSelection.name === modelName;
  const selectionProviderId = explicitModel && !restoreNativeProvider ? String(opts.modelProviderId || '').trim()
    : archivedProviderId || (modelName === savedSelection.name ? String(savedSelection.providerId || '').trim() : '');
  if (accountModel && (String(modelName).startsWith('local:') ||
      require('../../core/model-choice').imageChoice(modelName)?.name.startsWith('local:'))) {
    throw new RuntimeContractError('RUNNER_MODEL_UNAVAILABLE', '账号型底座不能使用本地模型，请选择账号模型');
  }
  let nativeModels = [], nativeDefaultAvailable = false, catalogRequest;
  const rejectedModels = new Set();
  let nativeSessionBound = resumeNative;
  async function accountCatalog(ensureCompatible = false, model) {
    if (adapterId !== 'codex')
      return require('./native-model-catalog').list(adapterId, runtime, nativeSessionBound ? runnerRef : undefined, false, model);
    if (catalogRequest) {
      if (!ensureCompatible || catalogRequest.ensureCompatible) return catalogRequest.result;
      await catalogRequest.result;
      return accountCatalog(true);
    }
    const result = require('./native-model-catalog').list(adapterId, runtime, runnerRef, ensureCompatible);
    const read = Promise.resolve(result).then(catalog => {
      nativeDefaultAvailable = !rejectedModels.size && catalog.ok === true && catalog.catalogAvailable === false &&
        catalog.nativeDefaultAvailable === true && !catalog.upgradeState && !catalog.models?.length;
      if (!Array.isArray(catalog.models) || catalog.ok === false) return { ...catalog, nativeDefaultAvailable: false };
      nativeModels = catalog.models.filter(row => !rejectedModels.has(row.id));
      return { ...catalog, models: nativeModels, nativeDefaultAvailable };
    }).finally(() => { catalogRequest = undefined; });
    catalogRequest = { result: read, ensureCompatible };
    return read;
  }
  const previousRejection = initialSession?.ok && initialSession.data?.ok !== false && rejectedAccountModel(adapterId, initialSession.data);
  if (typeof previousRejection === 'string') rejectedModels.add(previousRejection);
  const initialCatalog = adapterId === 'codex' ? await accountCatalog(true) : null;
  if (!modelName && nativeModels.length) modelName = nativeModels[0].id;
  const absentAccountModel = modelName && (rejectedModels.has(modelName) ||
    initialCatalog?.ok && initialCatalog.catalogAvailable === true && !initialCatalog.retryable &&
    Array.isArray(initialCatalog.models) && !nativeModels.some(row => row.id === modelName));
  const accountThinking = (name, effort) => require('./codex-thinking').profile(name, effort, nativeModels);
  if (opts.taskRef) {
    const bound = taskBindings.bind(opts.taskRef, opts.taskTitle);
    if (!bound.ok) throw new Error(bound.reason);
  }
  const cwd = path.resolve(String(opts.cwd || process.cwd()));
  const grantStore = require('../access-control/conversation-grants.cjs').create(app, identity,
    opts.accessConversationId || opts.runtimeConversationId || runnerRef, cwd, adapterId);
  const grantView = require('../access-control/grant-view.cjs');
  const savedGrants = new Map(), grantOperations = new Set(), revoking = new Set();
  try { for (const row of grantStore?.list() || []) savedGrants.set(row.key, row); } catch { /* Request explicit approval if unavailable. */ }
  function permissionRpc(args) {
    const pending = runtime.rpc('job.permission', args, 15000);
    grantOperations.add(pending);
    return Promise.resolve(pending).finally(() => grantOperations.delete(pending));
  }
  function grantKey(row) {
    // Only the authenticated Runner approval channel computes this digest. Native questions and
    // mandatory one-shot operations cannot be answered from a saved user choice.
    return row?.ref === runnerRef && row.agent === adapterId && row.allowSession === true &&
      row.action !== 'native.question' && /^[a-f0-9]{64}$/.test(row.grantDigest || '') &&
      row.policyRevision === state.accessPolicy?.revision && row.expiresAt > Date.now() / 1000
      ? row.grantDigest : '';
  }
  const deliveryWorkspace = opts.deliveryWorkspace || null;
  const journalOptions = { scratchWorkRoot: opts.scratchWorkRoot, workspaceBinding: opts.workspaceBinding };
  const outputRoot = () => deliveryWorkspaces.root(cwd, deliveryWorkspace);
  const outputChanges = () => (deliveryWorkspace ? state.deliveryFileChanges : state.fileChanges) || null;
  let accessControl = null;
  const requestOnly = runtimeSpec.accessControl?.approval === 'acp-request';
  const nativeConfig = ['copilot', 'omp', 'zeroclaw'].includes(adapterId);
  const accessRules = require('../access-control/policy');
  const initialPolicy = opts.accessPolicy || (nativeConfig && !resumeNative
    ? accessRules.create(opts.readOnly ? 'readonly' : 'standard', cwd) : null);
  async function checkAccess(policy) {
    const probe = await detectAccessControl(runtime, adapterId, defaults.waitForDiscovery);
    if (!probe?.ok)
      throw new RuntimeContractError(probe?.code || 'RUNNER_PROBE_FAILED', (probe?.code ? '' : '执行机探测失败：') + String(probe?.error || probe?.reason || '请检查执行机状态后重试'));
    const capability = probe?.data?.accessControl;
    if (fullOnly && (!freeHandAccess(capability) || policy?.mode !== 'full' || policy.schema !== accessRules.SCHEMA))
      throw new RuntimeContractError('ACCESS_POLICY_UNSUPPORTED', 'FreeHand 需要本次会话的完全访问授权及兼容的执行机');
    if (requestOnly) {
      if (policy || opts.readOnly || capability?.schema !== accessRules.SCHEMA || capability.supported !== false ||
          capability.approval !== 'acp-request' || !Array.isArray(capability.modes) || capability.modes.length) {
        throw new RuntimeContractError('ACCESS_POLICY_UNSUPPORTED', '此底座仅支持按次确认，请检查执行机版本或选择支持所选权限的底座');
      }
    } else if (capability?.supported !== true || capability.schema !== accessRules.SCHEMA ||
        !Array.isArray(capability.modes) || !capability.modes.includes(policy?.mode) ||
        nativeConfig && capability.nativePermissionConfig !== true) {
      throw new RuntimeContractError('ACCESS_POLICY_UNSUPPORTED', '执行机尚未支持此权限模式，请更新执行机或选择兼容底座');
    }
    return capability;
  }
  if (initialPolicy || requestOnly && !resumeNative) accessControl = await checkAccess(initialPolicy);
  // A bare wire id in an account-only archive belongs to the same CLI account.
  // An empty legacy choice stays unselected until the catalog confirms a model.
  if (allowHistoricalModel && modelName && accountModel && runtimeSpec.vendorModels && !selectionProviderId &&
      !modelName.startsWith(modelChoice.VENDOR_PREFIX)) {
    modelName = modelChoice.vendorModelRef(adapterId, modelName) || modelName;
  }
  async function resolveVendor(name, providerId) {
    const ref = modelChoice.parseVendorModelRef(name);
    if (!ref || ref.agent !== adapterId || !runtimeSpec.vendorModels || providerId)
      return { ok: false, reason: '所选账号模型不属于当前底座' };
    const catalog = await accountCatalog(false, ref.id);
    const row = ref.id ? catalog.models?.find(item => item.id === ref.id) : catalog.defaultModel;
    if (!catalog.ok || (ref.id ? !row : !catalog.nativeDefaultAvailable))
      return { ok: false, missing: Boolean(ref.id && catalog.ok && catalog.catalogAvailable && !catalog.retryable && Array.isArray(catalog.models) && !row),
        reason: catalog.reason || '此账号模型当前不可用，请重新选择' };
    return { ok: true, model: { id: name, label: row?.label || '厂商账号默认模型', vendorAccount: true,
      reasoningLevels: row?.reasoningLevels || [], defaultReasoning: row?.defaultReasoning || '',
      ...(row?.levelsKnown === false || !Array.isArray(row?.reasoningLevels) ? { levelsKnown: false } : {}) } };
  }
  function thinkingFor(name, preferred, model) {
    if (adapterId === 'codex') return accountThinking(name, preferred);
    const levels = model?.vendorAccount ? model.reasoningLevels
      : modelChoice.managedEfforts(model, runtimeSpec.managedReasoning, runtimeSpec.managedReasoningModels);
    if (!levels?.length) return null;
    const declared = model.defaultReasoning || model.thinkingLevel;
    const defaultLevel = levels.includes(declared) ? declared : levels.includes('medium') ? 'medium' : levels[0];
    const level = levels.includes(preferred) ? preferred : defaultLevel;
    return { supported: true, enabled: level !== 'off', levels, defaultLevel, level };
  }
  let prepared = modelName.startsWith(modelChoice.VENDOR_PREFIX) ? await resolveVendor(modelName, selectionProviderId) : accountModel
    ? { ok: !absentAccountModel, model: { id: modelName, name: modelName || displayName, baseUrl: '', key: '' },
      ...(absentAccountModel ? { reason: '当前 Codex 账号目录中没有所选模型，请选择其他可用模型' } : {}) }
    : await models.fetchModel(identity, modelName, undefined, undefined, false, adapterId,
      { app, allowLocal: true, allowHistorical: allowHistoricalModel,
        ...(opts.botModelPreflight ? { botModelPreflight: true } : {}),
        providerId: selectionProviderId });
  const historicalVendor = modelChoice.parseVendorModelRef(modelName);
  if (!prepared?.ok && allowHistoricalModel && historicalVendor?.agent === adapterId && !selectionProviderId) {
    prepared = { ok: true, model: { id: modelName, label: historicalVendor.id || '厂商账号默认模型',
      vendorAccount: true, unavailable: true, ...(prepared?.missing ? { missing: true } : {}) } };
  }
  // Keep the unavailable account choice visible until an explicit replacement.
  // An unavailable catalog alone does not establish that a model was removed.
  if (allowHistoricalModel && adapterId === 'codex' && absentAccountModel) {
    prepared = { ok: true, model: { id: modelName, label: modelName, unavailable: true, missing: true } };
  }
  if (allowHistoricalModel && !modelName && !accountModel && !selectionProviderId && !prepared?.ok &&
      !prepared?.providerPinned && prepared?.code !== 'LOCAL_AGENT_DEFAULT_UNAVAILABLE') {
    const fallback = await models.fetchModel(identity, '', undefined, undefined, false, adapterId,
      { app, allowLocal: true, ignoreAgentPreference: true, allowHistorical: true });
    if (fallback?.ok && fallback.model) prepared = fallback;
  }
  if (prepared?.ok && (allowHistoricalModel || opts.startDeviceSegment) &&
      !selectionModule.matchesRestoredModel(modelName, selectionProviderId, prepared.model)) {
    throw new RuntimeContractError('RUNNER_MODEL_UNAVAILABLE', '当前账号无法使用所选模型，请重新选择模型后发送');
  }
  if (!prepared || !prepared.ok || !prepared.model) {
    throw new RuntimeContractError('RUNNER_MODEL_UNAVAILABLE',
      String(prepared && prepared.reason || displayName + ' 没有可用模型'));
  }
  // A default is resolved once for this conversation. Future chats still use their own default.
  if (prepared.model.localOnly) modelName = require('../pi-session/local-model-runtime-privacy.cjs').reference(prepared.model);
  else if (!modelName) modelName = prepared.model.id;
  let selectedThinkingModel = prepared.model;
  const sameRoute = savedSelection.name === modelName && (savedSelection.providerId || '') === selectionProviderId;
  const savedEffort = sameRoute ? savedSelection.reasoningEffort : undefined;
  const initialThinking = thinkingFor(modelName, resumedRef && typeof savedEffort === 'string'
    ? savedEffort : opts.reasoningEffort || opts.thinkingLevel || savedEffort || '', prepared.model);
  if (!prepared.model.unavailable && (explicitModel || modelName && !sameRoute)) {
    const keepSavedEffort = modelName && sameRoute &&
      (initialCatalog?.ok === false || initialCatalog?.catalogAvailable === false);
    modelPreference.write(modelName, keepSavedEffort ? savedSelection.reasoningEffort : initialThinking?.level, selectionProviderId);
  }

  const listeners = new Set();
  const redactors = new Set();
  const redact = value => [...redactors].reduce((text, clean) => clean(text), String(value || ''));
  const waiters = new Set();
  const recoveredTasks = new Map();
  const turnQueue = createTurnQueue(undefined, () => handle.captureDelivery?.());
  const preparedContext = contextWindow.resolveContextWindow(prepared.model);
  const taskGoalSupported = runtimeSpec.goalMode === 'native' && taskGoal.supported(adapterId);
  const initialTaskGoal = taskGoalSupported ? taskGoal.fromOptions(opts) : null;
  let skillReadScope = require('../access-control/resource-read-scope').create(opts.skillDirs);
  const selectedSkillRows = dirs => _skillRows(dirs, false, skillReadScope);
  const state = {
    alias, runnerRef, dispatchId, cwd, deliveryWorkspace, adapterId, displayName, taskBindings,
    accessPolicy: accessRules.normalize(initialPolicy, cwd),
    accessControl,
    pendingPermissions: [],
    accessRestorePending: Boolean(resumeNative && !opts.accessPolicy),
    nextAccessPolicy: null,
    model: prepared.model, lastExecutionModelId: executionModelId(prepared.model),
    lastExecutionProviderId: executionProviderId(prepared.model),
    localUsageObserved: prepared.model.localOnly === true,
    agentExecution: _nativeExecution(adapterId, { ...opts, modelName,
      ...(initialThinking ? { reasoningEffort: initialThinking.level } : {}) }),
    thinking: initialThinking,
    lastExecutionReasoningEffort: initialThinking?.level || '',
    title: require('../conversation/automatic-title').resolve(opts.sessionTitle), intent: String(opts.intent || ''), goal: String(opts.goal || ''),
    acceptance: String(opts.acceptance || ''), maxSteps: initialTaskGoal?.maxSteps ?? Number(opts.maxSteps || 0),
    budgetMinutes: initialTaskGoal?.budgetMinutes ?? Number(opts.budgetMinutes || 0),
    goalVisible: String(opts.intent || '') === 'goal', goalPaused: false, goalLimit: null,
    taskGoalContract: initialTaskGoal, taskGoal: null, pendingTaskGoalControl: '',
    selectedSkills: Array.isArray(opts.skillDirs) ? opts.skillDirs.slice() : [],
    capabilityIds: Array.isArray(opts.capabilityIds) ? opts.capabilityIds.slice() : [],
    status: 'idle', statusText: resumeNative ? '正在接回 ' + displayName + ' 会话…' : '',
    messages: [], tools: [], usage: null, contextUsage: null,
    activePluginIds: _pluginIds(opts.activePluginIds),
    contextWindow: preparedContext.contextWindow,
    contextWindowKnown: preparedContext.contextWindowKnown,
    contextWindowEstimated: preparedContext.contextWindowEstimated,
    contextWindowSource: preparedContext.contextWindowSource,
    completion: null,
    runtimeError: '',
    protocolIssue: null,
    seq: 0, step: 0, round: 1, startedAt: 0, submittedAt: 0, executionStartedAt: null, startupWaitSince: 0,
    updatedAt: Date.now(), lastActivityAt: 0,
    started: resumeNative, dispatchReady: resumeNative,
    cancelRequested: false, manualStopRequested: false, stopSent: false,
    queuePosition: 0, queueClass: '', turnSerial: 0,
    disposed: false, polling: false, preparingPlugins: false, timer: null, turnQueue,
    reconnectSince: 0, reconnectAttempts: 0, fileChanges: null,
    recoveryRequired: false, terminalConfirmed: false, recoveryAttempts: 0,
    initialSession: initialSession || null,
  };
  function turnConfig(toolsRequired = false) {
    const level = state.agentExecution?.reasoningEffort;
    const model = runtimeSpec.managedReasoning || state.model.vendorAccount ? { ...state.model, thinkingLevel: level } : state.model;
    return _runnerConfig(model, adapterId, state.capabilityIds, toolsRequired);
  }
  const transferCloseToken = {};
  let transferClosePending = false;

  state.modelSelection = selectionModule.create({
    name: modelName, model: prepared.model, providerId: selectionProviderId,
    generation: accountModel ? undefined : models.generation,
    async resolve(name, providerId) {
      if (name.startsWith(modelChoice.VENDOR_PREFIX)) return resolveVendor(name, providerId);
      if (!accountModel) return models.fetchModel(identity, name, undefined, undefined, false, adapterId,
        { app, allowLocal: true, providerId });
      if (adapterId !== 'codex') return { ok: false };
      const catalog = await accountCatalog(true);
      const row = name ? catalog.models?.find(model => model.id === name) : catalog.models?.[0];
      if (row) return { ok: true, model: { id: row.id, label: row.label || row.id } };
      if (!name && catalog.nativeDefaultAvailable) return { ok: true, model: { id: '', label: 'Codex 默认' } };
      return { ok: false };
    },
    persist: (name, providerId, model) => {
      if (state.disposed) throw Error('会话已关闭');
      const next = thinkingFor(name, state.thinking?.level, model);
      modelPreference.write(name, next?.level, providerId);
      selectedThinkingModel = model;
      state.thinking = next;
    },
    changed: () => emit('model-selection'),
    apply(next, name) {
      state.contextUsage = null;
      state.model = next; handle.model = next.id;
      state.localUsageObserved ||= next.localOnly === true;
      const resolved = contextWindow.resolveContextWindow(next);
      state.contextWindow = resolved.contextWindow;
      state.contextWindowKnown = resolved.contextWindowKnown;
      state.contextWindowEstimated = resolved.contextWindowEstimated;
      state.contextWindowSource = resolved.contextWindowSource;
      state.agentExecution = _nativeExecution(adapterId, { ...opts, modelName: name,
        reasoningEffort: state.agentExecution?.reasoningEffort || '' });
    },
  });

  const taskMessages = require('../conversation/task-message-stream.cjs').create(state,
    row => taskJournal.append(state.seq, row));
  let pendingAppDraft = null;
  async function restoreTaskOutput(through) {
    await taskJournal.restore(through, row => {
      if (row.kind === 'plugin-selection') state.activePluginIds = _pluginIds(row.pluginIds);
      else if (row.kind === 'app-draft') {
        const checks = Array.isArray(row.checks) ? row.checks.slice(-64).filter(pair => Array.isArray(pair) &&
          typeof pair[0] === 'string' && pair[0] && pair[0].length <= 4096 &&
          typeof pair[1] === 'string' && /^[a-f0-9]{64}$/.test(pair[1])) : [];
        pendingAppDraft = row.required === true || checks.length ? { ...row, checks } : null;
      }
      else if (row.kind === 'tool') chatEvents.apply(state, row.event);
      else if (row.kind === 'message') state.messages.push(taskOutputJournal.message(row));
    });
  }
  await restoreTaskOutput(0);

  let generationGateActive = 0;
  let pausedPreparation = null, builderGoal = null;
  const resumedUser = Symbol('already displayed goal request');
  function emit(kind, detail) {
    if (generationGateActive && kind === 'settled') kind = 'changed';
    state.updatedAt = Date.now();
    const snap = _snapshot(state);
    listeners.forEach((listener) => {
      try { listener({ kind, ...(detail || {}) }, snap); } catch (error) { /* isolated observer */ }
    });
  }

  let activeFileJournal = null, completedOutputJournal = null;
  function scanJournal() {
    return completedOutputJournal && completedOutputJournal.startedAt === state.startedAt && completedOutputJournal.changes === outputChanges()
      ? completedOutputJournal.changes : null;
  }
  async function beginFileJournal(turnId) {
    completedOutputJournal = null;
    const journal = { turnId: String(turnId || ''), before: null };
    activeFileJournal = journal;
    state.artifactCaptureWarning = '';
    if (deliveryWorkspace) state.deliveryFileChanges = null;
    [journal.before, journal.draftBefore] = await Promise.all([
      fileChangeJournal.snapshot(cwd, journalOptions).catch(() => null),
      deliveryWorkspaces.deliverySnapshot(cwd, deliveryWorkspace, fileChangeJournal.snapshot),
    ]);
  }
  async function finishFileJournal() {
    const journal = activeFileJournal;
    if (!journal) return;
    if (!generationGateActive) activeFileJournal = null;
    try {
      const after = await fileChangeJournal.snapshot(cwd, journalOptions);
      state.fileChanges = journal.before
        ? fileChangeJournal.compare(journal.before, after, { turnId: journal.turnId })
        : { schemaVersion: fileChangeJournal.SCHEMA_VERSION, turnId: journal.turnId,
          capturedAt: Date.now(), truncated: true, files: [],
          stats: { created: 0, modified: 0, deleted: 0, renamed: 0, total: 0 } };
    } catch (_) {
      state.fileChanges = { schemaVersion: fileChangeJournal.SCHEMA_VERSION, turnId: journal.turnId,
        capturedAt: Date.now(), truncated: true, files: [],
        stats: { created: 0, modified: 0, deleted: 0, renamed: 0, total: 0 } };
    }
    if (deliveryWorkspace) {
      const after = await deliveryWorkspaces.deliverySnapshot(cwd, deliveryWorkspace, fileChangeJournal.snapshot);
      state.deliveryFileChanges = deliveryWorkspaces.changes(journal.draftBefore, after, journal.turnId);
    }
  }

  function settle(result) {
    for (const waiter of waiters) waiter(result);
    waiters.clear();
    if (state.status === 'idle' && turnQueue.size()) queueMicrotask(drainTurns);
  }

  function fail(reason, preserveQueue = false, outcome = {}) {
    messageStream.finish();
    state.turnEndedAt = Date.now();
    state.status = 'unreachable';
    state.statusText = _text(redact(reason), 1000) || displayName + ' 执行失败';
    state.completion = { reason: 'error', error: state.statusText };
    if (preserveQueue) {
      state.recoveryPause = Boolean(state.recoveryRequired);
      turnQueue.pause(RECOVERY_PAUSE_REASON);
    }
    emit('failed', { reason: state.statusText });
    const result = { ok: false, reason: state.statusText, ...outcome };
    void finishFileJournal();
    settle(result);
    if (!preserveQueue && !state.queueImmediate?.blocked()) turnQueue.clear(result);
  }

  function reconnect(error) {
    const now = Date.now();
    state.recoveryRequired = true;
    state.terminalConfirmed = false;
    state.reconnectSince = state.reconnectSince || now;
    state.reconnectAttempts += 1;
    const processStopped = error?.code === 'RUNNER_NOT_RUNNING' || error?.code === 'RUNNER_PROCESS_EXITED';
    if (processStopped || submissionFailed || now - state.reconnectSince >= RECONNECT_GRACE_MS) {
      if (state.status !== 'unreachable') {
        const reason = processStopped ? '本机执行进程已停止，请核实本轮状态'
          : '暂时无法确认本机执行状态。' + _text(error?.message || error, 900);
        fail(reason, true);
      }
      scheduleRecovery();
      return;
    }
    // job.session reads the desktop child over stdio. A delayed observation says
    // nothing about network connectivity or the state of the running command.
    if (state.reconnectAttempts === 1) emit('changed');
    const delay = Math.min(RECONNECT_MAX_DELAY_MS,
      250 * Math.pow(2, Math.min(5, state.reconnectAttempts - 1)));
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(poll, delay);
  }

  const messageStream = require('./runner-messages').create(state, redact);
  let harnessDiagnostic = null;
  const toolsByCall = new Map();
  let legacyToolTurn = 0;
  function toolCallKey(item) {
    if (!item.callId) return '';
    const round = item.round || item._round;
    return JSON.stringify([round ? String(round) : 'legacy:' + legacyToolTurn,
      String(item.seg || 1), item.admissionKey || '', String(item.callId)]);
  }
  let pendingUserEcho = null;
  let lastConfirmedAdmissionKey = '';

  function bindUserEcho(key, options) {
    const row = turnQueue.active()?.runnerUserMessage;
    pendingUserEcho = row && options.recordUser !== false ? { key, previousKey: lastConfirmedAdmissionKey, row } : null;
  }

  function acknowledgeUserEcho(item, text) {
    if (!pendingUserEcho) return false;
    const { key, previousKey, row } = pendingUserEcho;
    const sentAt = messageTime.epoch(item.sentAt);
    const id = String(item.submissionId || '').slice(0, 128);
    if (id && row.submissionId && id !== row.submissionId) return false;
    if (sentAt && sentAt !== row.sentAt) return false;
    if (item.admissionKey !== key && !(id && id === row.submissionId)) {
      // Older Runners omit the key or stamp a comment before advancing the
      // admission. Require the original timestamp for a previous-key echo.
      if (item.admissionKey && (item.admissionKey !== previousKey || !sentAt)) return false;
      if (_text(row.text, 50000) !== text) return false;
    }
    pendingUserEcho = null;
    lastConfirmedAdmissionKey = key;
    row.runnerPersisted = true;
    if (id && !row.submissionId) row.submissionId = id;
    return true;
  }

  function appendItem(item) {
    const kind = String(item.kind || '');
    if (kind === 'user' || kind === 'turn-end') legacyToolTurn++;
    const eventAt = _eventAt(item);
    state.lastActivityAt = Math.max(Number(state.lastActivityAt || 0), eventAt);
    const rawText = redact(_text(item.full || item.text, 50000));
    if (messageStream.apply(item, redact(String(item.full || item.text || '').slice(0, 50000)))) return;
    const inspected = kind === 'say'
      ? protocolGuard.inspect(_assistantText(rawText), { final: true }) : null;
    const text = inspected ? inspected.text : rawText;
    if (kind === 'step') {
      state.step += 1;
      state.statusText = text || displayName + ' 正在继续处理…';
      return;
    }
    if (kind === 'say') {
      const fatal = _fatalHarnessText(text);
      if (fatal) {
        harnessDiagnostic = { reason: fatal, from: state.messages.length };
        state.statusText = fatal;
        return;
      }
      if (text) {
        state.messages.push({ role: 'assistant', ...agentSource.fields({ agentId: adapterId }), blocks: [{ kind: 'text', text }], done: true,
          completedAt: messageTime.epoch(item.completedAt) || messageTime.epoch(item.at) });
      }
      if (inspected && inspected.detected) {
        const reason = protocolGuard.reason();
        state.protocolIssue = {
          code: inspected.code,
          bytes: Number(inspected.bytes || 0),
          parameters: Number(inspected.parameters || 0),
        };
        state.statusText = reason;
        if (state.goalVisible) {
          state.goalPaused = true;
          state.goalLimit = {
            kind: 'protocol', reason,
            used: state.protocolIssue.parameters, limit: 1, unit: '次恢复',
          };
          state.cancelRequested = true;
        } else {
          state.runtimeError = reason;
        }
        requestStop();
        return;
      }
      if (!text) return;
      state.statusText = '';
      return;
    }
    if (kind === 'user') {
      if (!rawText) return;
      // The journal is replayed at its native cursor. Only the matching echo
      // can follow a pause recorded before Runner published that user event.
      if (!item.submissionId || pendingAppDraft?.submissionId !== item.submissionId) pendingAppDraft = null;
      // Restore the first user title before publishing the resumed history.
      state.title = state.title || require('../pi-session/history-state').messageTitle({ messages: [{ role: 'user', text: rawText }] });
      messageStream.finish();
      state.startedAt = Math.max(state.startedAt || 0, eventAt);
      state.turnEndedAt = 0;
      if (acknowledgeUserEcho(item, rawText)) return;
      const plugins = publicPluginBadges(item.plugins);
      // New user events record the effective selection, including an explicit
      // empty selection. Replaying only nonempty badges would undo a clear.
      if (Array.isArray(item.plugins)) state.activePluginIds = _pluginIds(plugins);
      state.messages.push({ role: 'user', text: rawText,
        sentAt: messageTime.epoch(item.sentAt) || messageTime.epoch(item.at), attachments: Array.isArray(item.attachments) ? item.attachments : [],
        ...(item.submissionId ? { submissionId: String(item.submissionId).slice(0, 128) } : {}),
        plugins, runnerPersisted: true });
      return;
    }
    if (kind === 'do') {
      const preparing = messageStream.takePreparation(item);
      const tool = { ...agentSource.fields({ agentId: adapterId }),
        id: preparing?.id || 'runner-' + String(item.seq || state.seq + 1),
        name: String(item.tool || 'command'),
        callId: String(item.callId || ''), toolKind: String(item.toolKind || '').slice(0, 40),
        args: messageStream.argumentsOf(item, text), partial: '', result: '', isError: false,
        state: 'running', after: Math.max(0, state.messages.length - 1),
        startedAt: eventAt, lastProgressAt: eventAt,
      };
      state.tools.push(tool);
      const call = toolCallKey(item);
      if (call) toolsByCall.set(call, tool);
      return;
    }
    if (kind === 'out') {
      messageStream.takePreparation(item);
      const call = toolCallKey(item);
      // The first ACP notification can end a tool before its result arrives.
      // Associate later receipts with the original call, even across polls.
      const current = call ? toolsByCall.get(call) : state.tools.findLast(tool => tool.state === 'running');
      const cancelled = item.state === 'cancelled' && ['access-change', 'output-limit', 'model-error'].includes(item.cancelReason) && item.isError === false;
      const isError = !cancelled && (typeof item.isError === 'boolean' ? item.isError
        : /error|stderr|\u9519\u8bef/i.test(String(item.tool || '')));
      const resultState = cancelled ? 'cancelled' : isError ? 'error' : 'done';
      const result = isError ? require('../access-control/errors').message(text) : text;
      if (current) {
        if (current.state === 'cancelled' && !cancelled && current.cancelReason !== 'model-error') return;
        if (result || !current.result) current.result = result;
        current.isError = isError;
        current.state = resultState;
        if (cancelled) current.cancelReason = item.cancelReason;
        else delete current.cancelReason;
        current.lastProgressAt = eventAt;
        current.endedAt = eventAt;
      } else if (text) {
        state.tools.push({ ...agentSource.fields({ agentId: adapterId }),
          id: 'runner-' + String(item.seq || state.seq + 1),
          name: String(item.tool || (isError ? 'error' : 'output')),
          args: {}, partial: '', result, isError,
          state: resultState, ...(cancelled ? { cancelReason: item.cancelReason } : {}),
          after: Math.max(0, state.messages.length - 1),
          startedAt: eventAt, lastProgressAt: eventAt, endedAt: eventAt,
        });
      }
    }
  }

  function releaseManualStop() {
    if (!state.manualStopRequested || state.disposed) return false;
    state.stopAwaitingTerminal = false;
    state.manualStopRequested = false;
    state.cancelRequested = false;
    turnQueue.resume();
    emit('stop-acknowledged');
    queueMicrotask(drainTurns);
    return true;
  }
  function finishGoalStop() {
    if (!state.goalStopAwaitingTerminal || !state.terminalConfirmed || state.stopPending || state.pendingTaskGoalControl) return false;
    state.goalStopAwaitingTerminal = false;
    state.stopAwaitingTerminal = false;
    state.recoveryRequired = false;
    submissionFailed = false;
    state.cancelRequested = Boolean(state.goalPaused);
    if (!state.goalPaused) queueMicrotask(drainTurns);
    emit('goal-stop-confirmed');
    return true;
  }
  function requestStop(goalControl) {
    if (!taskGoalSupported) goalControl = undefined;
    if (['pause', 'disable'].includes(goalControl)) {
      if (!state.started) return true;
      state.pendingTaskGoalControl = goalControl;
      state.goalStopAwaitingTerminal = true;
      state.stopAwaitingTerminal = true;
      state.recoveryRequired = true;
      state.terminalConfirmed = false;
      if (!state.stopPending) state.stopSent = false;
    }
    // A follow-up shares the previous turn's ref. Stopping by ref before its
    // admission is confirmed can stop the old turn and leave the new one running.
    if (state.turnSubmissionPending || state.stopAwaitingTerminal && state.unconfirmedAdmissionKey ||
        state.pluginGenerationPreparing || state.preparingPlugins || !state.started ||
        !state.dispatchReady || state.stopSent || state.stopPending) return false;
    state.stopSent = true;
    state.stopPending = true;
    if (state.stopAwaitingTerminal) state.recoveryRequired = true;
    state.pendingPermissions = [];
    const generation = submissionGeneration, stop = {}, control = state.pendingTaskGoalControl;
    stopRequest = stop;
    runtime.rpc('job.stop', { ref: state.runnerRef, ...(control ? { taskGoalControl: control } : {}) }, 15000).then((reply) => {
      if (state.disposed || generation !== submissionGeneration || stopRequest !== stop) return;
      const data = reply && reply.data || {};
      if (!reply || reply.ok === false || data.ok === false) {
        if (reply && (reply.ok === false || data.ok === false) && !reply.uncertain && !data.uncertain)
          state.stopPending = false;
        throw new Error(String(reply && reply.error || data.error || '停止没有得到执行机确认'));
      }
      state.stopPending = false;
      stopRequest = null;
      if (state.pendingTaskGoalControl === control) state.pendingTaskGoalControl = '';
      if (state.pendingTaskGoalControl) {
        state.stopSent = false;
        requestStop();
        return;
      }
      if (data.taskGoal) {
        taskGoal.observe(state, data.taskGoal, true);
        if (state.goalPaused) state.statusText = state.goalLimit.reason;
        emit('goal-changed');
      }
      if (state.goalStopAwaitingTerminal) {
        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          // A pre-stop poll must retire before the terminal-only read. Merely
          // joining it would lose the confirmation when its cancelled result
          // is discarded, leaving a paused goal permanently fenced.
          Promise.resolve(state.polling ? pollFinished : undefined).then(() => {
            if (!state.disposed && generation === submissionGeneration && state.goalStopAwaitingTerminal) void poll(true);
          });
        }, 0);
        return;
      }
      if (state.stopAwaitingTerminal && state.terminalConfirmed) {
        state.recoveryRequired = false;
        submissionFailed = false;
        releaseManualStop();
      } else if (state.stopAwaitingTerminal) scheduleRecovery();
      else releaseManualStop();
    }).catch((error) => {
      if (state.disposed || generation !== submissionGeneration || stopRequest !== stop) return;
      stopRequest = null;
      state.stopSent = false;
      if (control) {
        state.statusText = '目标控制尚未得到执行机确认，请重试';
        state.goalVisible = true;
        state.intent = 'goal';
        state.goalPaused = true;
        state.goalLimit = { kind: 'task-goal', reason: state.statusText, canContinue: false };
        if (state.taskGoal) state.taskGoal = { ...state.taskGoal, status: 'paused', reason: state.statusText };
        emit('goal-control-unconfirmed');
        scheduleRecovery();
      }
      if (!state.manualStopRequested || state.disposed) return;
      if (state.stopAwaitingTerminal && state.terminalConfirmed && !state.stopPending) {
        state.recoveryRequired = false;
        submissionFailed = false;
        releaseManualStop();
        return;
      }
      state.statusText = '停止尚未确认，请重试';
      turnQueue.pause(state.statusText);
      emit('stop-unconfirmed', { reason: String(error && error.message || error) });
      if (state.stopAwaitingTerminal) scheduleRecovery();
    });
    return true;
  }
  // Keep incomplete history private: publishing an old page would lock the
  // UI's monotonic turn clock to an earlier user turn before replay catches up.
  let historyItems = [], historySince = null, submissionGeneration = 0, submissionFailed = false;
  let observationCancellation = 0, recoveryCheck = null, pollFinished = null, stopRequest = null;
  let sameDispatchConnection = null;
  let skillSelectionFailure = null;
  function invalidateObservation() {
    submissionGeneration++;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    return submissionGeneration;
  }
  function beginSubmission() {
    const turn = turnQueue.active();
    if (turn) {
      turn.nativeSubmissionStarted = true;
      if (turn.runnerUserMessage) delete turn.runnerUserMessage.runnerPreparing;
    }
    // A stopped snapshot belongs to the old native turn until this admission
    // is acknowledged. Invalidate both its refresh timer and in-flight reads.
    submissionFailed = false;
    state.recoveryRequired = true;
    state.terminalConfirmed = false;
    state.recoveryAttempts = 0;
    state.turnSubmissionPending = true;
    return invalidateObservation();
  }
  function scheduleRecovery() {
    if (state.disposed || state.cancelRequested && !state.stopAwaitingTerminal || !state.recoveryRequired || state.recoveryAttempts >= RECOVERY_MAX_ATTEMPTS) return;
    const generation = submissionGeneration, cancellation = observationCancellation;
    clearTimeout(state.timer);
    // Recovery only reads the original reference. Exhaustion leaves explicit verification available.
    state.timer = setTimeout(() => {
      if (generation !== submissionGeneration || cancellation !== observationCancellation ||
          state.disposed || !state.recoveryRequired || state.cancelRequested && !state.stopAwaitingTerminal) return;
      state.recoveryAttempts++;
      void poll(true);
    }, RECOVERY_POLL_MS);
  }
  function recoveryReceipt(data) {
    if (!OBSERVED_STATES.has(data.status) || data.ref && String(data.ref) !== state.runnerRef) return false;
    const key = state.unconfirmedAdmissionKey;
    if (key?.startsWith('comment:')) return data.admissionKey === key;
    return data.ref === state.runnerRef || key && data.admissionKey === key || !key && state.dispatchReady;
  }
  async function poll(readOnly = false) {
    if (state.polling) return pollFinished;
    const stopOnly = readOnly && state.stopAwaitingTerminal && (state.manualStopRequested || state.goalStopAwaitingTerminal);
    const unavailable = () => state.disposed || state.cancelRequested && !stopOnly;
    if (unavailable() || !state.started || state.pluginGenerationPreparing || state.preparingPlugins || state.turnSubmissionPending || submissionFailed && !state.recoveryRequired ||
      (turnQueue.active() && turnQueue.active().options.controlled)) return;
    state.polling = true;
    let finishPoll;
    pollFinished = new Promise(resolve => { finishPoll = resolve; });
    const cancellation = observationCancellation;
    const accessGeneration = state.accessChangeGeneration || 0;
    const turnGeneration = submissionGeneration;
    const stalePoll = () => {
      if (cancellation === observationCancellation && turnGeneration === submissionGeneration && accessGeneration === (state.accessChangeGeneration || 0)) return false;
      if (!state.disposed && !state.cancelRequested && !state.pluginGenerationPreparing && !state.preparingPlugins && !state.turnSubmissionPending && !submissionFailed)
        state.timer = setTimeout(poll, 0);
      return true;
    };
    try {
      const firstResume = state.initialSession;
      state.initialSession = null;
      const verifyAbsent = stopOnly && state.manualStopRequested && !state.dispatchReady &&
        !state.stopPending && !state.pendingTaskGoalControl && sameDispatchConnection?.();
      const reply = firstResume || await runtime.rpc('job.session', {
        ref: state.runnerRef, since: historySince ?? state.seq, limit: 500,
        ...(verifyAbsent ? { historyRead: true } : {}),
      }, 15000);
      if (unavailable() || stalePoll()) return;
      const data = reply && reply.data || {};
      if (typeof data.activeExecutionSelection?.modelName === 'string')
        state.lastExecutionModelId = restoredModelName(adapterId, data.activeExecutionSelection);
      if (typeof data.activeExecutionSelection?.providerId === 'string') state.lastExecutionProviderId = data.activeExecutionSelection.providerId;
      if (typeof data.activeExecutionSelection?.reasoningEffort === 'string') state.lastExecutionReasoningEffort = data.activeExecutionSelection.reasoningEffort;
      if (!reply || reply.ok === false || data.ok === false) {
        if (verifyAbsent) {
          const admission = require('./runner-dispatch-absence.cjs');
          if (admission.missingArchive(reply, state.runnerRef) &&
              await admission.confirmedAbsent(runtime, state.runnerRef, sameDispatchConnection)) {
            if (unavailable() || stalePoll() || !sameDispatchConnection?.()) return;
            state.started = false;
            state.recoveryRequired = false;
            state.terminalConfirmed = true;
            state.unconfirmedAdmissionKey = '';
            submissionFailed = false;
            sameDispatchConnection = null;
            releaseManualStop();
            return;
          }
        }
        throw new Error(String(reply && reply.error || data.error || '读不到 ' + displayName + ' 会话'));
      }
      if (state.recoveryRequired && !recoveryReceipt(data) || data.ref && String(data.ref) !== state.runnerRef)
        throw Error('尚未确认原会话的执行状态，请稍后再次核实');
      if (stopOnly) {
        // A cancelled unknown admission may be observed and stopped, never replayed or rendered.
        state.dispatchReady = true;
        state.unconfirmedAdmissionKey = '';
        state.terminalConfirmed = TERMINAL_STATES.has(data.status);
        if (state.terminalConfirmed) {
          historyItems = []; historySince = null;
          if (taskGoalSupported) taskGoal.observe(state, data.taskGoal, true);
          state.status = state.goalPaused ? 'idle' : 'aborted';
          state.statusText = state.goalLimit?.reason || '已停止';
          // A late same-reference stop can affect a new turn until its own receipt settles.
          state.recoveryRequired = Boolean(state.stopPending || state.pendingTaskGoalControl);
          if (state.recoveryRequired) { emit('changed'); scheduleRecovery(); }
          else { submissionFailed = false; finishGoalStop(); releaseManualStop(); }
        } else {
          state.recoveryRequired = true;
          state.statusText = '正在核实本轮停止状态…';
          requestStop();
          scheduleRecovery();
          emit('changed');
        }
        return;
      }
      if (data.admissionKey) lastConfirmedAdmissionKey = data.admissionKey;
      const previousFailure = state.recoveryRequired && state.status === 'unreachable' ? state.statusText : '';
      // A running admission can still be preparing the native process. Only
      // the executor's timestamp starts model execution and its visible clock.
      state.executionStartedAt = _executionTime(data.executionStartedAt) ?? (data.status === 'queued' ? 0 : null);
      const acceptedAt = _executionTime(data.queueAcceptedAt);
      if (acceptedAt) state.submittedAt = acceptedAt;
      if (data.status === 'queued') state.startupWaitSince = 0;
      else if (state.executionStartedAt === 0 && data.status === 'running') {
        // Admission timestamps belong to the current operation. Old Runner
        // histories may also carry a firstStarted from a previous round.
        state.startupWaitSince = _executionTime(data.startupWaitSince) ||
          _executionTime(data.started) || state.startupWaitSince ||
          (state.status === 'queued' ? Date.now() : 0);
      }
      if (state.executionStartedAt > 0) void turnQueue.markStarted();
      if (data.authorizationRequired && !readOnly && !state.model.unavailable) {
        const authorization = await runtime.rpc('job.authorize', {
          ref: state.runnerRef,
          cfg: { ...turnConfig(), ...(state.accessPolicy ? { accessPolicy: state.accessPolicy } : {}) },
        }, 15000);
        const authorized = authorization && authorization.data || {};
        if (!authorization || authorization.ok === false || authorized.ok === false) {
          throw new Error(String(authorization && authorization.error || authorized.error ||
            '执行机没有恢复本轮模型授权'));
        }
      }
      if (unavailable() || stalePoll()) return;
      const cursor = historySince ?? state.seq;
      const page = (Array.isArray(data.items) ? data.items : [])
        .filter(item => Number(item.seq || 0) > cursor)
        .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
      const pageEnd = page.length ? Number(page.at(-1).seq) : cursor;
      if (Number(data.seq || 0) > pageEnd) {
        historyItems.push(...page);
        historySince = pageEnd;
        state.timer = setTimeout(() => poll(readOnly), page.length ? 0 : POLL_MS);
        return;
      }
      const items = historyItems.concat(page);
      if (!outputSinceRestored) {
        outputSinceRestored = true;
        const starts = [Number(data.firstStarted || 0) * 1000,
          ...items.filter(item => item.kind === 'user').map(item => messageTime.epoch(item.at))]
          .filter(value => Number.isFinite(value) && value > 0);
        // Restore the whole conversation, not only its latest turn. Prefer
        // archived provenance so unrelated old inputs do not fill the scan cap.
        if (starts.length) outputSince = Math.min(...starts);
      }
      historyItems = []; historySince = null;
      for (const item of items) {
        if (Number(item.seq || 0) <= state.seq) continue;
        await restoreTaskOutput(Number(item.seq) - 1);
        if (state.disposed) return;
        state.seq = Number(item.seq || state.seq);
        appendItem(item);
      }
      await restoreTaskOutput(state.seq);
      state.round = Number(data.round || state.round || 1);
      state.usage = data.usage && typeof data.usage === 'object' ? { ...data.usage } : state.usage;
      if (Array.isArray(data.usageReceipts)) state.usageReceipts = data.usageReceipts;
      if (data.tokens && typeof data.tokens === 'object') {
        const tokens = data.tokens;
        const fields = Object.keys(tokens).length;
        // Older Runners seeded these three zeros before receiving any usage.
        const unmeasured = fields === 3 && tokens.input === 0 && tokens.output === 0 && tokens.total === 0;
        if (!unmeasured) state.contextUsage = fields ? { ...tokens } : null;
      }
      if (Number(data.ctxWindow) > 0) {
        state.contextWindow = Number(data.ctxWindow);
        state.contextWindowKnown = Object.prototype.hasOwnProperty.call(data, 'ctxWindowKnown')
          ? Boolean(data.ctxWindowKnown) : true;
        if (Object.prototype.hasOwnProperty.call(data, 'ctxWindowEstimated')) {
          state.contextWindowEstimated = Boolean(data.ctxWindowEstimated);
        }
        if (data.ctxWindowSource) state.contextWindowSource = String(data.ctxWindowSource);
        else if (!state.contextWindowSource) state.contextWindowSource = 'runtime';
      }
      state.startedAt = state.startedAt || Math.round(Number(data.started || data.firstStarted || 0) * 1000) || Date.now();
      if (data.accessControl?.schema === 'soduwork.access-policy/v1') state.accessControl = data.accessControl;
      const restoringAccess = state.accessRestorePending;
      let restoredChoice = null;
      if (restoringAccess) {
        const rules = require('../access-control/policy');
        const restored = rules.restoreState(data.accessPolicy?.schema ? data.accessPolicy : null,
          data.nextAccessPolicy?.schema ? data.nextAccessPolicy : null, cwd);
        restoredChoice = restored.nextAccessPolicy || (restored.accessPolicy?.revision > (data.accessPolicy?.revision || 0) ? restored.accessPolicy : null);
        const immediateRestore = state.accessControl?.changeTakesEffect === 'current-turn';
        if (!readOnly && restoredChoice && state.accessControl?.canChangeDuringSession &&
            (immediateRestore || restoredChoice.revision !== data.nextAccessPolicy?.revision || restoredChoice.mode !== data.nextAccessPolicy?.mode)) {
          const current = data.nextAccessPolicy?.schema ? data.nextAccessPolicy : data.accessPolicy;
          const expectedRevision = current?.revision || 0;
          if (immediateRestore) restoredChoice = rules.next(restoredChoice.mode, cwd, current, expectedRevision);
          const saved = await runtime.rpc('job.access', { ref: state.runnerRef, accessPolicy: restoredChoice,
            expectedRevision, applyDuringTurn: immediateRestore }, immediateRestore ? 75000 : 15000);
          if (state.disposed || state.cancelRequested || stalePoll()) return;
          if (!saved?.ok || !saved.data?.ok) throw Error(saved?.error || saved?.data?.error || '无法恢复会话权限，请重试');
          if (immediateRestore) {
            if (saved.data.effective !== 'current-turn' || saved.data.accessPolicy?.revision !== restoredChoice.revision || saved.data.accessPolicy?.mode !== restoredChoice.mode) throw Error('执行机尚未确认恢复的权限');
            Object.assign(data, saved.data);
            restoredChoice = null;
          }
        }
      }
      if (data.accessPolicy?.schema) {
        const rules = require('../access-control/policy');
        const observed = rules.normalize(data.accessPolicy, cwd);
        // Old poll replies cannot undo the revision prepared for the next turn.
        if (!state.accessPolicy || observed.revision >= state.accessPolicy.revision) state.accessPolicy = observed;
      }
      if (data.nextAccessPolicy?.schema) {
        const rules = require('../access-control/policy');
        const pending = restoringAccess ? rules.restore(data.nextAccessPolicy, cwd) : rules.normalize(data.nextAccessPolicy, cwd);
        if (pending.revision > (state.accessPolicy?.revision || 0) && pending.revision >= (state.nextAccessPolicy?.revision || 0)) state.nextAccessPolicy = pending;
      }
      if (!data.nextAccessPolicy?.schema && !state.accessChangePending &&
          state.accessControl?.changeTakesEffect === 'current-turn' &&
          Object.prototype.hasOwnProperty.call(data, 'nextAccessPolicy')) state.nextAccessPolicy = null;
      if (restoredChoice) state.nextAccessPolicy = restoredChoice;
      if (state.nextAccessPolicy && state.accessPolicy?.revision >= state.nextAccessPolicy.revision) state.nextAccessPolicy = null;
      state.accessRestorePending = false;
      state.appliedAccessPolicy = data.appliedAccessPolicy || state.appliedAccessPolicy;
      state.pendingPermissions = Array.isArray(data.pendingPermissions) ? data.pendingPermissions : [];
      if (!readOnly && !state.accessChangePending && !state.nextAccessPolicy && savedGrants.size) {
        // A restarted Runner has lost its in-memory set. Restore an exact pending operation once
        // through its normal decision boundary, which checks the current policy and request again.
        for (const row of state.pendingPermissions.slice()) {
          if (unavailable() || stalePoll() || !savedGrants.has(grantKey(row)) || revoking.has(grantKey(row)) || !grantStore?.current()) continue;
          const restored = await permissionRpc({ ref: runnerRef, requestId: row.requestId,
            policyRevision: row.policyRevision, decision: 'session' });
          if (unavailable() || stalePoll()) return;
          if (restored?.ok && restored.data?.ok)
            state.pendingPermissions = state.pendingPermissions.filter(item => item.requestId !== row.requestId);
        }
      }
      state.status = state.pendingPermissions.length ? 'waiting-user' : data.status === 'waiting-permission' ? 'streaming' : _status(data.status);
      const observedGoal = taskGoalSupported
        ? taskGoal.observe(state, data.taskGoal, TERMINAL_STATES.has(data.status)) : null;
      state.queuePosition = Math.max(0, Number(data.queuePosition || 0));
      state.queueClass = String(data.queueClass || state.queueClass || '');
      // local_stream persists the human stop reason in `error` even after a
      // successful job.stop. Its stopped terminal is cancellation, not a
      // model failure; execution-policy violations remain explicitly failed.
      const toolCleanupStopped = adapterId === 'kimi' && data.status === 'stopped' &&
        data.failureKind === 'tool_cleanup_deadline' && data.error === TOOL_CLEANUP_STOPPED;
      const stopped = state.status === 'aborted' && (!data.failureKind || toolCleanupStopped);
      const goalPaused = state.goalPaused && observedGoal && (!data.error || data.failureKind === 'task_goal');
      if (harnessDiagnostic && ['done', 'completed'].includes(data.status) && !data.error && !data.failureKind &&
          answeredAfterDiagnostic(state.messages, harnessDiagnostic.from, messageStream)) {
        if (state.statusText === harnessDiagnostic.reason) state.statusText = '';
        harnessDiagnostic = null;
      }
      if (goalPaused) {
        state.status = 'idle';
        state.runtimeError = '';
        harnessDiagnostic = null;
        state.statusText = state.goalLimit.reason;
      } else if (data.error && !stopped) {
        const rejected = rejectedAccountModel(adapterId, data);
        if (rejected !== null) {
          rejectedModels.add(rejected);
          nativeDefaultAvailable = false;
          state.runtimeError = ACCOUNT_MODEL_UNAVAILABLE;
        } else state.runtimeError = _text(redact(require('../access-control/errors').message(data.error)), 1000);
        state.status = 'unreachable';
        state.statusText = state.runtimeError;
        state.completion = { reason: 'error', error: state.statusText,
          ...(data.failureKind === 'execution_incomplete' && data.status === 'failed' ? { incompleteReason: 'execution_incomplete' } : {}) };
      } else if (state.protocolIssue) {
        state.status = state.goalPaused ? 'idle' : 'unreachable';
        state.statusText = protocolGuard.reason();
      } else if (stopped) {
        if (toolCleanupStopped) {
          state.runtimeError = '';
          harnessDiagnostic = null;
          state.completion = { reason: 'cancelled' };
        }
        state.statusText = toolCleanupStopped ? TOOL_CLEANUP_STOPPED : '已停止';
      } else if (state.pendingPermissions.length) {
        state.statusText = '等待权限确认';
      } else if (state.status === 'queued') {
        state.statusText = state.queuePosition > 0
          ? '\u6392\u961f\u4e2d \u00b7 \u7b2c ' + state.queuePosition + ' \u9879'
          : '\u6392\u961f\u4e2d';
      } else if ((state.runtimeError || harnessDiagnostic) && state.status !== 'streaming') {
        state.status = 'unreachable';
        state.statusText = state.runtimeError || harnessDiagnostic.reason;
      } else if (observedGoal?.reason) {
        state.statusText = observedGoal.reason;
      }
      if (state.accessChangePending && waiters.size && state.status === 'idle') state.status = 'streaming';
      const active = state.accessChangePending || state.status === 'streaming' || state.status === 'queued' || Boolean(state.pendingPermissions.length);
      // Keep admission fenced until every history page and its native status have been applied.
      if (previousFailure && state.statusText === previousFailure && ['streaming', 'idle'].includes(state.status))
        state.statusText = '';
      state.reconnectSince = 0;
      state.reconnectAttempts = 0;
      state.recoveryRequired = false;
      state.recoveryAttempts = 0;
      state.dispatchReady = true;
      state.unconfirmedAdmissionKey = '';
      submissionFailed = false;
      state.terminalConfirmed = !active && TERMINAL_STATES.has(data.status);
      if (!active && !state.terminalConfirmed) {
        state.recoveryRequired = true;
        if (waiters.size) fail(state.statusText || '原会话执行状态尚未确认', true);
        else emit('changed');
        scheduleRecovery();
        return;
      }
      if (!active) {
        await finishFileJournal();
        if (state.disposed || state.cancelRequested || stalePoll()) return;
        if (activeFileJournal) activeFileJournal.nativeFailed = data.status === 'failed';
        messageStream.finish(messageTime.epoch(Number(data.ended || 0) * 1000));
        state.turnEndedAt = state.turnEndedAt || Math.round(Number(data.ended || 0) * 1000) || Date.now();
        // Observers receive cloned tools. Close native activity before the
        // terminal frame so shared progress and delivery components can settle.
        state.tools.forEach((tool) => { if (tool.state === 'running') tool.state = 'done'; });
        if (state.recoveryPause && !turnQueue.active() && !turnQueue.size() &&
            !state.goalPaused && !state.manualStopRequested && !state.queueImmediate.blocked() &&
            turnQueue.state().reason === RECOVERY_PAUSE_REASON) {
          turnQueue.resume();
          state.recoveryPause = false;
        }
      }
      emit(active ? 'changed' : 'settled');
      if (active) {
        state.timer = setTimeout(poll, POLL_MS);
      } else {
        const result = state.status === 'idle'
          ? { ok: true, snapshot: _snapshot(state) }
          : { ok: false, reason: state.statusText || displayName + ' 没有正常完成' };
        settle(result);
      }
    } catch (error) {
      if (!unavailable() && !stalePoll()) {
        if (stopOnly) scheduleRecovery();
        else reconnect(error);
      }
    } finally {
      state.polling = false;
      pollFinished = null;
      finishPoll();
    }
  }

  function waitForTurn() {
    return new Promise((resolve) => waiters.add(resolve));
  }

  function verifyForResume() {
    if (!recoveryCheck && !state.disposed && (!state.cancelRequested || state.stopAwaitingTerminal)) {
      const generation = submissionGeneration, cancellation = observationCancellation;
      clearTimeout(state.timer);
      state.timer = null;
      state.recoveryAttempts = 0;
      recoveryCheck = Promise.resolve().then(() => poll(true)).then(() => {
        if (state.disposed || state.cancelRequested || generation !== submissionGeneration ||
            cancellation !== observationCancellation || state.recoveryRequired || !state.terminalConfirmed) return;
        // This explicit resume owns the release; passive recovery never drains dependent work.
        turnQueue.resume();
        emit('queue-changed');
        queueMicrotask(drainTurns);
      }).finally(() => { recoveryCheck = null; });
      recoveryCheck.catch(() => {});
    }
    return { ok: false, recovering: true, reason: '原会话执行状态尚未确认，正在核实执行状态…', snapshot: _snapshot(state) };
  }

  function discardPreparingUser(row) {
    if (!row?.runnerPreparing) return;
    const index = state.messages.indexOf(row);
    if (index >= 0) state.messages.splice(index, 1);
  }
  function appendUser(text, attachments, plugins, sentAt, submissionId, preparing = true) {
    const badges = publicPluginBadges(plugins);
    if (badges.length) state.activePluginIds = _pluginIds(badges);
    const active = turnQueue.active();
    const previous = active?.options[resumedUser];
    if (previous && state.messages.includes(previous)) {
      active.runnerUserMessage = previous;
      previous.plugins = badges;
      return;
    }
    const id = String(submissionId || '').trim().slice(0, 128);
    const row = { role: 'user', text: redact(text), sentAt: messageTime.epoch(sentAt) || Date.now(),
      ...(id ? { submissionId: id } : {}),
      attachments: Array.isArray(attachments) ? attachments : [], plugins: badges,
      ...(preparing ? { runnerPreparing: true } : {}), runnerPersisted: false };
    state.messages.push(row);
    if (active) active.runnerUserMessage = row;
  }

  function turnSkills(next) {
    const skills = next[TURN_SKILLS] || selectedSkillRows(state.selectedSkills);
    const automaticSkills = !(next.skills?.length || next.plugins?.length || next.controlled || next.recordUser === false);
    return { skills, automaticSkills };
  }

  function dispatch(text, attachments, turnOptions) {
    sameDispatchConnection = null;
    const turnPolicy = state.nextAccessPolicy || state.accessPolicy;
    const next = turnOptions || {};
    const toolsRequired = Boolean(next.skills?.length || next.plugins?.length || state.intent === 'goal');
    const runnerConfig = turnConfig(toolsRequired);
    const generation = beginSubmission();
    // Only a goal explicitly configured through session options may create a
    // persistent Runner loop. Ordinary task wording must remain ordinary chat.
    const dispatchedGoal = taskGoalSupported && !next.controlled && state.taskGoalContract;
    if (dispatchedGoal) taskGoal.activate(state, dispatchedGoal);
    state.cancelRequested = false;
    state.manualStopRequested = false;
    state.stopSent = false;
    state.goalPaused = false;
    state.goalLimit = null;
    state.started = true;
    state.unconfirmedAdmissionKey = 'dispatch:' + state.runnerRef;
    bindUserEcho(state.unconfirmedAdmissionKey, next);
    state.status = 'streaming';
    state.statusText = state.intent === 'goal'
      ? displayName + ' 正在理解并开始工作…' : displayName + ' 正在理解你的问题…';
    messageStream.finish();
    state.startedAt = Date.now();
    state.submittedAt = state.startedAt;
    state.executionStartedAt = 0;
    state.startupWaitSince = state.startedAt;
    state.queuePosition = 0;
    state.turnEndedAt = 0;
    state.runtimeError = '';
    harnessDiagnostic = null;
    state.protocolIssue = null;
    state.reconnectSince = 0;
    state.reconnectAttempts = 0;
    state.completion = null;
    state.title = state.title || _title(text || state.goal, displayName + ' 工作会话');
    emit('started');
    const { skills, automaticSkills } = turnSkills(next);
    const taskContext = taskJournal.context();
    const note = [next.promptText || _conversationPrompt(text, { ...opts, intent: state.intent, accessPolicy: turnPolicy }, state.messages, state.messages.length - 1),
      agentContract.originalRequest(text, next.inputPreparation),
      ...(opts.contextPrompts || []), taskContext, _goalBrief(state), _languageContract()].filter(Boolean).join('\n\n');
    const completion = waitForTurn();
    const dispatchedModelId = executionModelId(state.model);
    const dispatchedProviderId = executionProviderId(state.model);
    const dispatchedEffort = state.agentExecution?.reasoningEffort || '';
    runtime.rpc('job.dispatch', {
      ...(deliveryWorkspace ? { deliveryWorkspaceKey: deliveryWorkspace.key } : {}),
      cli: adapterId,
      dispatchId: state.dispatchId,
      cfg: { ...runnerConfig, pluginResourceBundles: next[pluginTurn.RESOURCE_BUNDLES] || [],
        ...(adapterId === 'codex' ? { codex_reasoning_effort: dispatchedEffort } : {}),
        ...(turnPolicy ? { accessPolicy: turnPolicy } : {}) },
      task: { id: state.alias, title: state.title, note, status: 'doing',
        priority: 'normal', source: 'SoduWork \u65b0\u5efa\u4f1a\u8bdd' },
      ctx: {
        ...(turnPolicy ? { accessPolicy: turnPolicy } : {}),
        mode: (turnPolicy ? turnPolicy.mode === 'readonly' : opts.readOnly) ? 'plan' : 'work',
        workDir: state.cwd,
        workRoot: state.cwd,
        brief: _goalBrief(state),
        deliveryMode: 'files',
        conversationMode: state.intent === 'goal' ? 'goal' : 'adaptive',
        ...(dispatchedGoal ? { taskGoal: dispatchedGoal } : {}),
        skills, automaticSkills,
        requiredAgentCapabilities: runnerConfig.requiredCapabilities || [],
        conversationUserText: text, conversationSentAt: messageTime.epoch(next.sentAt),
        ...(next.submissionId ? { conversationSubmissionId: next.submissionId } : {}),
        conversationPlugins: publicPluginBadges(next.plugins),
        agentExecution: state.agentExecution,
      },
      localFiles: _localFiles(attachments),
    }, 60000).then((reply) => {
      if (generation !== submissionGeneration) return;
      state.turnSubmissionPending = false;
      const data = reply && reply.data || {};
      if (!reply || reply.ok === false || !data.ref) {
        const error = new Error(String(reply && reply.error || displayName + ' 没有成功启动'));
        // An explicit refusal before admission has no native session to resume.
        // A timeout or an uncertain/ref-bearing receipt must remain unresolved.
        if (reply?.ok === false && !reply.uncertain && !data.uncertain && !data.ref) {
          error.notSent = true;
          state.started = false;
          state.recoveryRequired = false;
          state.terminalConfirmed = true;
          state.unconfirmedAdmissionKey = '';
        }
        throw error;
      }
      if (String(data.ref) !== state.runnerRef) {
        throw new Error(displayName + ' 返回了不一致的会话标识');
      }
      state.dispatchReady = true;
      state.recoveryRequired = false;
      state.unconfirmedAdmissionKey = '';
      nativeSessionBound = true;
      state.lastExecutionModelId = dispatchedModelId;
      state.lastExecutionProviderId = dispatchedProviderId;
      state.lastExecutionReasoningEffort = dispatchedEffort;
      if (turnPolicy) state.accessPolicy = turnPolicy;
      if (state.nextAccessPolicy === turnPolicy) state.nextAccessPolicy = null;
      if (taskContext && !state.disposed) taskJournal.append(state.seq, { kind: 'context-sent' });
      if (state.cancelRequested || state.disposed) {
        requestStop();
        return;
      }
      state.status = _status(data.state || (data.queued ? 'queued' : 'running'));
      state.queuePosition = Math.max(0, Number(data.queuePosition || 0));
      state.queueClass = String(data.queueClass || '');
      if (state.status === 'queued') {
        state.statusText = state.queuePosition > 0
          ? '\u6392\u961f\u4e2d \u00b7 \u7b2c ' + state.queuePosition + ' \u9879'
          : '\u6392\u961f\u4e2d';
      }
      poll();
    }).catch((error) => {
      if (generation !== submissionGeneration) return;
      state.turnSubmissionPending = false;
      submissionFailed = true;
      // This local error is returned before a request is written to Runner.
      const notWritten = error?.code === 'RUNNER_NOT_RUNNING';
      sameDispatchConnection = error?.sameDispatchConnection || null;
      if (notWritten) {
        state.started = false;
        state.recoveryRequired = false;
        state.terminalConfirmed = true;
        state.unconfirmedAdmissionKey = '';
      }
      if (state.cancelRequested && state.manualStopRequested) {
        if (state.recoveryRequired) state.stopAwaitingTerminal = true;
        else releaseManualStop();
      }
      else if (!state.cancelRequested && !state.disposed) {
        const outcome = notWritten ? { notSent: true, retrySafe: true } : { notSent: error?.notSent === true };
        fail(error && error.message || error, !notWritten || turnQueue.size() > 0, outcome);
      }
      if (state.recoveryRequired) scheduleRecovery();
    });
    return completion;
  }

  function continueTurn(text, attachments, turnOptions, repairing = false) {
    const turnPolicy = state.nextAccessPolicy || state.accessPolicy;
    const next = turnOptions || {};
    const toolsRequired = Boolean(next.skills?.length || next.plugins?.length || state.intent === 'goal');
    const runnerConfig = turnConfig(toolsRequired);
    const generation = beginSubmission();
    state.status = 'streaming';
    state.cancelRequested = false;
    state.manualStopRequested = false;
    state.stopSent = false;
    state.goalPaused = false;
    state.goalLimit = null;
    state.statusText = state.intent === 'goal'
      ? '已收到，' + displayName + ' 将按顺序继续…'
      : '已收到，' + displayName + ' 正在理解这句话…';
    messageStream.finish();
    if (!repairing) {
      state.startedAt = Date.now();
      state.submittedAt = state.startedAt;
      state.executionStartedAt = 0;
      state.startupWaitSince = state.startedAt;
      state.queuePosition = 0;
    }
    state.turnEndedAt = 0;
    emit('started');
    state.runtimeError = '';
    harnessDiagnostic = null;
    state.protocolIssue = null;
    state.reconnectSince = 0;
    state.reconnectAttempts = 0;
    state.completion = null;
    const completion = waitForTurn();
    state.turnSerial += 1;
    const turnId = 'turn:' + state.alias + ':' + state.turnSerial + ':' + Date.now().toString(36);
    state.unconfirmedAdmissionKey = 'comment:' + turnId;
    bindUserEcho(state.unconfirmedAdmissionKey, next);
    const { skills, automaticSkills } = turnSkills(next);
    const taskContext = taskJournal.context();
    const dispatchedEffort = state.agentExecution?.reasoningEffort || '';
    const dispatchedModelId = executionModelId(state.model);
    const dispatchedProviderId = executionProviderId(state.model);
    runtime.rpc('job.comment', {
      ...(deliveryWorkspace ? { deliveryWorkspaceKey: deliveryWorkspace.key } : {}),
      ref: state.runnerRef, text, turnId,
      ...(next.recordUser !== false && next.submissionId ? { conversationSubmissionId: next.submissionId } : {}),
      ...(taskGoalSupported && !repairing && next.taskGoalControl ? { taskGoalControl: next.taskGoalControl } : {}),
      ...(dispatchedModelId !== state.lastExecutionModelId || dispatchedProviderId !== state.lastExecutionProviderId ||
        dispatchedEffort !== state.lastExecutionReasoningEffort
        ? { executionSelection: { agentId: adapterId, modelName: state.model.vendorAccount
            ? modelChoice.parseVendorModelRef(dispatchedModelId).id : dispatchedModelId,
          ...(runnerConfig.agentModelSource ? { agentModelSource: runnerConfig.agentModelSource } : {}),
          ...(dispatchedProviderId ? { providerId: dispatchedProviderId } : {}), reasoningEffort: dispatchedEffort } } : {}),
      sentAt: messageTime.epoch(next.sentAt),
      plugins: publicPluginBadges(next.plugins),
      promptText: [next.promptText || _conversationPrompt(text, { ...opts, intent: state.intent, accessPolicy: turnPolicy }, state.messages, state.messages.length - 1),
        agentContract.originalRequest(text, next.inputPreparation),
        ...(opts.contextPrompts || []),
        taskContext, _languageContract()].filter(Boolean).join('\n\n'),
      cfg: { ...runnerConfig, skillSelection: skills, automaticSkills,
        ...(adapterId === 'codex' ? { codex_reasoning_effort: state.agentExecution?.reasoningEffort || '' } : {}),
        pluginResourceBundles: next[pluginTurn.RESOURCE_BUNDLES] || [],
        ...(turnPolicy ? { accessPolicy: turnPolicy } : {}) },
      localFiles: _localFiles(attachments), recordUser: next.recordUser !== false,
    }, 30000)
      .then((reply) => {
        if (generation !== submissionGeneration) return;
        state.turnSubmissionPending = false;
        const data = reply && reply.data || {};
        if (!reply || reply.ok === false || data.ok === false) {
          if (reply?.ok === false && !reply.uncertain && !data.uncertain) {
            state.recoveryRequired = false;
            state.terminalConfirmed = true;
            state.unconfirmedAdmissionKey = '';
          }
          throw new Error(String(reply && reply.error || data.error || '补充要求没有送达'));
        }
        state.recoveryRequired = false;
        state.unconfirmedAdmissionKey = '';
        if (typeof data.acceptedSelection?.modelName === 'string') state.lastExecutionModelId = restoredModelName(adapterId, data.acceptedSelection);
        if (data.acceptedSelection) state.lastExecutionProviderId = data.acceptedSelection.providerId || '';
        state.lastExecutionReasoningEffort = typeof data.acceptedSelection?.reasoningEffort === 'string'
          ? data.acceptedSelection.reasoningEffort : dispatchedEffort;
        if (turnPolicy && !data.queued) {
          state.accessPolicy = turnPolicy;
          if (state.nextAccessPolicy === turnPolicy) state.nextAccessPolicy = null;
        }
        if (state.cancelRequested || state.disposed) {
          requestStop();
          return;
        }
        if (taskContext) taskJournal.append(state.seq, { kind: 'context-sent' });
        state.status = _status(data.state || (data.queued ? 'queued' : 'running'));
        state.queuePosition = Math.max(0, Number(data.queuePosition || 0));
        state.queueClass = String(data.queueClass || state.queueClass || '');
        if (state.status === 'queued') {
          state.statusText = state.queuePosition > 0
            ? '\u6392\u961f\u4e2d \u00b7 \u7b2c ' + state.queuePosition + ' \u9879'
            : '\u6392\u961f\u4e2d';
        }
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(poll, 30);
      }).catch((error) => {
        if (generation !== submissionGeneration) return;
        state.turnSubmissionPending = false;
        submissionFailed = true;
        const notWritten = error?.code === 'RUNNER_NOT_RUNNING';
        if (notWritten) {
          state.recoveryRequired = false;
          state.terminalConfirmed = true;
          state.unconfirmedAdmissionKey = '';
        }
        if (state.disposed) {
          // Closing relinquishes observation on this existing native session.
          // Deliver its requested stop even when the comment receipt was lost.
          requestStop();
        } else if (state.pendingTaskGoalControl && !state.recoveryRequired) {
          // A rejected follow-up leaves the existing native goal to be stopped.
          requestStop();
        } else if (state.manualStopRequested) {
          if (state.recoveryRequired) state.stopAwaitingTerminal = true;
          else releaseManualStop();
        } else if (!state.cancelRequested)
          fail(error && error.message || error, !notWritten || turnQueue.size() > 0,
            notWritten ? { notSent: true, retrySafe: true } : {});
        if (state.recoveryRequired) scheduleRecovery();
      });
    return completion;
  }
  async function sendWithGenerationGate(send, text, attachments, options, stopRequested = () => false) {
    completedOutputJournal = null;
    const turn = turnQueue.active();
    const revision = (state.nextAccessPolicy || state.accessPolicy)?.revision;
    const cancellation = observationCancellation;
    const owner = handle.deliveryOwner;
    const account = require('../device-auth-request').accountScopeKey(identity);
    const stopped = () => Boolean(state.disposed || state.cancelRequested || state.goalPaused || stopRequested() || cancellation !== observationCancellation);
    const samePolicy = () => (state.nextAccessPolicy || state.accessPolicy)?.revision === revision;
    // Internal goal continuation has no plugin selection of its own. Retain
    // the original builder's validation scope, never its execution grants.
    let selectedPluginIds = pluginTurn.requestedIds(options);
    let logicalOwner = null;
    if (!turn && options.taskGoalControl === 'continue') {
      logicalOwner = builderGoal;
      if (!logicalOwner && resumeNative && !state.turnSerial && state.goalVisible) {
        // Only the latest native user event can narrow static checks. Neither
        // its execution grants nor its remaining repair budget survived restart.
        const last = state.messages.findLast(row => row.role === 'user');
        const builders = last?.runnerPersisted ? _pluginIds(last.plugins).filter(id =>
          id === creation.BUILDER_ID || id === creation.APP_DEVELOPER_ID) : [];
        if (builders.length === 1 && state.activePluginIds.includes(builders[0])) {
          selectedPluginIds = builders;
          logicalOwner = { revision, validationOnly: true };
          if (builders[0] === creation.APP_DEVELOPER_ID && pendingAppDraft &&
              (!pendingAppDraft.submissionId || pendingAppDraft.submissionId === last.submissionId)) {
            logicalOwner.requireAppDraft = pendingAppDraft.required === true;
            logicalOwner.resumeAppChecks = pendingAppDraft.checks;
          }
        }
      }
    } else if (state.goalVisible && creation.packageAuthor(selectedPluginIds)) logicalOwner = { revision };
    const repairAllowed = () => samePolicy() && !state.accessChangePending && (!logicalOwner || logicalOwner.revision === revision);
    const pauseConfirmed = () => Boolean(logicalOwner && state.goalPaused && !state.disposed && !stopRequested() && repairAllowed());
    const checkFailure = (error, beforeAdmission = false) => {
      // A late worker rejection belongs to its original turn, never a newer
      // stop, access revision or account/owner. Preserve their control state.
      const sameOwner = handle.deliveryOwner === owner && require('../device-auth-request').accountScopeKey(identity) === account;
      if (stopped() || !samePolicy() || !sameOwner) {
        // A confirmed permission change cancels this check after native work
        // has ended. Retire its synthetic activity without awaiting a later
        // status poll, while leaving newer owner/stop/pause controls untouched.
        if (!beforeAdmission && sameOwner && !stopped() && !state.accessChangePending &&
            !state.pendingPermissions.length && state.terminalConfirmed && !state.recoveryRequired &&
            !state.turnSubmissionPending && state.status === 'streaming') {
          state.status = 'aborted'; state.statusText = '\u5df2\u505c\u6b62';
          state.completion = { reason: 'cancelled' };
        }
        return state.goalPaused ? { ok: true, paused: true } : { ok: true, cancelled: true, manualStop: true };
      }
      const reason = pluginGeneration.diagnostic({}, error).message;
      state.status = 'unreachable'; state.statusText = reason;
      state.turnEndedAt = Date.now();
      state.completion = { reason: 'error', error: reason };
      // Only a baseline failure is safe to resubmit: finalization may follow
      // successful native writes, so it must not replay the original request.
      return { ok: false, failureKind: 'plugin-validation', retrySafe: beforeAdmission, reason };
    };
    state.pluginGenerationPreparing = true;
    // Baseline scanning yields before native admission. Fence the previous
    // turn's timers and in-flight observations before that first await.
    invalidateObservation();
    let gate, preparationError;
    try {
      // A live change may release a pending tool in this very turn. Keep
      // the native result, but never start an implicit repair under a new policy.
      gate = await pluginGeneration.begin({ handle, app, identity, cancelled: stopped, repairAllowed,
        selectedPluginIds, logicalOwner, pauseConfirmed, requireAppDraft: logicalOwner?.requireAppDraft,
        resumeAppChecks: logicalOwner?.resumeAppChecks,
        // The gate compares content revisions against its pre-dispatch baseline.
        // Filesystem clocks can lag the conversation clock, so time filtering
        // here could let a newly generated invalid draft bypass validation.
        // Public output snapshots retain their conversation ownership boundary.
        outputSnapshot: () => outputs.scanAsync(outputRoot(), 0, state.startedAt),
        repair: logicalOwner?.validationOnly ? undefined :
          prompt => continueTurn(prompt, [], { ...options, promptText: prompt, recordUser: false }, true),
        changed() {
          const phase = pluginGeneration.records(handle).find(row => ['checking', 'repairing'].includes(row.state))?.state;
          if (phase && !stopped() && samePolicy()) {
            state.status = 'streaming';
            state.statusText = phase === 'repairing' ? '\u6b63\u5728\u4fee\u590d\u63d2\u4ef6\u8349\u7a3f\u2026' : '\u6b63\u5728\u68c0\u67e5\u63d2\u4ef6\u8349\u7a3f\u2026';
          }
          emit('changed');
        },
      });
      if (gate.canStart() && samePolicy()) await beginFileJournal(turn?.runnerUserMessage?.submissionId ||
        'turn:' + state.alias + ':' + (state.turnSerial + 1) + ':' + Date.now().toString(36));
      if (opts.recallPersonal && turn && gate.canStart() && samePolicy() && !stopped() &&
          !attachments?.length && !options.plugins?.length && !options.pluginIds?.length &&
          !options.skills?.length && !options.controlled &&
          !options.internal && !options.taskId && !handle.taskRef && !handle.taskIds?.length &&
          !options.goalMode && !state.goalVisible && !state.taskGoalContract && state.intent !== 'goal' &&
          options.source !== 'automation' && !handle.appPluginId && !opts.appContext && options.recordUser !== false) {
        const prompt = options.promptText || _conversationPrompt(text, { ...opts, intent: state.intent,
          accessPolicy: state.nextAccessPolicy || state.accessPolicy }, state.messages, state.messages.length - 1);
        const reference = await require('../conversation/local-fork-recall.cjs').runnerReference(
          opts.recallPersonal, state, turn, prompt, opts.contextPrompts || []);
        if (reference) options = { ...options, promptText: reference + prompt };
      }
    } catch (error) {
      preparationError = error;
    } finally {
      state.pluginGenerationPreparing = false;
      if (state.pendingTaskGoalControl && !state.disposed) requestStop();
    }
    if (preparationError) {
      gate?.dispose();
      activeFileJournal = null;
      const result = checkFailure(preparationError, true);
      if (!result.ok) {
        discardPreparingUser(turn?.runnerUserMessage);
        emit('failed', { reason: result.reason });
        return { ...result, snapshot: _snapshot(state) };
      }
    }
    if (!gate?.canStart() || !samePolicy()) {
      gate?.dispose();
      activeFileJournal = null;
      const result = state.goalPaused ? { ok: true, paused: true } : { ok: true, cancelled: true, manualStop: true };
      if (state.goalPaused && turn && turnQueue.active() === turn) {
        pausedPreparation = { text: turn.text, attachments: turn.attachments, options: turn.options,
          user: turn.runnerUserMessage, owner, account };
      } else discardPreparingUser(turn?.runnerUserMessage);
      if (state.manualStopRequested) releaseManualStop();
      return { ...result, snapshot: _snapshot(state) };
    }
    builderGoal = logicalOwner;
    generationGateActive++; state.pluginGenerationActive = generationGateActive;
    let native;
    try { native = send(text, attachments, options); }
    catch (error) { gate.dispose(); generationGateActive--; state.pluginGenerationActive = generationGateActive; throw error; }
    return Promise.resolve(native).then(async result => {
      // Catch only host validation failures here; native send failures retain
      // their existing admission/recovery and queue semantics.
      try {
        result = await gate.finish(result);
        // Persist only a changed obligation for this user turn. A cold resume
        // can validate the delivery but must never recover a repair grant.
        if (logicalOwner && (pauseConfirmed() || (result?.ok && !stopped() && repairAllowed())) &&
            handle.deliveryOwner === owner && require('../device-auth-request').accountScopeKey(identity) === account) {
          const paused = pauseConfirmed();
          const required = paused && gate.requiresAppDraft();
          const checks = paused ? gate.pendingAppChecks() : [];
          if (required !== Boolean(logicalOwner.requireAppDraft) ||
              JSON.stringify(checks) !== JSON.stringify(logicalOwner.resumeAppChecks || [])) {
            const user = turn?.runnerUserMessage || state.messages.findLast(row => row.role === 'user');
            const receipt = { kind: 'app-draft', required, checks, submissionId: user?.submissionId || '' };
            taskJournal.append(state.seq, receipt);
            pendingAppDraft = required || checks.length ? receipt : null;
            logicalOwner.requireAppDraft = required;
            logicalOwner.resumeAppChecks = checks;
          }
        }
      }
      catch (error) { return checkFailure(error); }
      if (logicalOwner?.validationOnly && result?.failureKind === 'plugin-validation') {
        result = { ...result, reason: '请在当前会话发送新消息，要求补全或修复安装包。' + result.reason };
      }
      if (['plugin-validation', 'plugin-repair'].includes(result?.failureKind)) {
        state.status = 'unreachable'; state.statusText = result.reason;
        state.completion = { reason: 'error', error: result.reason };
      } else if (result?.cancelled) {
        if (!state.goalPaused && !state.pendingPermissions.length) {
          state.status = 'aborted'; state.statusText = '\u5df2\u505c\u6b62';
          state.completion = { reason: 'cancelled' };
        }
      } else if (result && (result.ok || activeFileJournal?.nativeFailed) && !result.paused && !result.recovering && !stopped()) {
        // The validation gate may have run a repair in the same user turn.
        // A confirmed native failure can also leave finished files. Preserve
        // their receipts before releasing the queue, keeping the turn failed.
        const changes = outputChanges();
        // A fast write can have an mtime before session creation. Only the
        // settled journal for this turn and delivery root can prove that write.
        if (changes && !changes.truncated && fileChangeJournal.matchesRoot(outputRoot(), changes.cwd))
          completedOutputJournal = { startedAt: state.startedAt, changes };
        let captureJournal = changes;
        if (changes && !result.ok) captureJournal = { ...changes, failedTurn: true };
        else if (changes && pluginTurn.requestedIds(options).includes(creation.MCP_STUDIO_ID))
          captureJournal = { ...changes, mcpStudio: true };
        await deliveryWorkspaces.freezeTurn(handle, captureJournal, state.messages,
          reason => {
            state.artifactCaptureWarning = reason;
            emit('artifact-capture-error', { reason });
          });
        if (result.ok) { state.status = 'idle'; state.statusText = ''; }
      }
      return result;
    }).finally(() => {
      gate.dispose();
      generationGateActive--; state.pluginGenerationActive = generationGateActive;
      if (!generationGateActive) activeFileJournal = null;
      emit(state.status === 'idle' ? 'settled' : state.status === 'unreachable' ? 'failed' : 'changed');
      if (!generationGateActive) queueMicrotask(drainTurns);
    }).then(result => result && typeof result === 'object'
      ? { ...result, snapshot: _snapshot(state) } : result);
  }

  function drainTurns() {
    if (state.disposed || state.pluginGenerationPreparing || state.pluginGenerationActive || state.queueImmediate.blocked() || state.accessChangePending || state.goalPaused || state.cancelRequested || turnQueue.blocked() ||
        state.status === 'streaming' || state.status === 'queued' || state.turnSubmissionPending || state.pendingPermissions.length || state.stopPending ||
        (state.started && !state.dispatchReady)) return;
    const next = turnQueue.take();
    if (!next) return;
    if (next.options.controlled && next.options.taskId && state.taskExecutions) {
      state.taskExecutions = state.taskExecutions.filter(run => run.taskId !== next.options.taskId);
    }
    // Resolve the conversation's current selection at dequeue. Every turn
    // obtains its own grant; queued or cancelled drafts cannot change it early.
    const requested = pluginTurn.requestedIds(next.options);
    // Main-process admission can freeze an inherited selection for app/MCP
    // isolation. Keep that snapshot rather than borrowing another queued turn.
    const capturedInheritance = next.options.inheritedPluginSelection === true;
    const inheritedPlugins = (!requested.length || capturedInheritance) && next.options.clearPluginSelection !== true;
    if (next.options.clearPluginSelection === true) {
      if (creation.selected(state.activePluginIds))
        taskJournal.append(state.seq, { kind: 'plugin-selection', pluginIds: [] });
      state.activePluginIds = [];
    }
    // A requested replacement becomes persistent only when authorization
    // succeeds and appendUser records its trusted badges for this turn.
    // Failed preflight must not poison an ordinary follow-up's selection.
    next.options = { ...next.options, pluginIds: next.options.clearPluginSelection === true
      ? [] : requested.length ? requested.slice() : state.activePluginIds.slice() };
    // Keep historical sessions readable. Recheck the live channel before
    // submitting a new turn, including the first turn after a resume.
    const checkedTurn = async () => {
      state.accessCheckPending = true;
      try {
        const fallback = nativeConfig && !state.accessPolicy && !state.nextAccessPolicy
          ? accessRules.create(opts.readOnly ? 'readonly' : 'standard', cwd) : null;
        const confirmed = await checkAccess(state.nextAccessPolicy || state.accessPolicy || fallback);
        if (state.disposed || state.cancelRequested || next.stopRequested) return { ok: true, cancelled: true };
        if (fallback && !state.accessPolicy && !state.nextAccessPolicy) state.accessPolicy = fallback;
        state.accessControl = confirmed;
      } finally {
        state.accessCheckPending = false;
      }
      return startTurn();
    };
    const startTurn = () => {
      const rejected = creation.check(next.options.pluginIds, next.options, next.text);
      if (rejected) return rejected;
      if (next.options.controlled) return next.options.controlled.execute(handle, next.text, next.attachments);
      const send = () => {
        if (state.disposed || state.cancelRequested || state.goalPaused || next.stopRequested) return { ok: true, cancelled: true };
        if (inheritedPlugins && !next.options.internal && !next.options.controlled && !next.options.taskId &&
            !handle.taskRef && !handle.taskIds?.length && !next.options.goalMode && !state.goalVisible &&
            !state.taskGoalContract && state.intent !== 'goal' && next.options.source !== 'automation' &&
            !handle.appPluginId && !opts.appContext) {
          try {
            const inheritedIds = capturedInheritance ? requested : state.activePluginIds;
            const retained = require('../personal-plugins').pruneUnavailableInherited(app, inheritedIds);
            if (retained.length !== inheritedIds.length) {
              // Record even an empty selection before any later model/provider
              // failure; replay must not revive a deleted plugin from old turns.
              taskJournal.append(state.seq, { kind: 'plugin-selection', pluginIds: retained });
              state.activePluginIds = retained;
            }
            next.options = { ...next.options, pluginIds: retained };
          } catch (error) {
            return { ok: false, failureKind: 'plugin-grant', retrySafe: true,
              reason: '插件没能在发送前完成授权：' + String(error?.message || error) };
          }
        }
        if (rejectedModels.has(next.options.modelName)) throw Error(ACCOUNT_MODEL_UNAVAILABLE);
        if (state.model.historicalLocal) throw Error('原本地模型已删除或不可用，请先选择一个当前可用模型后再发送');
        const byteAttachments = (Array.isArray(next.attachments) ? next.attachments : []).some(item =>
          item && item.data != null && !path.isAbsolute(String(item.path || item.stagedPath || '')));
        if (byteAttachments) {
          const inputRef = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(alias) ? alias : predictedRef;
          return _prepareRunnerAttachments(next.attachments, cwd, app, inputRef).then(staged => {
            next.attachments = staged;
            return send();
          });
        }
        const effort = thinkingFor(next.options.modelName, next.options.reasoningEffort, state.model)?.level;
        state.agentExecution = adapterId === 'codex'
          ? _nativeExecution(adapterId, { modelName: state.model.id, reasoningEffort: effort })
          : { ...(effort ? { reasoningEffort: effort } : {}) };
        skillSelectionFailure = null;
        const selectedImage = creation.selected(next.options.pluginIds) ? null
          : require('./image-generation-grant.cjs').selected(state, opts, next);
        // Keep plain text synchronous. All attachments share the same asynchronous reader.
        if (!selectedImage && !next.attachments?.length && !pluginTurn.needsPreparation(opts, next.options, next.text)) {
          appendUser(next.text, next.attachments, [], next.options.sentAt, next.options.submissionId);
          emit('turn-dequeued', { queueId: next.id, taskId: next.options.taskId || '' });
          return sendWithGenerationGate(state.started ? continueTurn : dispatch,
            next.text, next.attachments, next.options, () => next.stopRequested);
        }
        return sendWithPlugins(selectedImage);
      };
      const sendWithPlugins = selectedImage => require('./prepared-turn.cjs').send({
        selectedImage, app, handle, identity,
        state, opts, next, skillTurn, pluginTurn, emit, invalidateObservation, redactors,
        appendUser,
        dispatch: (text, files, options) => sendWithGenerationGate(dispatch, text, files, options, () => next.stopRequested),
        continueTurn: (text, files, options) => sendWithGenerationGate(continueTurn, text, files, options, () => next.stopRequested),
        conversationPrompt: _conversationPrompt, skillRows: selectedSkillRows, TURN_SKILLS,
        onSkillFailure: value => { skillSelectionFailure = value; },
      });
      const applyAndSend = () => state.modelSelection.needsApply(next.options.modelName, next.options.modelProviderId)
        ? state.modelSelection.applyForTurn(next.options.modelName, next.options.modelProviderId).then(send) : send();
      const prepareAccountModel = () => {
        if (adapterId !== 'codex' || next.options.modelName) return applyAndSend();
        // Recheck the bound Runner before consuming a queued native-default turn.
        return accountCatalog().then(async catalog => {
          const first = catalog.ok && catalog.catalogAvailable === true && catalog.models[0];
          if (first) {
            next.options.modelName = first.id;
            if (!state.modelSelection.capture() && !state.modelChoicePending) {
              const selected = await handle.selectModel(first.id);
              if (!selected.ok) throw Error(selected.reason);
            }
          } else if (!catalog.nativeDefaultAvailable) {
            throw Error(catalog.reason || '请选择可用的 Codex 模型后再发送。');
          }
          return applyAndSend();
        });
      };
      if (!opts.resolveEnabledSkills) return prepareAccountModel();
      return opts.resolveEnabledSkills().then(catalog => {
        if (next.stopRequested || state.disposed || state.cancelRequested) return { ok: true, cancelled: true };
        if (catalog.skillDirs.length !== state.selectedSkills.length ||
            catalog.skillDirs.some((dir, index) => dir !== state.selectedSkills[index])) {
          state.selectedSkills = catalog.skillDirs;
          skillReadScope = require('../access-control/resource-read-scope').create(catalog.skillDirs, skillReadScope);
        }
        state.capabilityIds = catalog.capabilityIds;
        return prepareAccountModel();
      }, error => {
        if (next.stopRequested || state.disposed || state.cancelRequested) return { ok: true, cancelled: true };
        skillSelectionFailure = skillTurn.failure(error);
        state.status = 'unreachable'; state.statusText = skillSelectionFailure.reason;
        emit('changed');
        return skillSelectionFailure;
      });
    };
    const completion = turnQueue.run(next, requestOnly || nativeConfig || fullOnly ? checkedTurn : startTurn);
    // beforeTurn and model selection can wait without producing a native
    // event. Publish the cancellable preparation to the original sender too.
    if (turnQueue.active() === next && !next.options.controlled && !next.nativeSubmissionStarted)
      emit('queue-changed');
    Promise.resolve(completion).then(
      (result) => turnQueue.complete(next, result),
      (error) => turnQueue.complete(next, {
        ok: false, reason: String(error && error.message || error),
      }),
    ).finally(() => {
      // Preparation can fail before the explicit resume reaches Runner. Its
      // last authoritative paused receipt still owns the goal, so a later
      // user retry must carry the continue control again.
      if (taskGoalSupported && next.options.taskGoalControl === 'continue' &&
          ['paused', 'blocked'].includes(state.taskGoal?.status) && !turnQueue.active() &&
          !state.recoveryRequired && !state.turnSubmissionPending && !state.stopPending &&
          !state.cancelRequested && !['streaming', 'queued'].includes(state.status)) {
        taskGoal.observe(state, state.taskGoal, true);
      }
      // A cancelled preparation has no native stop receipt to release it.
      if (state.manualStopRequested && next.stopRequested && !next.nativeSubmissionStarted) releaseManualStop();
      emit('queue-changed');
      if (state.status !== 'streaming' && state.status !== 'queued') queueMicrotask(drainTurns);
    });
  }

  const goalControls = runtimeSpec.goalMode === 'native' ? createRunnerGoalControls({
    state,
    turnQueue,
    snapshot: () => _snapshot(state),
    requestStop,
    emit,
    settle,
    drainTurns,
    hasPausedPreparation: () => Boolean(pausedPreparation),
    continueTurn(text, files, options) {
      const pending = pausedPreparation;
      pausedPreparation = null;
      if (!pending) return sendWithGenerationGate(state.started ? continueTurn : dispatch, text, files, options);
      if (pending.owner !== handle.deliveryOwner ||
          pending.account !== require('../device-auth-request').accountScopeKey(identity)) {
        discardPreparingUser(pending.user);
        return Promise.resolve({ ok: true, cancelled: true, manualStop: true });
      }
      // Baseline preparation paused before admission. Re-enter the queue with
      // the original inputs so runtime selection and grants are resolved afresh.
      return handle.submit(pending.text, pending.attachments, {
        ...pending.options, taskGoalControl: options.taskGoalControl, submissionId: '', [resumedUser]: pending.user,
      }).completion;
    },
  }) : {};
  state.queueImmediate = require('./runner-queue-immediate').create({
    state, queue: turnQueue, runtime, emit, poll, drain: drainTurns,
  });

  const handle = {
    deliveryCaptureAtTurnBoundary: true,
    get taskRef() { return taskBindings.view().taskId; },
    get taskTitle() { return taskBindings.view().taskTitle; },
    get taskIds() { return taskBindings.view().taskIds; },
    get taskBindings() { return taskBindings.view().taskBindings; },
    get activeTaskId() { return taskBindings.view().activeTaskId; },
    get pendingPluginRevisions() {
      return (pendingAppDraft?.checks || []).map(([relative, revision]) => [relative, revision, 'app']);
    },
    bindTask(id, title) {
      const result = taskBindings.bind(id, title);
      if (result.ok) emit('task-bound', { taskId: id });
      return { ...result, snapshot: _snapshot(state) };
    },
    ref: alias,
    adapterId, displayName,
    sessionId: runnerRef,
    ...(adapterId === 'codex' || runtimeSpec.vendorModels ? { accountCatalog } : {}),
    get desktopControlScope() { return 'runner:' + runnerRef + ':' + state.round; },
    ownsDesktopControlScope(scope) {
      const prefix = 'runner:' + runnerRef + ':';
      if (typeof scope !== 'string' || !scope.startsWith(prefix)) return false;
      const suffix = scope.slice(prefix.length);
      if (!/^[1-9][0-9]*$/.test(suffix)) return false;
      const round = Number(suffix);
      // The child can start before the next poll publishes its incremented round.
      return round === state.round || round === state.round + 1;
    },
    cwd, deliveryWorkspace,
    get fileChanges() { return state.fileChanges || null; },
    get deliveryFileChanges() { return state.deliveryFileChanges || null; },
    model: prepared.model.id,
    get intent() { return state.intent; },
    get goal() { return state.goal; },
    ui: {},
    detached: false,
    attachedWindow: null,
    ownerClosed: null,
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot() { return _snapshot(state); },
    toolDetail(id) { return require('../pi-session/tool-detail').find(state.tools, id); },
    uiSnapshot(options) { return require('../pi-session/snapshot-window').limitSnapshot(_snapshot(state, true), options); },
    async setAccessPolicy(value, expectedRevision) {
      const rules = require('../access-control/policy');
      if (state.disposed || state.accessRestorePending || !state.accessControl?.supported || !state.accessControl?.canChangeDuringSession) return { ok: false, reason: '执行机尚未支持会话权限切换，请更新执行机' };
      if (state.accessChangePending || state.accessCheckPending) return { ok: false, reason: '正在核对权限，请稍候' };
      const policy = rules.next(value.mode, cwd, state.nextAccessPolicy || state.accessPolicy, expectedRevision);
      if (policy.revision !== value.revision) return { ok: false, reason: '权限状态已变化，请重新选择' };
      state.accessChangeGeneration = (state.accessChangeGeneration || 0) + 1;
      const previousPending = state.nextAccessPolicy;
      let changeConfirmed = false;
      state.accessChangePending = true;
      try {
        let result = null;
        const applyDuringTurn = state.accessControl?.changeTakesEffect === 'current-turn';
        if (state.started) {
          if (!state.dispatchReady) return { ok: false, reason: '会话正在启动，请稍后修改权限' };
          const reply = await runtime.rpc('job.access', { ref: state.runnerRef, accessPolicy: policy, expectedRevision, applyDuringTurn }, applyDuringTurn ? 75000 : 15000);
          if (!reply?.ok || !reply.data?.ok) return { ok: false, reason: reply?.data?.error || reply?.error || '权限变更没有保存，请重试' };
          result = reply.data;
          if (applyDuringTurn && (result.effective !== 'current-turn' || result.accessPolicy?.revision !== policy.revision || result.accessPolicy?.mode !== policy.mode)) return { ok: false, reason: '执行机尚未确认本轮权限已生效，请重试' };
        }
        if (state.disposed || state.cancelRequested) return { ok: false, reason: '会话已停止，权限切换已取消' };
        const effective = result?.effective || (applyDuringTurn && !state.started ? 'current-turn' : 'next-turn');
        if (effective === 'current-turn') {
          state.accessPolicy = rules.normalize(result?.accessPolicy || policy, cwd);
          state.nextAccessPolicy = null;
          state.appliedAccessPolicy = result?.appliedAccessPolicy || null;
          state.pendingPermissions = result?.pendingPermissions || [];
        } else state.nextAccessPolicy = policy;
        changeConfirmed = true;
        emit('access-changed');
        return { ok: true, effective };
      } finally {
        state.accessChangeGeneration = (state.accessChangeGeneration || 0) + 1;
        if (!changeConfirmed) state.nextAccessPolicy = previousPending;
        state.accessChangePending = false;
        if (state.started && !state.disposed && !state.cancelRequested) { clearTimeout(state.timer); state.timer = setTimeout(poll, 0); }
        queueMicrotask(drainTurns);
      }
    },
    appendTaskMessage(role, text, files, taskId, taskOutputKey, sourceModel, sourceAgent, plugins) {
      if (state.disposed) return;
      if (taskOutputKey && state.messages.some(m => m.taskOutputKey === taskOutputKey)) return;
      const at = Date.now();
      const timing = role === 'user' ? { sentAt: messageTime.epoch(turnQueue.active()?.options?.sentAt) || at } : { completedAt: at };
      const source = role === 'assistant' ? agentSource.fields(sourceAgent) : {};
      const badges = role === 'user' ? publicPluginBadges(plugins) : [];
      taskJournal.append(state.seq, { kind: 'message', role, text, files, taskId, taskOutputKey, ...timing, ...source,
        ...(role === 'user' ? { plugins: badges } : {}) });
      if (role === 'user') {
        appendUser(text, files, [], timing.sentAt, turnQueue.active()?.options?.submissionId, false);
        Object.assign(state.messages[state.messages.length - 1], { plugins: badges, taskOutputKey });
        if (taskId) state.messages[state.messages.length - 1].taskId = String(taskId);
      }
      else state.messages.push({ role: 'assistant', taskId, taskOutputKey, ...timing, ...source,
        blocks: [{ kind: 'text', text }], done: true });
      emit('task-message');
    },
    taskMessageStreaming: true,
    appendTaskRuntimeEvent(item, taskId) {
      if (state.disposed) return;
      if (item.kind === 'task-stream-end') { taskMessages.finish(item.streamPrefix); emit('task-message'); return; }
      if (taskMessages.apply(item, taskId)) { emit('task-message'); return; }
      if (require('../pi-session/tool-preparation').runtime(state, item)) emit('tool-preparing', { taskId });
    },
    appendTaskTool(event, taskId) {
      if (state.disposed) return;
      event = { ...event, sourceAgent: agentSource.normalize(event.sourceAgent) || undefined };
      taskJournal.append(state.seq, { kind: 'tool', event, taskId });
      chatEvents.apply(state, event);
      emit('tool', { taskId });
    },
    rememberWorkflowPlugin(id) {
      if (state.disposed) return;
      const ids = _pluginIds([id]);
      taskJournal.append(state.seq, { kind: 'plugin-selection', pluginIds: ids });
      state.activePluginIds = ids;
    },
    pluginDebugChanged(value) {
      handle.pluginDebug = value;
      if (turnQueue.active() && turnQueue.active().options.pluginDebug) {
        state.status = value.status === 'running' ? 'streaming' : ['waiting', 'failed', 'blocked'].includes(value.status) ? 'waiting-user' : 'idle';
        state.statusText = value.reason || '';
      }
      emit('plugin-debug');
    },
    taskExecutionChanged(value) {
      require('../pi-session/tool-preparation').finishTask(state, value);
      value = { ...(state.taskExecutions || []).find(x => x.taskId === value.taskId), ...value };
      state.taskExecutions = (state.taskExecutions || []).filter(x => x.taskId !== value.taskId).concat(value);
      state.status = value.status === 'running' ? 'streaming' : value.status === 'waiting' ? 'waiting-user' : 'idle';
      state.statusText = value.reason || '';
      emit('task-execution', { taskId: value.taskId });
    },
    status() { return state.status; },
    inFlight() { return Boolean(state.recoveryRequired || state.pendingPermissions.length || state.stopPending) || state.status === 'streaming' || state.status === 'queued' || turnQueue.size() > 0 || Boolean(turnQueue.active()); },
    async claimInterruptedTask(taskId) {
      const id = String(taskId || '');
      const eligible = () => resumedRef && !state.disposed && !handle.inFlight() &&
        !state.preparingPlugins && !state.turnSubmissionPending && !state.accessChangePending &&
        !state.accessRestorePending && !state.cancelRequested && !state.manualStopRequested &&
        !state.goalPaused && !state.queueImmediate.blocked() && !turnQueue.state().paused &&
        !(state.taskExecutions || []).some(row => row.taskId === id) && taskBindings.view().taskIds.includes(id);
      if (!eligible() || recoveredTasks.has(id)) return null;
      const token = crypto.randomUUID(), serial = state.turnSerial;
      recoveredTasks.set(id, token);
      let claimed = false;
      try {
        // A disconnected view is not proof of an interrupted native execution.
        // Recheck the original Runner archive before reusing its Hub receipt.
        const reply = await runtime.rpc('job.session', { ref: state.runnerRef, since: state.seq, limit: 1 }, 15000);
        const data = reply?.data;
        const terminal = ['done', 'completed', 'failed', 'stopped', 'interrupted', 'cancelled', 'canceled'];
        if (reply?.ok !== true || !data || data.ok === false || !terminal.includes(data.status) ||
            data.ref && data.ref !== state.runnerRef || data.pendingPermissions?.length || data.stopPending ||
            !eligible() || state.turnSerial !== serial || recoveredTasks.get(id) !== token) return null;
        claimed = true;
        return token;
      } catch (_) {
        return null;
      } finally {
        if (!claimed && recoveredTasks.get(id) === token) recoveredTasks.delete(id);
      }
    },
    releaseInterruptedTask(taskId, token) {
      const id = String(taskId || '');
      if (recoveredTasks.get(id) !== token) return false;
      return recoveredTasks.delete(id);
    },
    historyRow(snapshot) {
      return { ...taskBindings.view(), id: runnerRef, adapterId, title: state.title ||
        (state.goal ? _title(state.goal) : ''),
        nativeSessionStarted: state.started || taskJournal.nativeHistoryObserved,
        nativeDispatchId: predictedRef === runnerRef ? dispatchId : '',
        usedHarnesses: require('../conversation/used-harnesses').fromSnapshot(state, adapterId),
        cwd, at: state.updatedAt, count: state.messages.length, state: snapshot?.status || (state.pluginGenerationActive && state.status === 'idle' ? 'streaming' : state.status) };
    },
    goalView() {
      return { configured: state.goalVisible, intent: state.goalVisible ? 'goal' : '',
        mode: state.goalVisible ? 'goal' : 'chat', goal: state.goal,
        acceptance: state.acceptance, maxSteps: state.maxSteps,
        budgetMinutes: state.budgetMinutes, paused: state.goalPaused };
    },
    async selectModel(name, providerId) {
      if (state.disposed || state.modelChoicePending) return { ok: false, reason: '会话已关闭或正在切换模型，请稍候' };
      state.modelChoicePending = true;
      try {
        const result = await state.modelSelection.select(name,
          modelChoice.parseVendorModelRef(name) && providerId === undefined ? '' : providerId);
        if (!result.ok) return result;
        const thinking = state.thinking ? { ...state.thinking, levels: state.thinking.levels.slice() } :
          { supported: false, enabled: false, level: '', defaultLevel: '', levels: [],
            ...(selectedThinkingModel.levelsKnown === false ? { levelsKnown: false } : {}) };
        return { ...result, thinking };
      } finally { state.modelChoicePending = false; }
    },
    setThinkingLevel(level) {
      if (!state.thinking?.supported) return { ok: false, reason: '当前模型不支持设置思考强度' };
      if (state.disposed || state.modelChoicePending) return { ok: false, reason: '会话已关闭或正在切换模型，请稍候' };
      if (typeof level !== 'string' || /[\r\n\0]/.test(level)) return { ok: false, reason: '思考强度无效' };
      const name = state.modelSelection.capture(), next = thinkingFor(name, level, selectedThinkingModel);
      if (!next?.supported || level && !next.levels.includes(level)) return { ok: false, reason: '当前模型不支持此思考强度，请刷新模型后重试' };
      try { modelPreference.write(name, next.level); }
      catch (_) { return { ok: false, reason: '思考强度未能保存，请重试；原设置已保留' }; }
      state.thinking = next;
      emit('thinking-changed');
      return { ok: true, thinking: { ...next, levels: next.levels.slice() } };
    },
    submit(text, attachments, options) {
      if (fullOnly && (options?.source === 'automation' || options?.taskId || options?.controlled ||
          options?.goalMode || state.intent === 'goal' || handle.taskRef || handle.taskIds?.length))
        return { accepted: false, result: { ok: false, reason: 'FreeHand 仅支持本机普通对话' } };
      const value = String(text ?? '');
      if (!value.trim()) return { accepted: false, result: { ok: false, reason: '请输入内容' } };
      if (value.length > 50000) return { accepted: false, result: { ok: false,
        reason: '本次输入最多 50000 个字符，请缩短后重试；内容未截断。' } };
      const resumingGoal = taskGoalSupported && state.goalPaused && !options?.controlled && !options?.taskId;
      if (resumingGoal && (continuationBlocked(state, turnQueue) || state.goalLimit?.canContinue === false)) {
        return { accepted: false, result: { ok: false, reason: state.goalLimit?.canContinue === false
          ? state.goalLimit.reason : '正在确认当前任务的停止状态，请稍后继续' } };
      }
      if (resumingGoal && turnQueue.find(turnQueue.view()[0]?.id)?.options.controlled)
        return { accepted: false, result: { ok: false, reason: '请先关闭当前目标，再执行排队任务' } };
      // Do not carry an automatic pause from an already-settled turn into a
      // new prompt. Goal pauses, permission waits, recovery and explicit
      // control pauses are protected by these admission checks (and by the
      // queue's pause source tracking).
      if (!state.cancelRequested && !state.stopPending && !state.turnSubmissionPending &&
          !state.preparingPlugins && !state.pendingPermissions.length && !state.goalPaused &&
          !state.accessChangePending && !['streaming', 'queued', 'waiting-user'].includes(state.status) &&
          !(state.started && !state.dispatchReady) && !turnQueue.active() && !turnQueue.size()) {
        turnQueue.resetIfIdle();
      }
      const busy = state.cancelRequested || state.stopPending || state.pendingPermissions.length || state.status === 'streaming' || state.status === 'queued' || turnQueue.blocked() || turnQueue.size() > 0 ||
        (state.started && !state.dispatchReady);
      {
        const taskModelOverride = options?.taskId && !options.controlled && typeof options.modelName === 'string';
        const modelName = taskModelOverride ? options.modelName : state.modelSelection.capture();
        if (selectedThinkingModel.unavailable && modelName === selectedThinkingModel.id && !options?.controlled)
          return { accepted: false, result: { ok: false, reason: adapterId === 'codex' ? ACCOUNT_MODEL_UNAVAILABLE : '此账号模型当前不可用，请登录后重新选择模型' } };
        if (adapterId === 'codex' && !modelName && !nativeDefaultAvailable && !options?.controlled) return { accepted: false, result: { ok: false,
          reason: initialCatalog?.reason || '请选择可用的 Codex 模型后再发送。' } };
        if (rejectedModels.has(modelName)) return { accepted: false, result: { ok: false, reason: ACCOUNT_MODEL_UNAVAILABLE } };
        const item = turnQueue.add({ text: value, attachments, options: { ...options, ...state.modelSelection.captureTurn(options), modelName,
          ...(adapterId === 'codex' || runtimeSpec.vendorModels || runtimeSpec.managedReasoning ? { reasoningEffort: taskModelOverride && typeof options.reasoningEffort === 'string'
            ? options.reasoningEffort : state.thinking?.level || '' } : {}),
          sentAt: messageTime.epoch(options?.sentAt) || Date.now() } });
        if (item && Object.hasOwn(item.options, resumedUser)) turnQueue.prioritize(item.id);
        const retryingSkill = skillTurn.resumeRetry(turnQueue, item, skillSelectionFailure);
        // A turn that can start immediately should enter the transcript in the
        // same render pass. Emitting a queued event for every submission makes
        // the composer flash a queue row before the matching user message.
        if (busy && !retryingSkill) emit('turn-queued', { queueId: item.id });
        if (resumingGoal) goalControls.continueGoal();
        else drainTurns();
        return { accepted: true, queued: Boolean(busy && !retryingSkill), queueId: item.id,
          position: turnQueue.size(), completion: item.completion };
      }
    },
    send(text, attachments, options) { return handle.submit(text, attachments, options).completion; },
    async manageGrants(revision, key) {
      const valid = () => !state.disposed && !state.accessChangePending && !state.nextAccessPolicy &&
        state.accessPolicy?.revision === revision && (!grantStore || grantStore.current());
      if (!valid() || key !== undefined && !grantView.valid(key)) throw Error('授权范围已变化');
      if (key !== undefined) revoking.add(key);
      try {
        if (key !== undefined) {
          await Promise.allSettled([...grantOperations]);
          if (!valid()) throw Error('授权范围已变化');
          grantStore?.remove(key);
          savedGrants.delete(key);
        }
        let keys = [];
        if (state.started || resumedRef) {
          const reply = await runtime.rpc('job.grants', { ref: runnerRef, policyRevision: revision, key }, 5000);
          if (!reply?.ok || !reply?.data?.ok || !valid()) throw Error('执行机未确认授权状态，请重试');
          keys = reply.data.keys;
        }
        const result = new Map([...savedGrants].filter(([, row]) => !row.revision || row.revision === revision));
        for (const nativeKey of keys || []) if (grantView.valid(nativeKey) && !result.has(nativeKey))
          result.set(nativeKey, grantView.descriptor(nativeKey, { revision }));
        if (key !== undefined) emit('permission');
        return { ok: true, grants: [...result.values()] };
      } finally { if (key !== undefined) revoking.delete(key); }
    },
    async answerUi(value = {}) {
      const request = state.pendingPermissions.find(row => row.requestId === value.requestId);
      const question = request?.action === 'native.question';
      const validDecision = question ? value.decision === 'deny' || value.decision === 'answer' &&
        typeof value.optionId === 'string' && Array.isArray(request.options) && request.options.some(item => item?.optionId === value.optionId)
        : ['once', 'deny'].includes(value.decision) || value.decision === 'session' && request?.allowSession !== false && !requestOnly;
      if (state.disposed || state.cancelRequested || state.stopSent || !request || request.policyRevision !== value.policyRevision || !validDecision) {
        return { ok: false, reason: '这条权限请求已失效，请使用当前请求' };
      }
      const key = value.decision === 'session' && grantKey(request);
      if (key && revoking.has(key)) return { ok: false, reason: '授权正在撤销，请重新确认' };
      const reply = await permissionRpc({ ref: state.runnerRef,
        requestId: value.requestId, policyRevision: value.policyRevision, decision: value.decision,
        ...(question && value.decision === 'answer' ? { optionId: value.optionId } : {}) });
      const result = reply?.data || reply;
      if (reply?.ok === false || result?.ok === false) {
        const code = result?.code || reply?.code;
        if (question && code === 'PERMISSION_REQUEST_EXPIRED')
          return { ok: false, reason: '这条问题已失效，请使用当前会话中的问题。' };
        if (question && code === 'PERMISSION_POLICY_CHANGED')
          return { ok: false, reason: '权限状态已变化，请重新选择' };
        return { ok: false, reason: result?.error || reply?.error || (question ? '提交回答失败，请重试' : '权限确认失败，请重试') };
      }
      let savedLocally = false;
      if (key && result?.ok === true && !revoking.has(key)) {
        // The Runner already accepted this choice. An unavailable local index leaves the
        // grant valid in that process and requires a fresh prompt after a restart.
        const detail = grantView.describe(key, request, request.policyRevision);
        savedGrants.set(key, detail);
        try { if (grantStore) { grantStore.remember(key, detail); savedLocally = true; } } catch { /* The live channel already admitted this request. */ }
      }
      state.pendingPermissions = state.pendingPermissions.filter(row => row.requestId !== value.requestId);
      emit('permission-answered');
      return { ok: true, ...(key && !savedLocally ? {warning: '已在当前执行段允许。授权未写入本机，重新打开后会再次询问。'} : {}) };
    },

    cancel() {
      discardPreparingUser(pausedPreparation?.user);
      pausedPreparation = null;
      observationCancellation++;
      state.queueImmediate.cancel();
      const active = turnQueue.active();
      if (active && active.options.controlled) {
        turnQueue.stopActive();
        turnQueue.clear({ ok: true, cancelled: true, queued: true, manualStop: true });
        turnQueue.pause('正在停止当前任务');
        Promise.resolve(active.options.controlled.cancel()).then(() => {
          turnQueue.resume();
          emit('queue-changed');
          queueMicrotask(drainTurns);
        }).catch(() => {
          turnQueue.pause('停止尚未确认，请重试');
          handle.taskExecutionChanged({ taskId: active.options.taskId, status: 'waiting', reason: '停止尚未确认，请重试' });
        });
        return { ok: true };
      }
      if (!active && !state.started) return { ok: true };
      state.manualStopRequested = true;
      state.stopAwaitingTerminal = Boolean(state.stopAwaitingTerminal || submissionFailed && state.recoveryRequired);
      state.cancelRequested = true;
      state.goalPaused = false;
      state.goalLimit = null;
      turnQueue.stopActive();
      turnQueue.clear({ ok: true, cancelled: true, queued: true, manualStop: true });
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      if (!active || active.nativeSubmissionStarted) requestStop();
      else discardPreparingUser(active.runnerUserMessage);
      messageStream.finish();
      state.turnEndedAt = Date.now();
      state.status = 'aborted';
      state.statusText = '已停止';
      void finishFileJournal();
      emit('cancelled');
      settle({ ok: true, cancelled: true, manualStop: true, snapshot: _snapshot(state) });
      if (state.stopAwaitingTerminal) scheduleRecovery();
      return active && !active.nativeSubmissionStarted
        ? { ok: true, stopped: true, cancelledBeforeDispatch: active.options.submissionId || '' }
        : { ok: true };
    },
    cancelQueued(id) {
      if (state.queueImmediate.locked(id)) return { ok: false, reason: '这条消息正在引导，请稍候' };
      const item = turnQueue.cancel(id, { ok: true, cancelled: true, queued: true });
      if (!item) return { ok: false, reason: '这条排队消息已经开始执行或已被取消' };
      emit('turn-queue-cancelled', { queueId: item.id });
      return { ok: true, cancelled: true, snapshot: _snapshot(state) };
    },
    updateQueue(id, action, value) {
      if (action === 'send-now') return state.queueImmediate.send(id).then(result => ({ ...result, snapshot: _snapshot(state) }));
      if (action === 'resume' && state.recoveryRequired) return verifyForResume();
      if (action === 'resume' && state.queueImmediate.blocked()) {
        const result = state.queueImmediate.resume(); if (!result.ok) return result;
      }
      if (state.queueImmediate.locked(id))
        return { ok: false, reason: '这条消息正在引导，请稍候' };
      const ok = action === 'resume' ? (turnQueue.resume(), state.cancelRequested = false, state.manualStopRequested = false, true)
        : action === 'edit' ? turnQueue.edit(id, value)
          : action === 'before' ? turnQueue.moveBefore(id, value)
          : action === 'up' || action === 'down' ? turnQueue.move(id, action === 'up' ? -1 : 1) : false;
      if (!ok) return { ok: false, reason: '只能调整尚未发送的消息' };
      emit('queue-changed'); queueMicrotask(drainTurns);
      return { ok: true, snapshot: _snapshot(state) };
    },
    ...goalControls,
    ...(goalControls.disableGoal ? { disableGoal() {
      discardPreparingUser(pausedPreparation?.user);
      pausedPreparation = null;
      if (state.goalVisible) observationCancellation++;
      return goalControls.disableGoal();
    } } : {}),
    outputs() { return outputs.list(outputRoot(), outputSince); },
    outputSnapshot() {
      const journal = scanJournal();
      const scanned = outputs.scan(outputRoot(), outputSince, state.startedAt, journal);
      return { ...scanned, fileChanges: outputChanges(), pluginValidation: pluginGeneration.records(handle) };
    },
    async outputSnapshotAsync() {
      const since = outputSince, turnSince = state.startedAt, fileChanges = outputChanges();
      const journal = scanJournal();
      const scanned = await outputs.scanAsync(outputRoot(), since, turnSince, journal);
      if (outputSince !== since || state.startedAt !== turnSince || outputChanges() !== fileChanges || scanJournal() !== journal)
        throw Error('当前轮次的成果已变化，请刷新后重试');
      return { ...scanned, fileChanges, pluginValidation: pluginGeneration.records(handle) };
    },
    async closeForDeviceTransfer() {
      const refusal = () => Object.assign(Error('原执行尚未确认结束，迁移保持冻结；请核对本机执行状态后重试'),
        { code: 'DEVICE_TRANSFER_EXECUTION_UNCONFIRMED' });
      const idle = () => !state.disposed && !handle.inFlight() && !state.preparingPlugins &&
        !state.pluginGenerationActive && !state.pluginGenerationPreparing && !state.turnSubmissionPending &&
        !state.accessChangePending && !state.accessRestorePending && !state.modelChoicePending &&
        !state.pendingTaskGoalControl && !state.stopAwaitingTerminal && !state.goalStopAwaitingTerminal &&
        !state.goalPaused && !state.queueImmediate.blocked() && !pausedPreparation &&
        (!state.taskGoal || ['completed','disabled'].includes(state.taskGoal.status)) &&
        !(state.taskExecutions || []).some(row => !TERMINAL_STATES.has(row.status) || row.running || row.active) &&
        !state.tools.some(tool => !['done','completed','failed','error','cancelled','canceled'].includes(tool.state));
      if (transferClosePending || !idle()) throw refusal();
      transferClosePending = true;
      const serial = state.turnSerial, generation = submissionGeneration;
      const external = JSON.stringify(state.taskExecutions || []);
      try {
        // A never-dispatched segment has no native job. Every existing segment
        // needs fresh local Runner proof; a cached UI terminal cannot authorize handoff.
        if (state.started || resumedRef || taskJournal.nativeHistoryObserved) {
          const reply = await runtime.rpc('job.session',{ref:state.runnerRef,since:state.seq,limit:1},15000);
          const data = reply?.data;
          if (reply?.ok !== true || data?.ok !== true || data.ref !== state.runnerRef ||
              !TERMINAL_STATES.has(data.status) || data.deviceTransfer?.schemaVersion !== 1 ||
              data.deviceTransfer.quiescent !== true || data.pendingPermissions?.length || data.stopPending ||
              data.detached || data.canStop || data.taskGoal && !['completed','disabled'].includes(data.taskGoal.status)) throw refusal();
        }
        if (!idle() || state.turnSerial !== serial || submissionGeneration !== generation ||
            JSON.stringify(state.taskExecutions || []) !== external) throw refusal();
        // No await separates this final check and passive disposal. Ordinary
        // close retains its stop behavior; migration must never stop active work.
        handle.close(transferCloseToken);
        return true;
      } catch (_) { throw refusal(); }
      finally { transferClosePending = false; }
    },
    close(transferProof) {
      pausedPreparation = null;
      if (state.disposed) return;
      state.disposed = true;
      taskJournal.close();
      observationCancellation++;
      // Release the same optional memory subscription as the direct Pi handle.
      const disposeMemory = handle.ui?.memorySubscription;
      if (handle.ui) delete handle.ui.memorySubscription;
      if (typeof disposeMemory === 'function') {
        try { Promise.resolve(disposeMemory()).catch(() => {}); } catch (_) {}
      }
      state.queueImmediate.cancel();
      if (state.timer) clearTimeout(state.timer);
      state.cancelRequested = true;
      state.timer = null;
      turnQueue.clear({ ok: false, reason: '会话已关闭' });
      if (transferProof !== transferCloseToken) requestStop();
      listeners.clear();
      redactors.clear();
      settle({ ok: false, reason: '会话已关闭' });
    },
  };

  if (resumeNative) {
    state.startedAt = 0;
    state.status = 'streaming';
    setTimeout(poll, 0);
  }
  // Discovery can fill a missing legacy capability, but cannot override a
  // session receipt. A request-only archive needs proof of its own channel.
  if (!accessControl && !requestOnly) {
    Promise.resolve().then(() => detectAccessControl(runtime, adapterId, defaults.waitForDiscovery))
      .then(reply => {
        if (!state.disposed && !state.accessControl && reply?.ok && reply.data?.accessControl?.schema === accessRules.SCHEMA) {
          state.accessControl = reply.data.accessControl;
          emit('access-capability');
        }
      }).catch(() => {});
  }
  return handle;
}

function wrapRunnerSession(handle, request, details, runtimeSpec) {
  const adapterId = String(runtimeSpec && runtimeSpec.id || ADAPTER_ID);
  const listeners = new Set();
  const event = createEventFactory({
    runtimeId: String(request && request.runtimeId || 'desktop'),
    adapterId,
    sessionId: handle.sessionId,
  });
  let disposed = false;
  const detach = handle.on((touched, snapshot) => {
    const value = event(_eventKind(touched, { status: snapshot.status }), { snapshot }, {
      source: 'runtime', native: { namespace: 'runner', type: touched.kind, payload: touched },
    });
    listeners.forEach((listener) => { try { listener(value); } catch (error) {} });
  });
  const runtimeSession = {
    id: handle.sessionId,
    adapterId,
    capabilities: runnerCapabilities(runtimeSpec),
    send(input) {
      const value = typeof input === 'string' ? { text: input } : input || {};
      return handle.submit(value.text, value.attachments, value.options);
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot() { return handle.snapshot(); },
    cancel() { return handle.cancel(); },
    artifacts() { return handle.outputSnapshotAsync(); },
    controlGoal(action) {
      const methods = { continue: 'continueGoal', pause: 'pauseGoal', disable: 'disableGoal' };
      const method = methods[String(action || '')];
      if (!method || typeof handle[method] !== 'function') {
        throw new RuntimeContractError('CAPABILITY_UNAVAILABLE',
          'unsupported Runner goal action: ' + action);
      }
      return handle[method]();
    },
    async dispose() {
      if (disposed) return false;
      disposed = true;
      detach();
      handle.close();
      listeners.clear();
      RUNNER_SESSION_DETAILS.delete(runtimeSession);
      return true;
    },
  };
  RUNNER_SESSION_DETAILS.set(runtimeSession, Object.freeze({ handle, result: details || {} }));
  return runtimeSession;
}

function getRunnerSessionDetails(runtimeSession) {
  return RUNNER_SESSION_DETAILS.get(runtimeSession) || null;
}

function _runnerInventory(runtime, { force = false } = {}) {
  let slot = RUNNER_INVENTORIES.get(runtime);
  if (!slot) {
    slot = { at: 0, runs: [], pending: null, revision: 0 };
    RUNNER_INVENTORIES.set(runtime, slot);
  }
  if (slot.pending) return slot.pending;
  if (!force && slot.at && Date.now() - slot.at < 750) return Promise.resolve(slot.runs);
  const revision = slot.revision;
  slot.pending = Promise.resolve(runtime.rpc('runtime.sessions', {}, 10000)).then((reply) => {
    if (!reply || reply.ok === false) {
      throw new Error(String(reply && reply.error || '读不到 Runner 会话目录'));
    }
    if (!Array.isArray(reply.data?.runs)) throw new Error('Runner 会话目录响应无效');
    if (slot.revision === revision) {
      slot.runs = reply.data.runs;
      slot.at = Date.now();
    }
    return slot.runs;
  }).finally(() => { slot.pending = null; });
  return slot.pending;
}

function _dropRunnerInventory(runtime, ref) {
  const slot = RUNNER_INVENTORIES.get(runtime);
  if (!slot) return;
  const wanted = String(ref || '');
  slot.revision += 1;
  slot.runs = (slot.runs || []).filter(row => String(row && row.ref || '') !== wanted);
  slot.at = Date.now();
}

function createRunnerRuntimeAdapter(options) {
  const opts = options || {};
  const runtime = opts.runnerRuntime || runnerRuntime;
  const runtimeSpec = opts.runtimeSpec || runtimeCatalog.runtime(ADAPTER_ID);
  if (!runtimeSpec || runtimeSpec.transport !== 'runner') {
    throw new RuntimeContractError('INVALID_RUNNER_RUNTIME',
      'Runner adapter needs a registered runner runtime');
  }
  const adapterId = String(runtimeSpec.id);
  const displayName = String(runtimeSpec.displayName);
  let discovery;
  const defaults = { ...opts, runtimeSpec, waitForDiscovery: () => discovery?.catch(() => {}) };
  function detectRuntime() {
    // Older Runners share a query slot between installation discovery and access checks.
    // Share only discovery work. Each admission must still read a fresh permission contract.
    if (!discovery) discovery = readRuntime().finally(() => { discovery = null; });
    return discovery;
  }
  async function readRuntime() {
    const reply = await probeRuntime(runtime, adapterId);
    if (reply?.ok === false) throw new RuntimeContractError(reply.code || 'RUNNER_PROBE_FAILED', reply.error || reply.reason || '执行底座检测没有成功');
    if (adapterId === 'codex' && (!reply?.data || reply.ok === false)) {
      throw Error(reply?.reason || '执行底座检测没有成功');
    }
    if (adapterId === 'codex' && (reply.data.authStatus === 'unknown' || reply.data.setupState === 'unknown')) {
      throw Error(reply.data.why || '执行底座检测没有成功');
    }
    return reply?.data || {};
  }
  const isChat = row => row.cli === adapterId && /^chat-/.test(String(row.taskId || ''));
  async function historyRow(row, metadataOnly = false) {
    return {
      id: row.ref, path: row.ref, adapterId,
      ...(!metadataOnly ? { usedHarnesses: require('../conversation/used-harnesses').merge([adapterId],
        await taskOutputJournal.usedHarnesses(opts.app, row.ref).catch(() => [])) } : {}),
      cwd: row.workDir || '', title: row.title || displayName + ' 工作会话',
      createdAt: Math.round(Number(row.started || row.ended || 0) * 1000),
      at: Math.round(Number(row.ended || row.started || 0) * 1000),
      count: Number(row.seq || 0), state: _status(row.state),
    };
  }
  const adapter = {
    id: adapterId,
    displayName,
    version: '1',
    capabilities: runnerCapabilities(runtimeSpec),
    async detect() {
      try {
        if (adapterId === 'freehand' && process.platform === 'win32')
          return { ok: false, state: 'unsupported', reason: 'FreeHand 仅支持 macOS 和 Linux' };
        const item = await detectRuntime().catch(async error => {
          if (adapterId !== 'codex' || error.code) throw error;
          await new Promise(resolve => setTimeout(resolve, 500));
          return detectRuntime();
        });
        if (adapterId === 'freehand' && item.installed && !freeHandAccess(item.accessControl))
          return { ok: false, state: 'unsupported', reason: '请更新执行机以使用 FreeHand' };
        const requiresAccount = runtimeSpec.modelMode === 'account' && !runtimeSpec.cliModelConfig;
        const loginState = item.authStatus || item.auth || item.setupState || item.state;
        const testedAccountFailure = runtimeSpec.modelMode === 'account' && loginState !== 'authed' && item.probe?.historical === false &&
          item.probe.ok === false && item.probe.failureKind === 'account_auth_required';
        if (item.installed && (requiresAccount && loginState === 'unauthed' || testedAccountFailure)) {
          return { ok: false, state: 'unauthed', reason: item.why || '请先登录此底座的厂商账号' };
        }
        if (item.installed && runtimeSpec.modelMode === 'account' && loginState !== 'authed' && item.probe?.requiresAccountVerification === true) {
          return { ok: false, state: 'unknown', reason: item.why || '请在 Agent 管理中重新测试底座' };
        }
        if (requiresAccount && item.installed && loginState === 'unknown') {
          return { ok: false, state: 'unknown', reason: item.why || '暂时无法确认底座登录状态，请重新检测' };
        }
        if (requiresAccount && item.setupState === 'bad' && item.probe?.historical === false && item.probe.ok === false &&
            !(loginState === 'authed' && item.probe.failureKind === 'account_auth_required')) {
          return { ok: false, state: 'probeFailed', reason: item.why || item.probe.detail };
        }
        // nollm describes the managed route. An updated Runner can still open the
        // installed CLI with its account. Verify that account when choosing a model.
        const vendorAccountOnly = item.state === 'nollm' && loginState !== 'unauthed' && runtimeSpec.vendorModels === true && item.vendorModels === true;
        return item.installed && (vendorAccountOnly || !['nollm', 'missing'].includes(item.state))
          ? { ok: true, version: item.version || '', path: item.bin || '', state: vendorAccountOnly || item.state === 'unauthed' ? 'ready' : item.state || 'ready',
            ...(vendorAccountOnly ? { vendorAccountOnly: true } : {}),
            ...(runtimeSpec.modelMode === 'account' && adapterId !== 'codex' && loginState !== 'authed' && !(item.probe?.ok === true && item.probe.historical === false)
              ? { authStatus: 'unknown' } : {}),
            ...(item.accessControl ? { accessControl: item.accessControl } : {}) }
          : { ok: false, reason: item.why || '这台电脑还没安装 ' + displayName,
            state: item.state || 'missing',
            ...(item.accessControl ? { accessControl: item.accessControl } : {}) };
      } catch (error) {
        return { ok: false, state: 'error', reason: String(error && error.message || error) };
      }
    },
    async createSession(request) {
      const handle = await createRunnerHandle(request, defaults);
      return wrapRunnerSession(handle, request, { ok: true }, runtimeSpec);
    },
    async resumeSession(request) {
      let options = _legacyOptions(request);
      const resumePath = String(options.resumePath || '');
      let initialSession = null, pendingSession = null;
      if (resumePath && (options.verifyLegacySegment || options.nativeSessionStarted === false)) {
        // Controlled task output does not prove that this native segment was
        // dispatched. Verify both the archive and durable admission journal;
        // a timeout, an old Runner or an active admission must remain fenced.
        let probe;
        try { probe = await runtime.rpc('job.session', { ref: resumePath, since: 0, limit: 1, historyRead: true }, 5000); }
        catch (error) { if (_resumeCredentialError(error)) throw error; }
        const failure = probe?.error || probe?.data?.error;
        if (_resumeCredentialError(failure) && !(probe?.ok && !probe.error && probe.data?.ok !== false &&
            rejectedAccountModel(adapterId, probe.data) !== null)) throw Error(String(failure));
        const admission = require('./runner-dispatch-absence.cjs');
        if (admission.missingArchive(probe, resumePath)) {
          if (await admission.confirmedAbsent(runtime, resumePath)) {
            const dormantOptions = { ...options, nativeSessionStarted: false };
            const dormantRequest = { ...request, native: { ...request.native,
              runner: { ...request.native?.runner, openOptions: dormantOptions } } };
            const handle = await createRunnerHandle(dormantRequest, defaults);
            if (!handle.historyRow().nativeSessionStarted) {
              if (options.nativeDispatchId) return wrapRunnerSession(handle, request, { ok: true, resumed: true }, runtimeSpec);
              // Legacy manifests overwrote the original dispatch alias on reopen.
              // Preserve their controlled transcript in the public conversation
              // before replacing only the never-admitted native segment.
              const error = new RuntimeContractError('RUNNER_SEGMENT_NOT_ADMITTED', 'Native segment has no execution admission');
              error.snapshot = handle.snapshot(); error.taskBindings = handle.taskBindings;
              handle.close();
              throw error;
            }
            // A local native cursor contradicts absence. Never replace a
            // previously dispatched segment merely because its archive vanished.
            handle.close();
          }
        }
        options = { ...options, nativeSessionStarted: true };
        request = { ...request, native: { ...request.native,
          runner: { ...request.native?.runner, openOptions: options } } };
        if (probe?.ok && probe.data?.ok !== false && Array.isArray(probe.data?.items)) initialSession = probe;
      }
      if (resumePath && !initialSession) {
        // Chats with a picker choice need not wait for a history poll. Reuse
        // the pending probe only when the journal must supply the choice.
        const probe = Promise.resolve().then(() => runtime.rpc('job.session',
          { ref: resumePath, since: 0, limit: 1 }, 15000));
        const result = await Promise.race([
          probe.then(value => ({ settled: true, value }), error => ({ settled: true, error })),
          new Promise(resolve => setTimeout(() => resolve({ settled: false }), 0)),
        ]);
        if (!result.settled) pendingSession = probe;
        else {
          // A credential probe can return only status/authorization metadata.
          // Reuse it as a history page only when it actually contains items;
          // otherwise the normal full poll must still restore the conversation.
          if (result.value?.ok && Array.isArray(result.value?.data?.items)) initialSession = result.value;
          const failure = result.error || result.value?.error || result.value?.data?.error ||
            (!result.value?.ok ? result.value : null);
          if (_resumeCredentialError(failure) && !(result.value?.ok && !result.value.error && result.value.data?.ok !== false &&
              rejectedAccountModel(adapterId, result.value.data) !== null)) {
            throw new Error(typeof failure === 'string' ? failure : JSON.stringify(failure));
          }
        }
      }
      const handle = await createRunnerHandle(request, defaults, initialSession, pendingSession);
      return wrapRunnerSession(handle, request, { ok: true, resumed: true }, runtimeSpec);
    },
    async historyEntry(id, { strict = false, metadataOnly = false } = {}) {
      try {
        const row = (await _runnerInventory(runtime, { force: strict })).find(row => row.ref === id && isChat(row));
        return { ok: true, chats: row ? [await historyRow(row, metadataOnly)] : [] };
      } catch (error) {
        return { ok: false, reason: String(error && error.message || error), chats: [] };
      }
    },
    async history(limit = 50, { strict = false, metadataOnly = false } = {}) {
      try {
        const runs = await _runnerInventory(runtime, { force: strict });
        const selected = runs.filter(isChat).slice(0, Math.max(1, Number(limit) || 50));
        const chats = [];
        // Bound concurrent journal streams when the full sidebar is requested.
        for (let start = 0; start < selected.length; start += 16)
          chats.push(...await Promise.all(selected.slice(start, start + 16).map(row => historyRow(row, metadataOnly))));
        return { ok: true, chats };
      } catch (error) {
        return { ok: false, reason: String(error && error.message || error), chats: [] };
      }
    },
    async forgetSession(ref) {
      const wanted = String(ref || '');
      const refused = (value) => {
        const reason = String(value || '底座拒绝了删除');
        const notFound = /不在|不存在|找不到/.test(reason);
        if (notFound) _dropRunnerInventory(runtime, wanted);
        return { ok: false, ...(notFound ? { notFound: true } : {}), reason };
      };
      try {
        const reply = await runtime.rpc('runtime.session.forget', { ref: wanted }, 15000);
        if (reply && reply.ok === false) return refused(reply.error);
        const data = reply && reply.data || {};
        if (data.ok === false) return refused(data.error);
        _dropRunnerInventory(runtime, wanted);
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: String(error && error.message || error) };
      }
    },
  };
  return Object.freeze(adapter);
}

module.exports = {
  ADAPTER_ID,
  RUNNER_CAPABILITIES,
  createRunnerRuntimeAdapter,
  getRunnerSessionDetails,
  _runnerInventory, _dropRunnerInventory,
  _uuidV5,
  runnerRefForDispatch,
  _skillRows,
};
