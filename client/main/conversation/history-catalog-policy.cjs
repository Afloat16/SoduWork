'use strict';

const access = require('./history-access');
const { assertNoLinks } = require('../plugin-resources');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const snapshots = require('./metadata-snapshot.cjs');
const partitions = require('./requirement-partitions.cjs');
const { automaticAccountCache } = require('./history-cache-policy.cjs');

// Only trusted, built-in readers contribute to catalog visibility. Keep their
// order stable so a snapshot has the same digest across client upgrades.
const sources = [
  { name: 'session-memory-bindings', evidence: 'binding' },
  { name: 'requirement-session-context', evidence: 'binding' },
  { name: 'conversation-runtime-segments', evidence: 'binding', read: readSegments },
  { name: 'conversation-history-owners', evidence: 'legacy' },
  { name: 'acceptance-session-context' },
  { name: 'conversation-handoffs' },
  { name: 'conversation-tasks' },
  { name: 'conversation-work-cards', read: readCards },
  { name: 'requirement-chat-partitions', maxBytes: partitions.MAX_BYTES },
];

function readSegments(app, file) {
  const segments = require('./runtime-segments');
  const { revision, record } = segments.snapshot(app, file, true);
  return record && { revision, value: segments.manifestIdentity(record) };
}

function readCards(app, file) {
  const { revision, summary } = require('./work-conversation-cards').protectionSnapshot(app, file);
  return { revision, value: summary };
}

function readJson(app, file, maxBytes = snapshots.MAX_BYTES) {
  try { return snapshots.read(app.getPath('userData'), file, { maxBytes }); }
  catch (_) {
    // Keep an unreadable entry so the session and its aliases fail closed.
    return { revision: 'unreadable', bytes: Buffer.alloc(0) };
  }
}

async function snapshot(app, { stampOnly = false } = {}) {
  // Verification needs the digest only. Release each file as the scan advances.
  const hash = crypto.createHash('sha256'), entries = stampOnly ? undefined : []; let inspected = 0;
  for (const { name, evidence, read = readJson, maxBytes } of sources) {
    const folder = path.join(app.getPath('userData'), name);
    let files;
    try {
      assertNoLinks(app.getPath('userData'), folder);
      files = fs.readdirSync(folder).sort();
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const result = read(app, path.join(folder, file), maxBytes);
      if (!result) continue;
      hash.update(name + '/' + file + ':' + result.revision + '\n');
      // The contents and revision must come from the same file read.
      entries?.push(Object.hasOwn(result, 'value') ? { name, file, evidence, value: result.value }
        : { name, file, evidence, bytes: result.bytes });
      if (++inspected % 100 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  }
  return { stamp: hash.digest('hex'), entries };
}

async function ownerEvidence(entries) {
  const records = new Map(); let count = 0;
  for (const entry of entries) {
    if (!entry.evidence) continue;
    const id = entry.file.slice(0, -5);
    if (!records.has(id)) records.set(id, { records: [], legacy: null });
    let value;
    try {
      // Reuse the same decoded record for ownership and visibility checks.
      if (!Object.hasOwn(entry, 'value')) entry.value = JSON.parse(entry.bytes.toString('utf8'));
      value = entry.value;
    } catch (_) { value = { owner: '' }; }
    if (entry.evidence === 'legacy') records.get(id).legacy = value;
    else records.get(id).records.push(value || { owner: '' });
    if (++count % 100 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  const empty = { records: [], legacy: null };
  if (!records.size) return () => empty;
  return id => records.get(crypto.createHash('sha256').update(String(id)).digest('hex')) || empty;
}

function create(app) {
  async function checker(captured, entries) {
    const checked = { ...captured, ownership: await ownerEvidence(entries) };
    const visibility = access.catalogChecker(app, checked, entries);
    const visible = partitions.filter(app, entries);
    return item => !item.ownership.automaticAccountCache && visible(item) &&
      visibility({ ...item.ownership, historyAliasIds: item.historyAliasIds });
  }

  function readable(row, captured) {
    if (automaticAccountCache(row) || !partitions.filter(app)(row)) return false;
    try { access.assertDeviceReadable(app, row.id, captured, row); return true; }
    catch (_) { return false; }
  }

  function readableSet(rows, captured) {
    const allowed = partitions.filter(app), ordinary = [], visible = new Set();
    for (const row of rows) {
      if (automaticAccountCache(row) || !allowed(row)) continue;
      // The batch reader uses sessionId first. Keep logical-ID authorization
      // for a projection whose execution handle has a different identity.
      if (row.sessionId && row.sessionId !== row.id) {
        if (readable(row, captured)) visible.add(row);
      } else ordinary.push(row);
    }
    for (const row of access.authorizedRows(app, ordinary, captured.identity, true, captured)) visible.add(row);
    return visible;
  }

  return { snapshot: options => snapshot(app, options), checker, readable, readableSet };
}

module.exports = { create };
