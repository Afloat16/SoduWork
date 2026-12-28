'use strict';

const { display, MAX_MESSAGE_BYTES } = require('./history-message.cjs');
const { epoch } = require('./message-time');
const { packageAuthoring } = require('../../core/named-deliverables');
const { previewRef } = require('../pi-session/attachment-contract');
const inputAttachments = require('./presented-input-attachments.cjs');

// Passive history never constructs a runtime or imports source credentials.
// Retain only indexes, cursors and fixed-size attachment reference digests between window reads.
async function create({ row, read, readWindow, initialLimit, historyPreview = false, deriveInputRefs = false, allowContinuation = false, requirementPreview = false, ownerHistoryPreview = false, previewReason = '', previewReasonCode, choice,
  pendingUserTail, canForkOnDevice = false, unconfirmedUserTail = false, retiredTools = false, historyOutputTaskIds = [] }) {
  const MAX_BYTES = 8 * 1024 * 1024;
  let closed = false, pending, indexed = false;
  const entries = [], streams = new Map(), presentedInputs = inputAttachments.create();
  const adapterId = choice?.adapterId || row.adapterId || 'pi';
  let value = { messages: [], tools: [], status: 'idle', adapterId,
    ...(historyOutputTaskIds.length ? { historyOutputTaskIds } : {}),
    displayName: (adapterId === row.adapterId && row.displayName) ||
      require('../agent-runtime/runtime-catalog').runtime(adapterId)?.displayName || adapterId,
    modelSelection: choice?.name ? { name: choice.name, ...(choice.providerId ? { providerId: choice.providerId } : {}), model: { id: choice.name, label: choice.label,
      ...(choice.unavailable ? { unavailable: true } : {}), ...(choice.missing ? { missing: true } : {}) } } : {},
    ...(choice?.reasoningEffort ? { thinking: { level: choice.reasoningEffort } } : {}),
    accessControl: { mode: 'readonly', capabilities: [] },
    execution: { readOnly: true, localReplica: true,
      ...(canForkOnDevice ? { canForkOnDevice: true } : {}), ...(historyPreview ? {
      ...(requirementPreview ? { requirementPreview: true } : {}),
      ...(ownerHistoryPreview ? { ownerHistoryPreview: true } : {}),
      ...(choice?.legacyAccess ? { legacyAccess: true } : {}),
      ...(choice?.accessMode ? { continuationAccess: { adapterId, mode: choice.accessMode } } : {}),
      canContinueOnDevice: allowContinuation && row.historyContentState === 'available' } : {}) }, localReplica: true };
  if (historyPreview && previewReasonCode) value.historyRecovery = {
    mode: 'device-history', incomplete: true, reasonCode: previewReasonCode, reason: previewReason };
  else if (value.execution.canContinueOnDevice && pendingUserTail) value.historyRecovery = {
    mode: 'device-history', reasonCode: 'HISTORY_UNDISPATCHED_USER_TAIL', pendingUserText: pendingUserTail.text,
    pendingUserDigest: pendingUserTail.marker.digest,
    reason: '发送未确认' };
  else if (value.execution.canContinueOnDevice && retiredTools) value.historyRecovery = {
    mode: 'device-history', reasonCode: 'HISTORY_RETIRED_TOOL_RECEIPT', reason: '部分工具的执行结果未确认。可以继续发送消息，重试前请先核对已有成果。' };
  else if (unconfirmedUserTail) value.historyRecovery = { mode: 'device-history', incomplete: true,
    reasonCode: 'HISTORY_UNCONFIRMED_USER_TAIL', reason: '已保留最后一条用户消息，暂时无法确认执行底座是否收到。为避免重复执行，当前只能查看。' };
  else if (['missing', 'partial', 'unresolved-tools'].includes(row.historyContentState)) value.historyRecovery = {
    mode: row.historyContentState === 'missing' ? 'metadata-only' : 'device-history',
    bodyMissing: row.historyContentState === 'missing', incomplete: true,
    reason: row.historyContentState === 'missing' ? '仅剩会话标题，正文文件已丢失，无法恢复原会话内容' :
      previewReason || (row.historyContentState === 'unresolved-tools' ? '历史中有工具缺少终结回执，结果尚未确认，暂时只能查看，不能恢复执行或迁移' : '仅保存了部分历史，无法完整恢复执行上下文'),
  };
  else if (historyPreview && previewReason) value.historyRecovery = { mode: 'device-history', reason: previewReason };
  if (historyPreview && row.hasArchivedOutputs) value.hasArchivedOutputs = true;
  if (historyPreview && row.artifactBackupIncomplete) value.artifactBackupIncomplete = true;
  const keyFor = (page, item, cursor, index) => page.format === 'events'
    ? 'stream:' + String(item.streamId || item.id || cursor + ':' + index)
    : 'message:' + cursor + ':' + index;
  const nativePreview = historyPreview && row.deviceHistory && !row.importedHistory && !requirementPreview;
  const displayOptions = { nativePreview, wholeNativeMessage: Boolean(nativePreview && readWindow && row.historyContentState === 'available') };
  function window(limit, total = () => entries.length, entryAt = index => entries[index], priorUser = {}) {
    const messages = new Map(); let bytes = 2;
    function apply(entry, item) {
      const evicted = [];
      const old = messages.get(entry.index);
      if (old?.historyDisplayTruncated && item.delta === true) return evicted;
      const input = { ...item, id: entry.id, done: !displayOptions.wholeNativeMessage || item.done !== false,
        text: item.delta === true ? (old?.text || '') + (item.text || '') : item.text || '' };
      if (deriveInputRefs && input.role === 'user' && Array.isArray(input.attachments)) {
        input.attachments = input.attachments.map(file => !file?.previewRef && typeof file?.path === 'string' && inputAttachments.openable(file)
          ? { ...file, previewRef: previewRef(file.path) } : file);
      }
      const { row: message, size } = display(input, MAX_MESSAGE_BYTES * (requirementPreview ? 2 : 1), requirementPreview, displayOptions);
      // Account for the JSON array brackets and separators sent over IPC.
      bytes += size - (old ? Buffer.byteLength(JSON.stringify(old)) : 0) + (!old && messages.size ? 1 : 0);
      messages.set(entry.index, message);
      while (messages.size > limit || bytes > MAX_BYTES) {
        const first = messages.keys().next().value, removed = messages.get(first);
        bytes -= Buffer.byteLength(JSON.stringify(removed)) + (messages.size > 1 ? 1 : 0); messages.delete(first);
        evicted.push(first);
      }
      return evicted;
    }
    return { apply, has: index => messages.has(index), snapshot(end = total(), pageRevision) {
      const indices = [...messages.keys()].sort((a, b) => a - b);
      const visible = indices.map(index => messages.get(index));
      const tools = row.importedHistory || row.deviceHistory || row.cached ? visible.flatMap((message, after) =>
        (Array.isArray(message.historyTools) ? message.historyTools : []).map(tool => ({ ...tool, after }))) : [];
      const first = entryAt(indices[0]), leadingUserSentAt = first?.turnStartedAt;
      const leadingUser = first && !first.isUser && Number.isSafeInteger(first.userIndex) && entryAt(first.userIndex);
      const leadingSubmission = first && !first.isUser && (leadingUser ? leadingUser.submissionId : priorUser.userSubmissionId);
      const publicMessages = visible.map(message => {
        if (!Object.hasOwn(message, 'historyTools')) return message;
        const { historyTools, ...publicMessage } = message;
        return publicMessage;
      });
      const hasInputs = presentedInputs.remember(publicMessages);
      return { ...value, messages: publicMessages, tools, history: {
        totalMessages: total(), messageLimit: limit, pageBytes: bytes, messageIndices: indices,
        messageStart: indices[0] ?? end, messageEnd: end, truncated: indices.length < total(),
        // A different handle must issue its own read before opening attachments from this page.
        ...(pageRevision && !hasInputs ? { pageRevision } : {}),
        ...(!first?.isUser && Number.isSafeInteger(first?.userIndex) ? { leadingUserMessageIndex: first.userIndex } : {}),
        ...(leadingUserSentAt ? { leadingUserSentAt } : {}),
        ...(first && !first.isUser && (leadingUser ? leadingUser.installOnly : priorUser.userInstallOnly) ? { leadingInstallOnly: true } : {}),
        ...(leadingSubmission ? { leadingUserSubmissionId: leadingSubmission } : {}),
        ...(end < total() && entryAt(end)?.isUser ? { nextIsUser: true } : {}) } };
    } };
  }
  async function index(limit) {
    entries.length = 0; streams.clear();
    const output = window(limit); let after = 0, turnStartedAt = 0, userIndex;
    while (!closed) {
      const page = await read(row.id, { after, offset: after, limit: 200 });
      for (const [position, item] of (page.items || []).entries()) {
        const key = keyFor(page, item, after, position);
        let entry = streams.get(key);
        const fresh = !entry;
        if (fresh) {
          if (item.role === 'user') { turnStartedAt = epoch(item.sentAt); userIndex = entries.length; }
          entry = { index: entries.length, id: String(item.streamId || item.id || key), pages: new Set(),
            isUser: item.role === 'user', installOnly: item.role === 'user' && packageAuthoring(item.plugins), turnStartedAt, userIndex, ...(item.role === 'user' && item.submissionId ? { submissionId: item.submissionId } : {}) };
          entries.push(entry); streams.set(key, entry);
        }
        entry.pages.add(after);
        // A late delta of an evicted stream does not become a new message.
        if (fresh || output.has(entry.index)) output.apply(entry, item);
      }
      if (page.nextCursor == null) break;
      if (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= after) throw Error('Local history cursor did not advance');
      after = page.nextCursor;
    }
    if (!closed) { indexed = true; value = output.snapshot(); }
  }
  async function expand(limit, end) {
    const range = entries.slice(Math.max(0, end - limit), end);
    const selected = new Set(range.map(entry => entry.index));
    const cursors = new Set();
    for (const entry of range) for (const cursor of entry.pages) cursors.add(cursor);
    const output = window(limit), evicted = new Set();
    for (const after of [...cursors].sort((a, b) => a - b)) {
      if (closed) return;
      const page = await read(row.id, { after, offset: after, limit: 200 });
      for (const [position, item] of (page.items || []).entries()) {
        const entry = streams.get(keyFor(page, item, after, position));
        if (!entry || !selected.has(entry.index) || evicted.has(entry.index)) continue;
        // The byte bound may evict an older selected message; retain its index
        // so a later delta cannot return a partial prefix to the renderer.
        for (const index of output.apply(entry, item)) evicted.add(index);
      }
    }
    if (!closed) return output.snapshot(end);
  }
  async function indexedWindow(limit, end, toolBefore) {
    const page = await readWindow(limit, end, toolBefore);
    if (closed) return;
    const positions = new Map(), output = window(limit, () => page.total, i => positions.get(i), page);
    let userIndex = page.userIndex, turnStartedAt = page.turnStartedAt;
    for (const [offset, item] of page.items.entries()) {
      const index = page.start + offset, isUser = item.role === 'user';
      if (isUser) { userIndex = index; turnStartedAt = epoch(item.sentAt); }
      const entry = { index, id: String(item.streamId || item.id || 'message:' + index), isUser, userIndex, turnStartedAt, installOnly: isUser && packageAuthoring(item.plugins), ...(isUser && item.submissionId ? { submissionId: item.submissionId } : {}) };
      positions.set(index, entry); output.apply(entry, item);
    }
    positions.set(page.end, { isUser: page.nextIsUser });
    const result = output.snapshot(page.end, page.pageRevision);
    if (page.toolPageBefore) result.history.toolPageBefore = page.toolPageBefore;
    if (page.turnMetrics) result.turnMetrics = page.turnMetrics;
    else delete result.turnMetrics;
    return result;
  }
  async function loadHistory(options = {}) {
    const minimum = requirementPreview && options.toolBefore ? 1 : (initialLimit || 80);
    const limit = Math.min(2000, Math.max(minimum, Number(options.messageLimit) || 100));
    const previous = pending;
    const job = (async () => {
      if (previous) await previous;
      if (closed) return;
      if (readWindow) {
        const explicit = Number.isSafeInteger(options.messageEnd) && options.messageEnd >= 0;
        if (!explicit && !initialLimit && value.history?.messageLimit === limit) return;
        const result = await indexedWindow(limit, explicit ? options.messageEnd : undefined, options.toolBefore);
        if (explicit) return result;
        if (result) value = result;
        return;
      }
      if (!indexed) await index(limit);
      if (closed) return;
      if (Number.isSafeInteger(options.messageEnd) && options.messageEnd >= 0)
        return expand(limit, Math.min(options.messageEnd, entries.length));
      if (limit !== value.history.messageLimit) {
        const expanded = await expand(limit, entries.length);
        if (expanded) value = expanded;
      }
    })();
    pending = job;
    try { return await job; } finally { if (pending === job) pending = null; }
  }
  await loadHistory({ messageLimit: initialLimit });
  const ref = historyPreview ? 'local-history-preview-' + require('node:crypto').randomUUID() : 'local-history-' + row.id;
  return { ref, sessionId: row.id, adapterId: value.adapterId, historyPreview,
    localReplica: true, readOnly: true, ui: { mode: 'readonly', title: row.title || '', capabilities: [] },
    snapshot: () => value, uiSnapshot: () => value, historyRow: () => row, loadHistory,
    hasPresentedInputAttachment: (token, size) => !closed && presentedInputs.has(token, size),
    status: () => 'idle', on: () => () => {}, inFlight: () => false,
    close: async () => { closed = true; streams.clear(); presentedInputs.clear(); entries.length = 0; return true; },
    send: async () => ({ ok: false, accepted: false, reason: '本地历史为只读，请使用当前账号新建会话继续' }),
    stop: async () => ({ ok: false, reason: '本地历史没有正在执行的任务' }) };
}
module.exports = { create };
