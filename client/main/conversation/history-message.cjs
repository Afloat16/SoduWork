'use strict';

// Passive text archives and runtime snapshots share the same renderer contract.
// Existing structured blocks remain authoritative; do not duplicate their prose.
function project(message) {
  if (message?.role !== 'assistant' || (Array.isArray(message.blocks) && message.blocks.length) ||
      typeof message.text !== 'string' || !message.text) return message;
  return { ...message, blocks: [{ index: 0, kind: 'text', text: message.text,
    done: message.done !== false, toolCall: null }] };
}

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_REPLAY_BYTES = 128 * 1024 * 1024;
const omission = '单条历史消息过大，请在原执行底座查看完整内容';
const bytes = value => Buffer.byteLength(JSON.stringify(value));

function excerpt(text) {
  if (typeof text !== 'string') return '';
  const edge = 4096;
  if (text.length <= 2 * edge) return text;
  const end = edge - Number(/[\uD800-\uDBFF]/.test(text[edge - 1]));
  const start = text.length - edge + Number(/[\uDC00-\uDFFF]/.test(text[text.length - edge]));
  return text.slice(0, end) + '\n…\n' + text.slice(start);
}

// Only the IPC projection is shortened. Continuation and export read the original journal.
function display(message, budget = MAX_MESSAGE_BYTES, toolDetailsAvailable = false, { nativePreview, wholeNativeMessage } = {}) {
  let row = project(message);
  if (Object.hasOwn(row, 'plugins')) {
    // Historical plugin badges are presentation data, including on native
    // whole-message pages. Never return a stored execution grant or context.
    const { plugins, ...publicMessage } = row;
    const badges = row.role === 'user' ? require('./plugin-badges').publicBadges(plugins) : [];
    row = badges.length ? { ...publicMessage, plugins: badges } : publicMessage;
  }
  const largeText = typeof row.text === 'string' && row.text.length > budget;
  const largeResult = tool => typeof tool?.result === 'string' && tool.result.length > budget;
  let size = largeText || Array.isArray(row.historyTools) && row.historyTools.some(largeResult) ? Infinity : bytes(row);
  if (size <= budget) return { row, size };
  // Ordinary native history can group full tool results (including images) on
  // a short answer. Preserve that answer and expose compact terminal receipts.
  if (Array.isArray(row.historyTools) && row.historyTools.length) {
    const { brief } = require('../pi-session/requirement-tool-page.cjs');
    const tools = [];
    let remaining = Math.floor(budget / 2);
    for (let i = row.historyTools.length - 1; i >= 0; i--) {
      const tool = row.historyTools[i];
      if (!tool) continue;
      let summary = tool, cost = largeResult(tool) ? Infinity : bytes(tool) + 1;
      if (cost > 4096 && nativePreview) {
        // Ordinary native history can show the verified terminal output tail.
        // Its complete receipt stays in the archive used for continuation.
        const { detailsDeferred, detailVersion, ...projected } = require('../pi-session/tool-detail').project(tool);
        summary = detailsDeferred ? { ...projected, historyDetailsTruncated: true } : projected;
        cost = bytes(summary) + 1;
      }
      if (cost > (nativePreview ? remaining : 4096)) {
        summary = brief(tool);
        if (nativePreview) summary.historyDetailsTruncated = true;
        if (!toolDetailsAvailable) {
          delete summary.detailsDeferred;
          summary.result = require('../native-locale.cjs').translate(omission);
        }
        cost = bytes(summary) + 1;
      }
      if (cost > remaining) break;
      remaining -= cost;
      tools.push(summary);
    }
    row = { ...row, historyTools: tools.reverse() };
    size = largeText ? Infinity : bytes(row);
    if (size <= budget && tools.length === message.historyTools.length) return { row, size };
  }
  if (wholeNativeMessage) {
    // Materialized windows contain whole turns, including structured blocks.
    const shortened = { ...row, text: excerpt(row.text), historyDisplayTruncated: true };
    if (Array.isArray(row.blocks)) shortened.blocks = row.blocks.map(block =>
      typeof block?.text === 'string' && (!block.kind || block.kind === 'text')
        ? { ...block, text: excerpt(block.text) } : block);
    size = bytes(shortened);
    if (size <= budget) return { row: shortened, size };
  }
  const text = row.text || (Array.isArray(row.blocks) && row.blocks.find(block => block?.kind === 'text')?.text);
  const summary = { role: row.role === 'user' ? 'user' : 'assistant', done: true,
    text: excerpt(text), historyDisplayTruncated: true };
  for (const key of ['id', 'submissionId', 'sentAt', 'timestamp', 'completedAt', 'round', 'taskId', 'taskOutputKey', 'stopReason']) {
    const field = row[key];
    if (typeof field === 'string' && field.length <= 4096 || Number.isFinite(field)) summary[key] = field;
  }
  Object.assign(summary, require('./agent-source.cjs').fields(row.sourceAgent));
  if (Array.isArray(row.historyTools)) summary.historyTools = row.historyTools;
  const bounded = project(summary);
  if (Array.isArray(row.attachments) && bytes(row.attachments) + bytes(bounded) + 32 <= budget)
    bounded.attachments = row.attachments;
  if (row.plugins?.length && bytes(row.plugins) + bytes(bounded) + 16 <= budget)
    bounded.plugins = row.plugins;
  return { row: bounded, size: bytes(bounded) };
}

module.exports = { project, display, MAX_MESSAGE_BYTES, MAX_REPLAY_BYTES };
