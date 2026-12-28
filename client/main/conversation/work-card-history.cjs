'use strict';

// A passive view of one device archive. Never spread a saved seed, submission,
// receipt or file into this projection: those can all carry operation data.
const metadata = require('./metadata-snapshot.cjs');
const { redact } = require('./import-redaction');
const { isLocalHistoryRow } = require('./local-history-store.cjs');
const PREFIX_BYTES = 256 * 1024;
const phases = new Set(['draft', 'loading', 'submitting', 'succeeded', 'cancelled', 'error', 'submitted']);
const text = value => typeof value === 'string' ? value : '';
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const strings = values => Array.isArray(values) ? values.filter(value => typeof value === 'string') : [];
function fields(value) {
  const result = {};
  if (!value || typeof value !== 'object') return result;
  for (const name of ['title', 'note', 'priority', 'due', 'kind', 'visibility', 'triageStage',
    'assigneeName', 'warn', 'every', 'runAt', 'onceAt', 'timeZone', 'startDate', 'endDate', 'customRule',
    'monthDayPolicy', 'status', 'result', 'pendingChange']) {
    if (text(value[name])) result[name] = name === 'warn' || name === 'result' ? redact(value[name]) : value[name];
  }
  for (const name of ['check', 'checklist', 'acceptance', 'acceptanceCriteria', 'tags']) {
    const items = strings(value[name]);
    if (items.length) result[name] = items;
  }
  for (const name of ['atHour', 'atMinute', 'weekday', 'retryLimit', 'retryDelayMinutes']) {
    if (Number.isSafeInteger(value[name])) result[name] = value[name];
  }
  for (const name of ['weekdays', 'monthDays']) {
    if (Array.isArray(value[name])) result[name] = value[name].filter(Number.isSafeInteger);
  }
  for (const name of ['enabled', 'gone', 'flow']) {
    if (typeof value[name] === 'boolean') result[name] = value[name];
  }
  const who = text(value.who?.name) || text(value.who?.requested) || text(value.who);
  if (who) result.who = who;
  return result;
}
function project(card) {
  const state = card.state || {};
  const receipt = state.receipt && fields(state.receipt);
  // A card can predate creation by days. Only the receipt has the confirmed
  // creation time. Older display prefixes without it stay undated.
  if (receipt && card.actionId === 'work.requirement.create') {
    const value = state.receipt.createdAt;
    const createdAt = typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:[T ][\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?$/.test(value)
      ? Date.parse(value) : number(value);
    if (createdAt > 0) receipt.createdAt = createdAt;
  }
  const after = card.seed?.transcriptAnchor?.after;
  const phase = phases.has(state.phase) ? state.phase : 'draft';
  const files = Array.isArray(card.files) ? card.files : [];
  const names = files.map(file => text(file?.name)).filter(Boolean);
  const attachments = Array.isArray(state.receipt?.attachments) ? state.receipt.attachments : [];
  for (const file of attachments) {
    const name = text(file?.filename);
    if (name && !names.includes(name)) names.push(name);
  }
  return { id: card.id, actionId: card.actionId, revision: number(card.revision),
    createdAt: number(card.createdAt), updatedAt: number(card.updatedAt), prompt: text(card.prompt),
    seed: Number.isSafeInteger(after) && after >= -1 ? { transcriptAnchor: { after } } : {},
    state: { phase, draft: fields(state.draft || state), proposal: fields(state.proposal),
      ...(receipt ? { receipt } : {}), error: redact(text(state.error)) },
    files: names.slice(0, 32).map(name => ({ name })) };
}
function displayCards(cards) {
  return cards.filter(card => card && typeof card.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(card.id) &&
    typeof card.actionId === 'string' && /^work\.[a-zA-Z0-9._-]{1,100}$/.test(card.actionId)).map(project);
}

// Keep a small display copy ahead of attachment bytes in large archives. It
// commits atomically with the actual cards. Small archives need no duplication.
function encode(header, cards, maxBytes) {
  const plain = JSON.stringify({ ...header, cards });
  const size = Buffer.byteLength(plain);
  if (size <= PREFIX_BYTES || size > maxBytes || !cards.some(card => card.files?.length)) return plain;
  const prefix = JSON.stringify({ ...header, display: displayCards(cards) });
  if (Buffer.byteLength(prefix) + 16 > PREFIX_BYTES || size + Buffer.byteLength(prefix) > maxBytes) return plain;
  return prefix.slice(0, -1) + plain.slice(plain.indexOf(',"cards":'));
}

// The caller resolves aliases and excludes deleted/remote records from the
// device index first. No account, token, runtime, or save queue is involved.
async function read(app, row, file, maxBytes, onDraft) {
  const workOnly = row.workOnly === true && !row.nativeSessionStarted && !(row.count > 0) && !(row.localHistoryMessageCount > 0);
  const result = { sessionId: row.id, cards: [], workOnly, revision: '' };
  if (!isLocalHistoryRow(row)) return result;
  try {
    const root = app.getPath('userData');
    let snapshot = await metadata.readAsync(root, file, { prefix: true, maxBytes: PREFIX_BYTES, maxFileBytes: maxBytes, singleLink: true });
    let source = snapshot.bytes.toString('utf8');
    const offset = source.indexOf(',"cards":');
    const projected = offset > 0 && source.slice(0, offset).includes(',"display":');
    if (projected) source = source.slice(0, offset) + '}';
    else if (snapshot.byteLength > snapshot.bytes.length) {
      // Older archives keep file bodies inline. Read only this conversation,
      // without normalizing drafts, decoding attachments or migrating it on read.
      snapshot = await metadata.readAsync(root, file, { maxBytes, singleLink: true });
      source = snapshot.bytes.toString('utf8');
    }
    const saved = JSON.parse(source);
    const cards = projected ? saved.display : saved.cards;
    if (saved.version !== 1 || saved.sessionId !== row.id || !Array.isArray(cards)) throw Error('Invalid work card history');
    // The display copy is just as untrusted as a legacy record.
    result.cards = displayCards(cards);
    result.revision = snapshot.revision;
    // Keep this private header out of the shared projection. The desktop
    // reader checks ownership after its last asynchronous read.
    if (workOnly && saved.draftSelection) {
      const { owner, draftSelection, draftSelectionRevision } = saved;
      onDraft?.({ owner, draftSelection, draftSelectionRevision });
    }
  } catch (error) {
    if (error.code !== 'ENOENT' || workOnly) result.warning = '工作卡片暂时无法读取，请重新打开会话';
  }
  return result;
}

module.exports = { read, encode, project };
