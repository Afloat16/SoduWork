'use strict';

const crypto = require('node:crypto');
const { mergeNativeEvidence } = require('./history-evidence.cjs');
const agentSource = require('./agent-source.cjs');
const { epoch } = require('./message-time');

function ordinaryPiReply(message) {
  return message?.role === 'assistant' && message.sourceAgent?.agentId === 'pi' && message.scope === 'normal' &&
    !message.taskId && !message.taskOutputKey && Array.isArray(message.blocks);
}

// Pi trims each displayed text block and merges explicitly marked automatic
// continuations from the same agent. Native reasoning and tool positions stay intact.
function piDisplayReply(messages, start, limit = messages.length, earliest = start) {
  let first = messages[start];
  if (!ordinaryPiReply(first)) return null;
  // The raw transcript omits rows with no text. Their empty text blocks
  // still contribute a newline when Pi merges a marked continuation.
  while (start > earliest && first.continuation === true) {
    const previous = messages[start - 1];
    if (!ordinaryPiReply(previous) || previous.legacyAcpPlan || previous.nativeStatusOnly ||
        !agentSource.same(previous.sourceAgent, first.sourceAgent)) break;
    first = previous;
    start--;
  }
  const parts = [];
  let end = start, changed = false;
  do {
    for (const block of messages[end].blocks) {
      if (block?.kind !== 'text' || typeof block.text !== 'string') continue;
      const text = block.text.trimStart();
      if (text !== block.text) changed = true;
      parts.push(text);
    }
    end++;
  } while (end < limit && messages[end]?.continuation === true && ordinaryPiReply(messages[end]) &&
    agentSource.same(first.sourceAgent, messages[end].sourceAgent));
  return changed || end > start + 1 ? { text: parts.join('\n'), start, end } : null;
}

// Only these presentation facts may accompany public text. Never copy a raw
// receipt, tool argument or provider error into the display index.
function presentation(message, tools) {
  const source = message.presentation || message;
  const field = message.role === 'user' ? 'sentAt' : 'completedAt';
  const at = epoch(source[field]);
  const result = at ? { [field]: at } : {};
  if (message.role === 'assistant') {
    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    const last = blocks.findLastIndex(block => block?.kind === 'toolcall' ||
      typeof block?.text === 'string' && block.text.trim());
    if (source.incomplete === true || last >= 0 && (blocks[last].done === false || blocks[last].kind !== 'text' &&
        blocks[last].kind !== 'toolcall')) result.incomplete = true;
    // A same-message tool can precede the answer in a merged Pi continuation.
    // Unpositioned tools are conservatively treated as following the text.
    const preceding = tools?.length ? new Set() : null;
    if (preceding && blocks[last]?.kind === 'text') {
      for (let i = 0; i < last; i++) {
        if (blocks[i]?.kind === 'toolcall' && blocks[i].toolCall?.id) preceding.add(blocks[i].toolCall.id);
      }
    }
    if (blocks[last]?.kind === 'toolcall' ||
        tools?.some(tool => !['done', 'error'].includes(tool.state) || !preceding.has(tool.id)))
      result.stopReason = 'toolUse';
    else if (typeof source.stopReason === 'string' && /^(tool_?use|tool_?calls?|error|aborted|cancelled|canceled|length|max_tokens)$/i.test(source.stopReason))
      result.stopReason = source.stopReason;
    else if (message.errorMessage) result.stopReason = 'error';
  }
  if (message.presentation) {
    if (Number.isFinite(source.elapsedMs) && source.elapsedMs >= 0) result.elapsedMs = source.elapsedMs;
    if (['interrupted', 'stopped'].includes(source.outcome)) result.outcome = source.outcome;
  }
  return result;
}

function conversationTranscriptEntries(messages, { includeNativeSource = false, includePresentation = false,
  turnMetrics, tools, piDisplayRanges, prefixLength = messages?.length } = {}) {
  const visible = [];
  const toolsByMessage = new Map();
  if (includePresentation && Array.isArray(tools)) for (const tool of tools) {
    if (!Number.isSafeInteger(tool?.after)) continue;
    if (!toolsByMessage.has(tool.after)) toolsByMessage.set(tool.after, []);
    toolsByMessage.get(tool.after).push(tool);
  }
  const metrics = includePresentation && Array.isArray(turnMetrics)
    ? new Map(turnMetrics.map(row => [row?.fromMessage, row])) : null;
  let userIndex = -1, userPosition = -1;
  function finishTurn(end) {
    const metric = metrics?.get(userIndex);
    if (userPosition < 0 || !metric || metric.toMessage !== end) return;
    const last = visible.at(-1).presentation;
    if (Number.isFinite(metric.elapsedMs) && metric.elapsedMs >= 0) last.elapsedMs = metric.elapsedMs;
    if (['interrupted', 'stopped'].includes(metric.outcome)) last.outcome = metric.outcome;
  }
  let rangeIndex = 0;
  for (let index = 0; index < (messages?.length || 0); index++) {
    const sourceIndex = index, message = messages[index];
    if (!message || !['user', 'assistant'].includes(message.role)) continue;
    // Runner displays the user's input during local preparation. Until
    // native submission begins it can still be cancelled without a journal.
    if (message.role === 'user' && message.runnerPreparing === true) continue;
    // Legacy ACP plan notifications originally appeared as tool activity. They
    // are visible in native replay but were never independent dialogue entries.
    if (message.role === 'assistant' && (message.legacyAcpPlan === true || message.nativeStatusOnly === true)) continue;
    // The renderer reads the user's full text; Pi may truncate its display
    // blocks for large pastes. Assistant text comes from the public blocks.
    let text = message.text;
    if ((message.role === 'assistant' || !text) && Array.isArray(message.blocks) && message.blocks.length) {
      text = message.blocks.filter(block => block?.kind === 'text' && typeof block.text === 'string')
        .map(block => block.text).join('\n');
    }
    const range = piDisplayRanges?.[rangeIndex];
    if (Array.isArray(range) && range[0] === index) {
      rangeIndex++;
      const end = range[1];
      if (Number.isSafeInteger(end) && end > index && end <= prefixLength && end <= messages.length) {
        const reply = piDisplayReply(messages, index, end);
        if (reply?.end === end) { text = reply.text; index = end - 1; }
      }
    }
    if (includePresentation && message.role === 'user') {
      finishTurn(index - 1);
      userIndex = index;
      userPosition = typeof text === 'string' && text.length ? visible.length : -1;
    }
    const fields = includePresentation ? presentation(messages[index], toolsByMessage.get(index)) : null;
    if (typeof text !== 'string' || !text.length) {
      // A hidden tool, reasoning block or draft must not turn preceding
      // progress into a final reply. An empty usage receipt is harmless.
      if (fields && message.role === 'assistant' && visible.at(-1)?.role === 'assistant' && (userIndex < 0 || userPosition >= 0)) {
        const prior = visible.at(-1).presentation;
        if (fields.stopReason) prior.stopReason = fields.stopReason;
        if (fields.incomplete || messages[index].done === false) prior.incomplete = true;
      }
      continue;
    }
    const entry = { role: message.role, text };
    if (includeNativeSource) {
      entry.sourceIndex = sourceIndex;
      if (typeof message.id === 'string') entry.id = message.id;
      if (message.userTextUntrimmed === true) entry.userTextUntrimmed = true;
    }
    if (includePresentation) entry.presentation = fields;
    if (message.role === 'assistant' && typeof messages[index].done === 'boolean') entry.done = messages[index].done;
    visible.push(entry);
  }
  finishTurn(messages?.length - 1);
  return visible;
}

function conversationTranscriptMessages(messages) {
  return conversationTranscriptEntries(messages).map(({ role, text }) => ({ role, text }));
}

function encode({ role, text }, draft = false) {
  return JSON.stringify(draft ? { role, text, done: false } : { role, text });
}

function eligible(row, id) {
  if (!row || row.id !== id || row.deleted) return false;
  const data = mergeNativeEvidence(JSON.parse(row.data));
  return !data.cached && !data.source && !data.sourceLocalId && !data.sourceSessionId && !data.sourceClientId &&
    !data.importDigest && !data.importedHistory && !data.deviceTransferId && !data.historyProtection &&
    !data.workOnly && data.adapterId !== 'account-sync' && (!data.location || data.location === 'local') &&
    (!data.locationMode || data.locationMode === 'local');
}

function hash(previous, data) {
  return crypto.createHash('sha256').update(previous).update(data).digest('hex');
}

function entriesDigest(entries, includeDraftState = false) {
  return entries.reduce((digest, entry) => hash(digest, encode(entry, includeDraftState && entry.done === false)), '');
}

// The caller has aligned the two representations. Keep both commitments since
// the independent dialogue and native history can split assistant text differently.
function recoveryTail(dialogue, verifiedNativeMessages) {
  const prefix = conversationTranscriptMessages(verifiedNativeMessages);
  if (!prefix.length || dialogue.at(-1)?.role !== 'user') return null;
  return { digest: entriesDigest(dialogue, true), prefixDigest: entriesDigest(prefix), prefixLength: prefix.length };
}

// Replaying the same checkpoint can omit native receipts and timestamps.
// Preserve those display hints until a newer answer or a different text arrives.
function retainTailHints(current, stored) {
  let saved;
  try { saved = JSON.parse(stored); }
  catch { return; }
  if (!saved) return;
  const prior = presentation({ role: current.role, presentation: saved });
  const fields = current.presentation;
  if (prior.sentAt) fields.sentAt = prior.sentAt;
  if (prior.completedAt && fields.completedAt > prior.completedAt) return;
  if (prior.completedAt) fields.completedAt = prior.completedAt;
  if (prior.elapsedMs !== undefined) fields.elapsedMs ??= prior.elapsedMs;
  if (prior.outcome) fields.outcome ??= prior.outcome;
  if (saved.nativeReceipt === true)
    current.presentation = { ...(fields.completedAt ? { completedAt: fields.completedAt } : {}), ...prior, nativeReceipt: true };
  const start = epoch(saved.turnStartedAt);
  if (start) current.presentation.turnStartedAt = start;
}

function create(db, exact, transaction) {
  const tail = db.prepare('SELECT position,data,presentation FROM conversation_transcript WHERE replica=? ORDER BY position DESC LIMIT 1');
  const storedPrefix = db.prepare('SELECT digest FROM conversation_transcript WHERE replica=? AND position=?');
  const tipDigest = db.prepare('SELECT digest FROM conversation_transcript WHERE replica=? ORDER BY position DESC LIMIT 1');
  const supplyTime = db.prepare(`UPDATE conversation_transcript SET presentation=? WHERE replica=? AND position=?
    AND (presentation IS NULL OR presentation='{}')`);
  const write = db.prepare(`INSERT INTO conversation_transcript(replica,position,data,digest,presentation) VALUES(?,?,?,?,?)
    ON CONFLICT(replica,position) DO UPDATE SET data=excluded.data,digest=excluded.digest,presentation=excluded.presentation
    WHERE conversation_transcript.digest<>excluded.digest OR conversation_transcript.presentation IS NOT excluded.presentation`);
  const select = db.prepare('SELECT position,data,digest FROM conversation_transcript WHERE replica=? ORDER BY position');

  function saveConversationTranscript(id, messages, { expectedRevision, expectedCatalogRevision, expectedTransferId, pendingTailDigest } = {}) {
    const next = conversationTranscriptEntries(messages, { includePresentation: true });
    const bytes = next.reduce((sum, message) => sum + Buffer.byteLength(message.text), 0);
    if (bytes > 128 * 1024 * 1024) throw Error('Conversation transcript exceeds the local history limit');
    return transaction(() => {
      const row = exact(id);
      if (!eligible(row, id) || expectedTransferId !== '' || row.revision !== expectedRevision ||
          row.catalog_revision !== expectedCatalogRevision) return { ok: false, stale: true };
      // Retyping the exact old text can make the optimistic display look like
      // a valid append. Its first native receipt still owns this replacement.
      if (pendingTailDigest && tipDigest.get(id)?.digest === pendingTailDigest) return { ok: true, unchanged: true };
      if (!next.length) return { ok: true, unchanged: true };
      const last = tail.get(id), start = last?.position || 0;
      if (last && next.length <= start) return { ok: false, diverged: true };
      let digest = '';
      // The prefix digest verifies every preceding message without rereading
      // their text from SQLite or rewriting rows on each streaming update.
      for (let i = 0; i < start; i++) digest = hash(digest, encode(next[i]));
      if (start && digest !== storedPrefix.get(id, start - 1)?.digest) return { ok: false, diverged: true };
      const old = last ? JSON.parse(last.data) : null;
      if (old) {
        if (hash(digest, last.data) !== storedPrefix.get(id, start)?.digest) throw Error('Conversation transcript checksum mismatch');
        const current = next[start];
        // Pi's terminal event may correct or hide an earlier displayed draft.
        // Only the explicit streaming tail can settle to different text. A
        // new user message also proves that a now-hidden draft's turn ended.
        const settledDraft = old.done === false && (current.done === true || current.role === 'user' || start < next.length - 1);
        const extendsText = old.role === current.role && (old.text === current.text ||
          (old.role === 'assistant' && current.text.startsWith(old.text)));
        if (!extendsText && !settledDraft) return { ok: false, diverged: true };
        if (old.role === current.role && old.text === current.text) retainTailHints(current, last.presentation);
      }
      // A user timestamp can arrive after the first assistant checkpoint.
      // The prefix was verified above. Fill only a missing time and bind the
      // cached page revision to that change even when the answer is unchanged.
      const prompt = next.findLastIndex(entry => entry.role === 'user');
      const sentAt = next[prompt]?.presentation.sentAt;
      if (sentAt && prompt < start && supplyTime.run(JSON.stringify({ sentAt }), id, prompt).changes)
        next.at(-1).presentation.turnStartedAt = sentAt;
      for (let i = start; i < next.length; i++) {
        const draft = i === next.length - 1 && next[i].done === false && (i !== start || !old || old.done === false);
        const data = encode(next[i], draft);
        digest = hash(digest, data);
        write.run(id, i, data, digest, JSON.stringify(next[i].presentation));
      }
      return { ok: true };
    });
  }

  function conversationTranscript(id, { includeDraftState = false } = {}) {
    if (!eligible(exact(id), id)) return [];
    const messages = [];
    let digest = '';
    for (const row of select.iterate(id)) {
      digest = hash(digest, row.data);
      if (row.position !== messages.length || row.digest !== digest)
        throw Object.assign(Error('Conversation transcript checksum mismatch'), { code: 'TRANSCRIPT_CHECKSUM_MISMATCH' });
      const { role, text, done } = JSON.parse(row.data);
      messages.push({ role, text, ...(includeDraftState && done === false ? { done } : {}) });
    }
    return messages;
  }
  // Called inside the native archive transaction. A changed input is allowed
  // only if both the original dialogue and the newly signed prefix still match.
  function reconcileNativeTail(id, marker, { messages, tools, turnMetrics }) {
    if (!Number.isSafeInteger(marker.prefixLength) || marker.prefixLength < 1) return;
    if (tipDigest.get(id)?.digest !== marker.digest) return;
    const old = conversationTranscript(id, { includeDraftState: true });
    if (old.at(-1)?.role !== 'user') return;
    const next = conversationTranscriptEntries(messages, { includePresentation: true, tools, turnMetrics });
    if (next[marker.prefixLength]?.role !== 'user' ||
        entriesDigest(next.slice(0, marker.prefixLength)) !== marker.prefixDigest) return;
    let digest = '';
    let changed = false;
    for (let i = 0; i < next.length; i++) {
      const draft = i === next.length - 1 && next[i].done === false;
      const data = encode(next[i], draft);
      digest = hash(digest, data);
      if (!changed) changed = old[i]?.role !== next[i].role || old[i].text !== next[i].text || (old[i].done === false) !== draft;
      // A repeated prompt can have identical text and a new submission time.
      if (changed || i >= marker.prefixLength) write.run(id, i, data, digest, JSON.stringify(next[i].presentation));
    }
    if (next.length < old.length)
      db.prepare('DELETE FROM conversation_transcript WHERE replica=? AND position>=?').run(id, next.length);
  }
  function conversationTranscriptDigest(id) {
    return eligible(exact(id), id) ? tipDigest.get(id)?.digest : undefined;
  }
  return { saveConversationTranscript, conversationTranscript, conversationTranscriptDigest, reconcileNativeTail };
}

module.exports = { conversationTranscriptEntries, conversationTranscriptMessages, presentation, entriesDigest, piDisplayReply, recoveryTail, create };
