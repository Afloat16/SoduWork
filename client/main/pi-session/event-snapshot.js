'use strict';
const goalQuality = require('../conversation/goal-quality');
const modelErrors = require('./model-errors');
const preparation = require('./tool-preparation');
const toolDetail = require('./tool-detail');
const taskTools = require('./requirement-tool-page.cjs');
const { selectTools, requestedEnd, leadingSubmission } = require('./snapshot-window');
const agentSource = require('../conversation/agent-source.cjs');
const turnMetrics = require('./turn-metrics');

function reasoningLimit(message) {
  return message?.role === 'assistant' && ['length', 'max_tokens'].includes(message.stopReason) &&
    message.blocks.some(block => block.kind === 'thinking') &&
    message.blocks.every(block => block.kind === 'thinking' || block.kind === 'text' && !block.text?.trim());
}

// Never mutate a cached projection. The same completed message can appear in
// a later live snapshot or on a page with a different continuation boundary.
function mergeContinuation(previous, visible, continuation) {
  if (!continuation || !previous || previous.role !== 'assistant' || previous.scope !== visible.scope ||
      !agentSource.same(previous.sourceAgent, visible.sourceAgent)) return null;
  const last = previous.blocks.findLastIndex(block => block.kind === 'thinking');
  const afterLimit = reasoningLimit(previous) || previous.blocks.at(-1)?.reasoningPhase === 'limit';
  const prior = afterLimit && !previous.blocks[last]?.reasoningPhase
    ? previous.blocks.map((block, index) => index === last ? { ...block, reasoningPhase: 'limit' } : block) : previous.blocks;
  const first = afterLimit ? visible.blocks.findIndex(block => block.kind === 'thinking') : -1;
  const limited = reasoningLimit(visible) ? visible.blocks.findLastIndex(block => block.kind === 'thinking') : -1;
  const blocks = prior.concat(visible.blocks.map((block, index) => ({ ...block, index: prior.length + index,
    ...(index === first ? { reasoningPhase: 'recovery' } : index === limited ? { reasoningPhase: 'limit' } : {}) })));
  return { ...previous, blocks, done: visible.done, completedAt: visible.done ? visible.completedAt || 0 : 0,
    usage: visible.usage || previous.usage, stopReason: visible.stopReason || previous.stopReason,
    errorMessage: visible.errorMessage || previous.errorMessage };
}
/* Project blocks in contentIndex order and place tools after their owning messages. */
function _snapshotCache(state) {
  if (!state._snapshotCache) {
    /* Completed messages and tools are immutable after their terminal event.
       Keep their already-cleaned public projection so a streaming token only
       rebuilds the active block instead of reprocessing the whole transcript. */
    Object.defineProperty(state, '_snapshotCache', {
      configurable: true, writable: true, enumerable: false,
      value: { auditKey: '', messages: new WeakMap(), tools: new WeakMap() },
    });
  }
  return state._snapshotCache;
}

function accountingReceipts(state, cache) {
  if (cache.receiptRevision === state.usageRevision && cache.receiptMessages === state.messages &&
      cache.receiptCount === state.messages.length && cache.receiptHistory === state.accountingHistory && cache.receipts) return cache.receipts;
  cache.receiptRevision = state.usageRevision;
  cache.receiptMessages = state.messages;
  cache.receiptCount = state.messages.length;
  cache.receiptHistory = state.accountingHistory;
  const history = Array.isArray(state.accountingHistory) ? state.accountingHistory : [];
  const live = state.messages.slice(state.accountingMessageFrom || 0);
  cache.receipts = history.concat(live.filter(m => m.role === 'assistant' && m.done && m.usage)
    .map(m => ({ usage: m.usage, at: m.usageAt || m.completedAt || 0,
      model: m.usageModel || '', provider: m.usageProvider || '', agent: m.sourceAgent?.agentId || '',
      ...(m.usageLocalOnly === true ? { localOnly: true } : {}),
      ...(m.quotaUsageToken ? { quotaUsageToken: m.quotaUsageToken } : {}) })));
  return cache.receipts;
}

function _snapshotAuditKey(state) {
  return [state.auditFrom, state.auditUntil, state.auditPreliminary,
    state.auditPlainFrom, state.auditRevealed ? 1 : 0,
    (state.auditHidden || []).join(',')].join('|');
}

/*
 * Bound large tool and pasted-text projections to avoid megabyte-scale IPC serialization
 * during streaming. Keep the accumulator and model context intact, and preserve full
 * assistant content.
 */
const SNAP_TEXT_LIMIT = 12 * 1024;
const SNAP_TEXT_MARK = '\n…（内容过大，已截断显示）';
function snapText(value, limit, keepTail) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  return keepTail
    ? '…' + value.slice(-(limit - 24)) + SNAP_TEXT_MARK
    : value.slice(0, limit) + SNAP_TEXT_MARK;
}

/* Render a UI-safe projection. The accumulator remains the source of truth;
   this function only controls how much work each live snapshot performs. */
function snapshot(state, options, { SCOPES, deriveStatus, statusText }) {
  const VALID_SCOPES = new Set(Object.values(SCOPES));
  const opts = options && typeof options === 'object' ? options : {};
  const requestedMessageLimit = Number(opts.messageLimit);
  const bounded = Number.isFinite(requestedMessageLimit) && requestedMessageLimit > 0;
  const messageLimit = bounded
    ? Math.min(Math.max(Math.floor(requestedMessageLimit), 1), 2000) : Infinity;
  const requestedToolLimit = Number(opts.toolLimit);
  const toolLimit = bounded
    ? Math.min(Math.max(Math.floor(requestedToolLimit || messageLimit * 2), 1), 4000) : Infinity;
  const cache = _snapshotCache(state);
  const auditKey = _snapshotAuditKey(state);
  if (cache.auditKey !== auditKey) {
    cache.auditKey = auditKey;
    cache.messages = new WeakMap();
    cache.tools = new WeakMap();
  }
  const cursor = bounded ? requestedEnd(opts) : null;
  const messageEnd = Math.min(cursor ?? state.messages.length, state.messages.length);
  let startRawIndex = 0;
  if (bounded && messageEnd > messageLimit) {
    let remaining = 0;
    for (let index = messageEnd - 1; index >= 0; index -= 1) {
      const message = state.messages[index];
      if (message && (message.role === 'user' || message.role === 'assistant')) {
        remaining += 1;
        if (remaining >= messageLimit) {
          startRawIndex = index;
          break;
        }
      }
    }
  }
  const messages = [];
  const messageIndices = [];
  const metrics = turnMetrics.collector(state, cache, startRawIndex, messageEnd);
  const visibleAfter = bounded ? new Map() : [];
  const markVisibleAfter = (index, value) => {
    if (bounded) visibleAfter.set(index, value);
    else visibleAfter[index] = value;
  };
  for (let messageIndex = startRawIndex; messageIndex < messageEnd; messageIndex += 1) {
    const m = state.messages[messageIndex];
    metrics.visit(m, messageIndex);
    if (messageIndex === state.auditPreliminary || state.auditHidden.includes(messageIndex)) {
      markVisibleAfter(messageIndex, messages.length - 1); continue;
    }
    const scope = VALID_SCOPES.has(m.scope) ? m.scope : '';
    const scopedInternal = m.role === 'assistant' &&
      [SCOPES.GOAL_PROGRESS, SCOPES.GOAL_EXECUTION, SCOPES.GOAL_REVIEW].includes(scope);
    const legacyInternal = !scope && m.role === 'assistant' && state.auditFrom >= 0 &&
      messageIndex >= state.auditFrom && (state.auditUntil < 0 || messageIndex < state.auditUntil);
    const internalAudit = scopedInternal || legacyInternal;
    let visible = m.done === true ? cache.messages.get(m) : null;
    if (!visible) {
      const capText = m.role === 'user' ? (text) => snapText(text, SNAP_TEXT_LIMIT, false) : (text) => text;
    const blocks = m.blocks.slice().sort((a, b) => a.index - b.index)
        .map((b) => ({ index: b.index, kind: b.kind,
          text: b.kind === 'toolcall' ? '' : b.kind === 'text'
            ? capText(scope === SCOPES.GOAL_FINAL
              ? goalQuality.cleanVisible(b.text)
              : (internalAudit
                ? (state.auditRevealed && scope === SCOPES.GOAL_REVIEW
                  ? goalQuality.auditVisible(b.text)
                  : (state.auditRevealed && legacyInternal
                    ? (messageIndex >= state.auditPlainFrom && state.auditPlainFrom >= 0
                      ? goalQuality.cleanVisible(b.text) : goalQuality.auditVisible(b.text)) : ''))
                : goalQuality.cleanVisible(b.text)))
            : (internalAudit ? '' : b.text),
          done: b.done, toolCall: b.kind === 'toolcall'
            ? (preparation.shortCall(b.toolCall) || (b.toolCall ? { id: b.toolCall.id, name: b.toolCall.name } : null)) : b.toolCall }))
        .filter((b) => !internalAudit || (b.kind === 'text' && Boolean(b.text)));
      visible = {
        role: m.role, done: m.done, usage: m.usage, stopReason: m.stopReason || '',
        ...agentSource.fields(m.sourceAgent),
        sentAt: m.sentAt || 0, completedAt: m.completedAt || 0,
        ...(m.taskId ? { taskId: String(m.taskId) } : {}),
        ...(m.taskOutputKey ? { taskOutputKey: String(m.taskOutputKey) } : {}),
        ...(m.role === 'user' && m.submissionId ? { submissionId: String(m.submissionId).slice(0, 128) } : {}),
        errorMessage: modelErrors.forDisplay(m.errorMessage || '', 200, m.afterToolResult, m.usageLocalOnly), text: m.text || '', attachments: m.attachments || [], plugins: m.plugins || [], blocks,
        scope: scope || SCOPES.NORMAL,
      };
      if (m.done === true) cache.messages.set(m, visible);
    }
    const previous = messages[messages.length - 1];
    if (!previous && m.continuation) {
      // A bounded page can start in the middle of the logical response.
      const prior = state.messages[messageIndex - 1];
      if (reasoningLimit(prior) && (prior.scope || SCOPES.NORMAL) === visible.scope &&
          agentSource.same(prior.sourceAgent, visible.sourceAgent)) {
        const first = visible.blocks.findIndex(block => block.kind === 'thinking');
        if (first >= 0) visible = { ...visible, blocks: visible.blocks.map((block, index) =>
          index === first ? { ...block, reasoningPhase: 'recovery' } : block) };
      }
    }
    const merged = mergeContinuation(previous, visible, m.continuation);
    if (merged) {
      messages[messages.length - 1] = merged;
    } else if (visible.role !== 'assistant' || visible.blocks.length) {
      messages.push(visible);
      if (bounded || state.archivePrefix) messageIndices.push(messageIndex);
    }
    markVisibleAfter(messageIndex, messages.length - 1);
  }
  // The live tail owns active calls; a one-time history page owns only its own receipts.
  const end = cursor === null ? null : messageEnd;
  const taskPage = bounded && opts.requirementTools
    ? taskTools.page(state.tools, startRawIndex, end, taskTools.cursor(opts)) : null;
  const selectedTools = taskPage?.tools || (bounded ? selectTools(state.tools, startRawIndex, toolLimit, end) : state.tools);
  const tools = selectedTools.map((tool) => {
    const rawAfter = Math.max(0, Number(tool.after) || 0);
    const mapped = bounded
      ? (rawAfter < startRawIndex ? 0 : (visibleAfter.has(rawAfter) ? visibleAfter.get(rawAfter) : messages.length - 1))
      : (rawAfter < visibleAfter.length ? visibleAfter[rawAfter] : messages.length - 1);
    if (taskPage) return { ...tool, after: Math.max(0, mapped) };
    let normalized = tool.state === 'running' ? null : cache.tools.get(tool);
    if (!normalized) {
      normalized = { ...tool };
      // Complete snapshots remain suitable for archive/handoff; only the UI
      // projection below defers large receipts to the on-demand IPC endpoint.
      if (tool.state !== 'running') cache.tools.set(tool, normalized);
    }
    return { ...(bounded ? toolDetail.project(tool) : normalized), after: Math.max(0, mapped) };
  });
  const rawMetrics = metrics.finish();
  const failure = state.lastStopReason === 'error' &&
    modelErrors.describe(state.lastAssistantError, state.lastErrorAfterToolResult, state.lastErrorLocalOnly);
  const result = {
    // Accounting must include hidden audit/tool-only responses and every
    // continuation receipt. The presentation transcript intentionally merges
    // or hides these rows and cannot be used as a financial ledger.
    ...(!bounded ? { usageReceipts: accountingReceipts(state, cache) } : {}),
    status: deriveStatus(state),
    statusText: statusText(state),
    modelRetry: state.modelRetry ? { ...state.modelRetry } : null,
    // ?????????????????????????? role ?????????????????????????????????
    messages,
    // Bounded owners use history.messageIndices. Full snapshots have no raw
    // index map and are also persisted as visible runtime-handoff prefixes.
    turnMetrics: bounded ? rawMetrics : rawMetrics.map(row => ({ ...row,
      fromMessage: visibleAfter[Math.max(0, row.fromMessage)], toMessage: visibleAfter[row.toMessage] })),
    tools,
    toolPreparations: preparation.list(state).filter(row => cursor === null || row.after >= startRawIndex && row.after < messageEnd)
      .map(row => ({ ...row, after: Math.max(0,
      (bounded ? visibleAfter.get(row.after) : visibleAfter[row.after]) ?? messages.length - 1) })),
    notices: state.notices.map((item) => ({
      message: item.message, level: item.level, count: item.count,
      at: item.at, scope: item.scope,
    })),
    usage: state.usage,
    contextUsage: state.contextUsage,
    pendingUi: state.pendingUi,
    completion: {
      reason: state.lastStopReason,
      rawReason: state.rawStopReason,
      ...(state.lastModelFailure && state.lastStopReason === 'error' ? { modelFailure: state.lastModelFailure } : {}),
      incomplete: deriveStatus(state) === 'incomplete',
      incompleteReason: state.incompleteReason || (state.lastStopReason === 'length' ? 'length' : ''),
      error: failure?.publicText || modelErrors.forDisplay(state.lastAssistantError, 200, state.lastErrorAfterToolResult, state.lastErrorLocalOnly),
      // Recovery must not parse localized display text (network errors have no HTTP code).
      retryable: failure?.retryable === true,
      authExpired: failure?.authExpired === true,
      protocolIssue: state.protocolIssue ? {
        code: state.protocolIssue.code,
        count: state.protocolIssue.count,
        parameters: state.protocolIssue.parameters,
      } : null,
    },
  };
  if (bounded) {
    result.history = {
      ...(taskPage?.before ? { toolPageBefore: taskPage.before } : {}),
      truncated: startRawIndex > 0 || messageEnd < state.messages.length || !taskPage && state.tools.length > tools.length,
      totalMessages: state.messages.length,
      totalTools: state.tools.length,
      loadedMessages: messages.length,
      loadedTools: tools.length,
      messageStart: startRawIndex, messageEnd,
      messageLimit, messageIndices,
      ...leadingSubmission(state.messages, rawMetrics, messageIndices[0], state.leadingTurn),
    };
  }
  if (state.archivePrefix) {
    const offset = state.archivePrefix.messages;
    const leading = state.leadingTurn;
    const archive = { ...(leading ? { leadingUser: { sentAt: leading.sentAt, submissionId: leading.submissionId, installOnly: leading.installOnly } } : {}),
      totalMessages: offset + state.messages.length,
      totalTools: state.archivePrefix.tools + state.tools.length,
      messageIndices: messageIndices.map(index => offset + index),
      turnMetrics: rawMetrics.map(row => ({ ...row, fromMessage: offset + row.fromMessage, toMessage: offset + row.toMessage })) };
    if (bounded) {
      Object.assign(result.history, { totalMessages: archive.totalMessages, totalTools: archive.totalTools,
        messageStart: offset + startRawIndex, messageEnd: offset + messageEnd, messageIndices: archive.messageIndices, truncated: true });
      result.turnMetrics = archive.turnMetrics;
    } else result.archiveWindow = archive;
  }
  return result;
}

module.exports = { snapshot, mergeContinuation };
