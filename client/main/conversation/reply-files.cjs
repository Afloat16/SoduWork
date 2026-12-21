'use strict';

// A reply may open a source file without making it a deliverable, dependency,
// transferable file or editable workspace path.
const path = require('node:path');
const crypto = require('node:crypto');
const { portablePath, excludedName } = require('./portable-workspace');
const { DEFAULTS } = require('./file-change-journal');
const versions = require('./artifact-versions.cjs');
const { redact } = require('./import-redaction');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const sourceType = /\.(?:[cm]?jsx?|[cm]?tsx?|py|css|scss|less|vue|svelte|ya?ml|sh|bash|sql|go|rs|java|kt|swift|rb|php|c|h|cpp|hpp|cs)$/i;

function eligible(relative) {
  try { portablePath(relative); } catch { return false; }
  return sourceType.test(relative) && !relative.split('/').some(part => part.startsWith('.') || excludedName(part) ||
    /(?:^|[-_.])(?:credentials?|secrets?|passwords?|tokens?|auth|configs?|settings|service[-_]account|private[-_]key)(?:[-_.]|$)/i.test(part));
}

function references(root, message) {
  if (!root || message?.role !== 'assistant' || !message.done || message.taskId ||
      message.scope && message.scope !== 'normal') return;
  const { answer } = require('./delivery-selection').turn({ messages: [{ role: 'user' }, message] });
  if (!answer) return;
  // Only explicit Markdown destinations and inline code. No prose or basename guesses.
  const refs = require('./delivery-contract').replyReferences(root, answer, [], () => true);
  const names = new Set([...refs.linked, ...refs.named].map(file => path.relative(root, file).split(path.sep).join('/')));
  return { names, answerHash: hash(answer) };
}

function safeSource(root, { relative, bytes }) {
  const name = path.join(root, relative);
  try {
    require('../plugin-resources').assertNoLinks(root, name);
    const stat = require('node:fs').lstatSync(name);
    return stat.isFile() && stat.nlink === 1 && stat.size === bytes.length;
  } catch { return false; }
}

function capture(root, journal, snapshot, archive) {
  if (journal.failedTurn || journal.truncated || !journal.turnId || !Number.isSafeInteger(journal.userMessageIndex) ||
      journal.userMessageIndex < 0 || !journal.files.some(file => eligible(file.path))) return [];
  const messages = snapshot.messages || [];
  const user = messages.findLastIndex(m => m.role === 'user');
  if (user < 0 || messages[user].submissionId && messages[user].submissionId !== journal.turnId) return [];
  const refs = references(root, messages.slice(user + 1).findLast(m => m.role === 'assistant'));
  if (!refs?.names.size) return [];
  const archived = new Set((archive?.versions || []).filter(v => v.turnId === journal.turnId).map(v => v.relative));
  const result = [];
  let total = 0;
  for (const { action, path: relative, after } of journal.files) {
    if (!refs.names.has(relative) || !eligible(relative) || archived.has(relative) ||
        !['created', 'modified'].includes(action) || after?.path !== relative || !after.exists ||
        after.isBinary || after.textTruncated || typeof after.text !== 'string' || after.text.includes('\0') ||
        after.size > DEFAULTS.maxTextBytes || total + after.size > DEFAULTS.maxTotalTextBytes) continue;
    const bytes = Buffer.from(after.text);
    if (bytes.length !== after.size || hash(bytes) !== after.hash || redact(after.text) !== after.text) continue;
    total += bytes.length;
    result.push({ turnId: journal.turnId, userMessageIndex: journal.userMessageIndex, relative,
      sha256: after.hash, answerHash: refs.answerHash, bytes });
  }
  return result;
}

// Reconcile the absolute user boundary and final assistant reply, including
// bounded pages. A copied web dependency alone cannot nominate a file.
function index(id, root, snapshot, archive, stored) {
  const byUser = new Map(), result = new Map();
  const add = file => {
    if (!eligible(file.relative) || !Number.isSafeInteger(file.userMessageIndex) || file.userMessageIndex < 0 ||
        !file.turnId || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > DEFAULTS.maxTextBytes ||
        !/^[a-f0-9]{64}$/.test(file.sha256)) return;
    if (!byUser.has(file.userMessageIndex)) byUser.set(file.userMessageIndex, []);
    byUser.get(file.userMessageIndex).push(file);
  };
  for (const version of archive?.versions || []) {
    const { source, turnId, relative, sha256, metadata } = version;
    if (!version.resource || source?.sessionId !== id || !source.completedTurn || source.failedTurn ||
        source.pendingTurn || source.requirementTurn || source.turnId !== turnId || version.supersededBy ||
        metadata?.relative !== relative || version.versionId !== versions.versionId(turnId, relative, sha256)) continue;
    add({ turnId, relative, sha256, size: metadata.size, userMessageIndex: source.userMessageIndex, version });
  }
  for (const file of stored) add(file);
  if (!byUser.size) return result;
  const { messages = [], history = {} } = snapshot;
  const absolute = i => history.messageIndices?.[i] ?? (history.messageStart || 0) + i;
  let position = history.leadingUserMessageIndex, submission = history.leadingUserSubmissionId;
  let assistant = -1;
  for (let i = 0; i <= messages.length; i++) {
    const message = messages[i];
    if (message && message.role !== 'user') {
      if (message.role === 'assistant') assistant = i;
      continue;
    }
    const files = byUser.get(position);
    if (files && assistant >= 0 && (message || history.nextIsUser !== false ||
        history.messageEnd === history.totalMessages)) {
      const refs = references(root, messages[assistant]);
      const candidates = new Map();
      for (const file of files) {
        if (!refs?.names.has(file.relative) || file.answerHash && file.answerHash !== refs.answerHash ||
            submission && file.turnId !== submission && !/^(?:pi-history|turn):/.test(file.turnId)) continue;
        candidates.set(file.relative, candidates.has(file.relative) ? null : file);
      }
      for (const file of candidates.values()) {
        if (!file) continue;
        const messageIndex = absolute(assistant);
        const token = hash(JSON.stringify([id, position, messageIndex, refs.answerHash, file.turnId, file.relative, file.sha256]));
        result.set(token, { file, link: { token, messageIndex, relative: file.relative } });
      }
    }
    position = absolute(i);
    submission = message?.submissionId;
    assistant = -1;
  }
  return result;
}

async function read(profile, id, store, file) {
  let bytes;
  if (file.version) {
    const { root, stamp } = await versions.proof(profile, id, file.version);
    bytes = await require('./device-artifact-archive.cjs').readVersion(root, file.relative, stamp);
  } else bytes = await store.replyFileBytes(id, file);
  if (!bytes || bytes.length !== file.size || hash(bytes) !== file.sha256 || bytes.includes(0)) throw Error('历史原件已变化');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (redact(text) !== text) throw Error('无法读取历史原件');
  return text;
}

module.exports = { capture, safeSource, index, read };
