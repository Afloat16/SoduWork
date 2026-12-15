'use strict';

const delivery = require('../conversation/delivery-contract');
const selection = require('../conversation/delivery-selection');

// Goal workers keep their internal scopes in the transcript. Only this audit
// projection may nominate their completed, explicit file links for verification.
function fromReply(cwd, snapshot, scanned, options = {}) {
  const original = delivery.fromReply(cwd, snapshot, scanned);
  if (!options.enabled || scanned.truncated || original.delivery?.warnings?.length ||
      ['manifest', 'conversation'].includes(original.delivery?.source)) return original;
  if (delivery.readManifest(cwd)?.invalid) return original;
  const messages = snapshot?.messages;
  const { fromMessage, requestFrom } = options;
  if (!Array.isArray(messages) || !Number.isSafeInteger(fromMessage) || fromMessage < 0 ||
      !Number.isSafeInteger(requestFrom) || requestFrom < 0 || requestFrom > fromMessage) return original;
  // Do not search backwards for an older success when the latest reply failed.
  const answerIndex = messages.findLastIndex((row, index) => index >= fromMessage && row.role === 'assistant');
  const answer = messages[answerIndex];
  if (!answer || answer.done !== true || !['goal-execution', 'goal-review'].includes(answer.scope)) return original;
  const userIndex = messages.findIndex((row, index) =>
    index >= requestFrom && index < answerIndex && row.role === 'user');
  if (userIndex < 0) return original;
  const request = [options.goal?.goal, options.goal?.acceptance].filter(Boolean).join('\n');
  if (!request.trim()) return original;
  const indexOf = index => snapshot.history?.messageIndices?.[index] ?? (snapshot.history?.messageStart || 0) + index;
  const projected = { ...snapshot,
    messages: [{ ...messages[userIndex], text: request }, { ...answer, scope: 'normal' }],
    history: { ...snapshot.history, messageStart: 0, messageIndices: [indexOf(userIndex), indexOf(answerIndex)] },
  };
  const text = selection.turn(projected).answer;
  if (!text) return original;
  const references = delivery.replyReferences(cwd, text, delivery.replyFiles(cwd, projected, scanned));
  if (!references.linked.size) return original;
  // Filename mentions alone are not new declarations in this bounded repair.
  return delivery.fromReply(cwd, projected, scanned, { ...references, named: new Set() });
}

module.exports = { fromReply };
