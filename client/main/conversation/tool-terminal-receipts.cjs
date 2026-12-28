'use strict';

const SETTLED_TOOLS = new Set(['done', 'completed', 'error', 'failed', 'cancelled', 'canceled']);
const missingReceipt = tool => tool.phase !== 'preparing' && !SETTLED_TOOLS.has(tool.state);
const unresolvedTools = snapshot => (snapshot?.tools || []).filter(missingReceipt)
  .map(tool => ({ id: tool.id, callId: tool.callId || tool.id, name: tool.name || '', reason: 'missing-terminal-receipt' }));

function hasUnresolvedTools(history) {
  return Boolean(history?.coverage?.unresolvedTools?.length || history?.snapshot?.tools?.some(missingReceipt));
}

// The footer belongs to the last turn of the full snapshot. Keep the warning
// when a legacy tool has no reliable position. Recovery still checks all turns.
function hasUnresolvedToolsInLatestTurn(snapshot) {
  const start = snapshot.messages.findLastIndex(message => message.role === 'user');
  return snapshot.tools.some(tool => missingReceipt(tool) &&
    (!Number.isSafeInteger(tool.after) || tool.after < 0 || tool.after >= start));
}

module.exports = { unresolvedTools, hasUnresolvedTools, hasUnresolvedToolsInLatestTurn };
