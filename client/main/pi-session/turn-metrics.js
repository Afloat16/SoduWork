'use strict';
const { epoch } = require('../conversation/message-time');

// Match ChatStatus's output/thinking counter. Input and cached input are not
// part of this presentation metric; usageReceipts remains the billing ledger.
function outputTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const read = keys => {
    for (const key of keys) {
      if (usage[key] == null || usage[key] === '') continue;
      const value = Number(usage[key]);
      if (Number.isFinite(value) && value >= 0) return value;
    }
    return null;
  };
  const input = read(['input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']);
  const total = read(['total', 'totalTokens', 'total_tokens']);
  const output = read(['output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']);
  const reasoning = read(['reasoning', 'reasoningTokens', 'reasoning_tokens', 'output_reasoning_tokens', 'thinking_tokens']);
  if (output !== null) {
    if (reasoning === null) return Math.round(output);
    if (total !== null && input !== null) {
      const cache = Object.hasOwn(usage, 'input')
        ? (read(['cacheRead', 'cacheReadTokens']) || 0) + (read(['cacheWrite', 'cacheWriteTokens']) || 0) : 0;
      return Math.round(Math.max(output, total - input - cache));
    }
    return Math.round(output + reasoning);
  }
  if (total !== null && input !== null) return Math.max(0, Math.round(total - input));
  if (reasoning !== null) return Math.round(reasoning);
  const details = usage.output_tokens_details || usage.outputTokensDetails || usage.completion_tokens_details || {};
  const nested = Number(details.reasoning_tokens ?? details.reasoningTokens ?? 0);
  return Number.isFinite(nested) && nested > 0 ? Math.round(nested) : null;
}

function userTurn(message, index) {
  return { fromMessage: index, sentAt: epoch(message.sentAt), endedAt: 0, outcome: message.turnOutcome,
    tokens: 0, count: 0, complete: true, known: true };
}
function addAssistant(turn, message, complete) {
  turn.count++;
  turn.complete = turn.complete && complete;
  turn.endedAt = epoch(message.completedAt);
  const tokens = outputTokens(message.usage);
  turn.known = turn.known && tokens !== null;
  turn.tokens += tokens || 0;
}

// Reuse the raw snapshot traversal so a first bounded snapshot does not scan
// unrelated history. Only a turn cut by the window needs its earlier receipts.
function collector(state, cache, start, end = state.messages.length) {
  const messages = state.messages, tail = messages[messages.length - 1];
  const previous = cache.turnMetrics;
  // Live updates alternate between a full snapshot and a small UI window.
  // A complete aggregation already contains every turn that intersects a
  // page, including turns cut by either edge. Keep just the last slice.
  const unchanged = previous && previous.messages === messages && previous.count === messages.length &&
    previous.revision === state.usageRevision && previous.leadingTurn === state.leadingTurn &&
    previous.tail === tail && previous.tailDone === tail?.done && previous.tailAt === tail?.completedAt &&
    previous.pending.every(message => message.done !== true);
  if (unchanged && previous.start === start && previous.end === end) {
    return { visit() {}, finish: () => previous.rows };
  }
  if (unchanged && previous.start === 0 && previous.end === messages.length) {
    if (previous.page?.start !== start || previous.page.end !== end) {
      const rows = previous.rows;
      let low = 0, high = rows.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (rows[mid].toMessage < start) low = mid + 1;
        else high = mid;
      }
      let until = low;
      while (until < rows.length && rows[until].fromMessage < end) until++;
      previous.page = { start, end, rows: end > start ? rows.slice(low, until) : [] };
    }
    const page = previous.page;
    return { visit() {}, finish: () => page.rows };
  }

  const rows = [], pending = [];
  let turn = state.leadingTurn?.metrics ? { ...state.leadingTurn.metrics, outcome: state.leadingTurn.turnOutcome } :
    state.leadingTurn?.turnOutcome ? { fromMessage: 0, sentAt: 0, endedAt: 0,
    outcome: state.leadingTurn.turnOutcome, tokens: 0, count: 0, complete: true, known: false } : null;
  function finishTurn(toMessage) {
    if (!turn || toMessage < start) return;
    rows.push({ fromMessage: turn.fromMessage, toMessage,
      ...(turn.outcome ? { outcome: turn.outcome.kind } : {}),
      // Persisted timestamps measure submit-to-finish wall time, not runtime
      // budget time (which may exclude permission waits).
      elapsedMs: turn.outcome ? turn.outcome.elapsedMs : turn.count && turn.complete && turn.sentAt && turn.endedAt >= turn.sentAt
        ? turn.endedAt - turn.sentAt : null,
      tokens: turn.count && turn.complete && turn.known ? turn.tokens : null });
  }
  function visit(message, index) {
    if (message?.role === 'user') {
      finishTurn(index - 1);
      turn = userTurn(message, index);
    } else if (turn && message?.role === 'assistant') {
      const complete = message.done === true;
      if (!complete) pending.push(message);
      addAssistant(turn, message, complete);
    }
  }
  if (start > 0 && messages[start]?.role !== 'user') {
    const prefix = [];
    for (let index = start - 1; index >= 0; index--) {
      const message = messages[index];
      prefix.push([message, index]);
      if (message?.role === 'user') break;
    }
    for (let index = prefix.length - 1; index >= 0; index--) visit(...prefix[index]);
  }
  function finish() {
    // A page can end midway through a tool-heavy turn. Only finish the
    // intersecting turn, using its actual final receipt even if it is off-page.
    let next = end;
    if (end > start && turn) {
      while (next < messages.length && messages[next]?.role !== 'user') {
        visit(messages[next], next);
        next++;
      }
      finishTurn(next - 1);
    }
    cache.turnMetrics = { messages, count: messages.length, start, end, revision: state.usageRevision,
      leadingTurn: state.leadingTurn, tail, tailDone: tail?.done, tailAt: tail?.completedAt, pending, rows };
    return rows;
  }
  return { visit, finish };
}

module.exports = { collector, userTurn, addAssistant };
