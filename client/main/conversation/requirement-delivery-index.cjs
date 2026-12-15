'use strict';

// Display-only metadata from authenticated business receipts. Neither a filename
// in the workspace nor an identifier in this index grants access to file bytes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const empty = () => ({ tasks: {}, indexedTaskIds: [] });
const MAX_BYTES = 4 * 1024 * 1024;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(value) &&
  !Object.hasOwn(Object.prototype, value) && value !== 'prototype';

function target(app, hub, owner, conversationId) {
  if (!app?.getPath || !hub || !owner || !conversationId) return null;
  const root = app.getPath('userData');
  const key = crypto.createHash('sha256').update(JSON.stringify([hub.replace(/\/+$/, ''), owner, conversationId])).digest('hex');
  const dir = path.join(root, 'requirement-delivery-index'), file = path.join(dir, key + '.json');
  assertNoLinks(root, file);
  return { dir, file };
}

function project(taskId, conversationId, rows) {
  const out = new Map();
  for (const row of rows) {
    const meta = row?.evidenceMeta || {};
    const category = meta.category || row?.category;
    if (row?.taskId !== taskId || !id(row.id) || meta.conversationId !== conversationId ||
        !id(meta.identifier) || (meta.submissionId && !id(meta.submissionId)) || row.role !== 'output' ||
        row.sourceRef !== 'conversation:' + conversationId || !['primary', 'supporting'].includes(category) ||
        typeof row.filename !== 'string' || !row.filename || row.filename.length > 600) continue;
    const digest = meta.sha256 || row.sha256;
    const sha256 = typeof digest === 'string' && /^[a-f0-9]{64}$/i.test(digest) ? digest : '';
    out.set(row.id, { id: row.id, taskId, role: 'output', filename: row.filename, category,
      size: Math.max(0, Number(row.size) || 0), createdAt: Number(row.createdAt) || 0, sha256,
      sourceRef: 'conversation:' + conversationId,
      evidenceMeta: { conversationId, identifier: meta.identifier, ...(meta.submissionId ? { submissionId: meta.submissionId } : {}),
        round: Math.max(0, Number(meta.round) || 0), category, sha256 } });
  }
  return [...out.values()];
}

function read(app, hub, owner, conversationId) {
  try {
    const t = target(app, hub, owner, conversationId);
    if (!t) return empty();
    const stat = fs.lstatSync(t.file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) return empty();
    const data = JSON.parse(fs.readFileSync(t.file, 'utf8'));
    if (data.version !== 1 || !data.tasks || !Array.isArray(data.indexedTaskIds)) return empty();
    const result = empty();
    for (const [taskId, rows] of Object.entries(data.tasks)) if (id(taskId) && Array.isArray(rows))
      result.tasks[taskId] = project(taskId, conversationId, rows);
    result.indexedTaskIds = data.indexedTaskIds.filter(taskId => id(taskId) && Object.hasOwn(result.tasks, taskId));
    return result;
  } catch (_) { return empty(); }
}

function save(app, hub, owner, conversationId, taskId, rows, complete = false, beforeRefresh = []) {
  if (!id(taskId) || (rows !== null && !Array.isArray(rows))) return [];
  const t = target(app, hub, owner, conversationId);
  if (!t) return [];
  const next = project(taskId, conversationId, rows || []);
  if (rows && !complete && !next.length) return [];
  const data = read(app, hub, owner, conversationId);
  if (!rows && !data.indexedTaskIds.includes(taskId)) return [];
  const previous = data.tasks[taskId] || [], wasComplete = data.indexedTaskIds.includes(taskId);
  if (!rows) data.indexedTaskIds = data.indexedTaskIds.filter(value => value !== taskId);
  // Preserve outputs acknowledged while a full list request was in flight.
  const seen = new Set(beforeRefresh.map(row => row.id));
  const base = complete ? previous.filter(row => !seen.has(row.id)) : previous;
  data.tasks[taskId] = project(taskId, conversationId, [...base, ...next]);
  if (complete && !data.indexedTaskIds.includes(taskId)) data.indexedTaskIds.push(taskId);
  const visible = data.tasks[taskId];
  if (rows && wasComplete === data.indexedTaskIds.includes(taskId) &&
      JSON.stringify(previous) === JSON.stringify(visible)) return visible;
  let serialized = JSON.stringify({ version: 1, ...data });
  if (Buffer.byteLength(serialized) > MAX_BYTES) {
    // A very large index can be displayed from the authorized response. A
    // partial saved list must still permit a later backfill of those outputs.
    if (!wasComplete) return visible;
    data.tasks[taskId] = previous;
    data.indexedTaskIds = data.indexedTaskIds.filter(value => value !== taskId);
    serialized = JSON.stringify({ version: 1, ...data });
  }
  fs.mkdirSync(t.dir, { recursive: true, mode: 0o700 });
  const temp = path.join(t.dir, crypto.randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, t.file);
  } finally { fs.rmSync(temp, { force: true }); }
  return visible;
}

module.exports = { read, save, project };
