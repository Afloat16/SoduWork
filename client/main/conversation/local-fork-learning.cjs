'use strict';

const { digestSnapshot } = require('./session-memory');
const { completedReply } = require('./local-fork-text.cjs');
const { sensitive, extract, rank } = require('./local-fork-recall.cjs');

function summary(snapshot, sessionId, inherited) {
  const messages = snapshot?.messages || [];
  const index = messages.findLastIndex(item => item.role === 'user');
  const last = messages.at(-1);
  if (index < 0 || !completedReply(last) ||
      snapshot.tools?.some(tool => !['done', 'completed', 'error', 'failed', 'cancelled', 'canceled'].includes(tool.state))) return;
  const digest = digestSnapshot({ ...snapshot, messages: messages.slice(index) }, sessionId, { deviceChatContext: true });
  if (!digest?.completed) return;
  const { goal, outcomes: result } = digest.fields;
  if (!goal || !result || goal === result || sensitive(goal) || sensitive(result) ||
      /^(?:继续|好的?|谢谢|你好|再试一次|continue|ok|hi|thanks)[。！! .]*$/i.test(goal) ||
      inherited.some(([q, a]) => q === goal && a === result)) return;
  return { goal, result };
}

function observe(handle, save, inherited) {
  let active = false;
  const subscribe = handle.subscribe || handle.on;
  if (!subscribe) return;
  const off = subscribe.call(handle, event => {
    if (!event || event.mediaArtifact || event.recovered) return;
    const type = event.type || event.kind;
    if (['turn.started', 'turn-dequeued', 'started'].includes(type)) { active = true; return; }
    if (!active || !/^(?:turn\.(?:completed|failed|paused|cancelled)|turn-finished|settled|failed|cancelled|aborted|goal-paused|goal-paused-by-user)$/.test(type)) return;
    active = false;
    if (event.error || !['turn.completed', 'turn-finished', 'settled'].includes(type)) return;
    try {
      const snapshot = handle.uiSnapshot?.({ messageLimit: 80, toolLimit: 160 }) || handle.snapshot();
      const work = summary(snapshot, handle.sessionId, inherited);
      if (work) save(work);
    } catch { /* A failed optional digest must not cause a second submission. */ }
  });
  Object.defineProperty(handle.ui, 'memorySubscription', {
    value: () => { active = false; off?.(); }, enumerable: false, writable: true, configurable: true,
  });
}

// Scan one authorized archive page at a time. Text is re-read, never cached in the draft index.
function matches(messages, query, sessionId) {
  const candidates = [];
  let turn = 0;
  for (const item of messages) {
    if (item.role !== 'user') continue;
    turn++;
    for (const fact of extract(item.text)) candidates.push({ ...fact, turn, sessionId });
  }
  if (!query) return candidates;
  const exact = candidates.filter(item => item.text.includes(query));
  const ranked = rank(query, candidates).filter(item => !item.text.includes(query));
  return [...exact, ...ranked];
}

module.exports = { observe, summary, matches };
