'use strict';

const { conversationTranscriptMessages, piDisplayReply } = require('./conversation-transcript.cjs');
const fail = () => { throw Error('无法核实分叉前的原始内容'); };
const { digest } = require('./local-fork-store.cjs');

function fingerprint(messages) {
  return digest(JSON.stringify(messages.map(m => [m.role, m.sentAt,
    m.attachments?.map(a => [a.name, a.size, a.type]),
    m.blocks?.map(b => [b.kind, b.text, b.toolCall?.name, b.toolCall?.arguments])])));
}

// Persist coordinates only. The source view issues fresh attachment and artifact references.
function origins(id, messages, plan, inherited = []) {
  const positions = inherited.slice();
  for (let start = 0; start <= plan.through;) {
    let end = start;
    while (end < plan.through && messages[end + 1].role !== 'user') end++;
    const user = messages[start];
    const names = user.attachments?.map(file => String(file.name || '附件').slice(0, 255));
    positions.push({ id, start, end, proof: fingerprint(messages.slice(start, end + 1)),
      ...(user.submissionId ? { submission: user.submissionId } : {}),
      ...(names?.length ? { names } : {}) });
    start = end + 1;
  }
  return positions.slice(-plan.turns.length);
}

function page(snapshot, row, from, to) {
  const indices = snapshot.history.messageIndices;
  const first = row.origins[from], last = row.origins[to - 1];
  if (!first || !last || from >= to) fail();
  const begin = indices.indexOf(first.start), limit = indices.indexOf(last.end) + 1;
  if (begin < 0 || limit <= begin || limit - begin !== last.end - first.start + 1) fail();
  const messages = snapshot.messages.slice(begin, limit);
  let cursor = 0;
  for (let i = from; i < to; i++) {
    const pos = row.origins[i], user = messages[cursor];
    if (pos.id !== first.id || pos.start !== first.start + cursor || user?.role !== 'user' ||
        pos.submission && user.submissionId && pos.submission !== user.submissionId) fail();
    const end = pos.end - first.start;
    if (end <= cursor || messages.slice(cursor + 1, end + 1).some(m => m.role !== 'assistant')) fail();
    if (pos.proof && fingerprint(messages.slice(cursor, end + 1)) !== pos.proof) fail();
    const answer = piDisplayReply(messages, end, end + 1, cursor)?.text ??
      conversationTranscriptMessages([messages[end]])[0]?.text;
    const text = conversationTranscriptMessages([user])[0]?.text || (user.attachments?.length ? '[附件]' : '');
    if (text !== row.turns[i][0] || answer !== row.turns[i][1]) fail();
    cursor = end + 1;
  }
  const tools = (snapshot.tools || []).filter(t => t.after >= begin && t.after < limit)
    .map(t => ({ ...t, after: t.after - begin }));
  return { messages, tools, localReplica: true, status: 'idle',
    history: { messageIndices: indices.slice(begin, limit), messageStart: first.start, messageEnd: last.end + 1 } };
}

async function open(row, to, history, check, attach) {
  if (!Number.isSafeInteger(to) || to < 1 || to > row.turns.length) fail();
  const last = row.origins?.[to - 1];
  if (!last) fail();
  await check(last.id);
  const view = await history.open(last.id, { historyPreview: true, allowContinuation: false }, false);
  try {
    if (!view?.historyPreview || !view.readOnly || view.sessionId !== last.id) fail();
    let from = to - 1;
    while (from > 0 && to - from < 25 && row.origins[from - 1]?.id === last.id &&
        row.origins[from - 1].end + 1 === row.origins[from].start) from--;
    const snap = await view.loadHistory({ messageEnd: last.end + 1, messageLimit: last.end + 1 - row.origins[from].start });
    while (from < to - 1 && row.origins[from].start < snap.history.messageStart) from++;
    const snapshot = page(snap, row, from, to);
    await check(last.id);
    return { from, snapshot, ref: attach(view), source: last.id };
  } catch (error) {
    await view?.close?.();
    throw error;
  }
}
module.exports = { origins, page, open };
