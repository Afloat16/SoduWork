'use strict';
// A manifest commits the ordered hashes only after new segment data is durable.
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const snapshot = require('./metadata-snapshot.cjs');
const known = new WeakMap();
const active = new Map();
const fields = ['messages', 'tools', 'usageReceipts', 'turnMetrics'];
const SPLIT_BYTES = 256 * 1024;
const folder = manifest => manifest + '.parts';
const partPath = (manifest, hash) => path.join(folder(manifest), hash + '.part');

function validate(value) {
  if (!Array.isArray(value) || !value.length || value.length > 1001 ||
      value.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) throw Error('Invalid prefix manifest');
  return value;
}

function remember(prefix, manifest, owner, parts) {
  if (!active.has(manifest)) active.set(manifest, Symbol());
  known.set(prefix, { generation: active.get(manifest), owner, parts });
}

function check(manifest, prefix) {
  const saved = known.get(prefix);
  if (!saved || saved.generation !== active.get(manifest)) return;
  for (const hash of new Set(saved.parts)) {
    if (snapshot.digest(path.dirname(manifest), partPath(manifest, hash)).revision !== hash)
      throw Error('Conversation segment changed');
  }
}

function read(manifest, parts) {
  let prefix;
  for (const hash of parts) {
    const file = partPath(manifest, hash);
    const { bytes, revision } = snapshot.read(path.dirname(manifest), file,
      { maxBytes: Number.MAX_SAFE_INTEGER, maxFileBytes: Number.MAX_SAFE_INTEGER });
    if (revision !== hash) throw Error('Conversation segment changed');
    const part = JSON.parse(bytes);
    if (!part || typeof part !== 'object' || Array.isArray(part) ||
        fields.some(key => part[key] !== undefined && !Array.isArray(part[key]))) throw Error('Invalid conversation segment');
    if (!prefix) prefix = part;
    else for (const key of fields) {
      if (!part[key]) continue;
      prefix[key] ||= [];
      for (const row of part[key]) prefix[key].push(row);
    }
  }
  return prefix;
}

async function store(manifest, part, exact = false) {
  // The privacy migration for old monolithic records applies the same redaction
  // before any imported historical receipts become immutable.
  const clean = require('../local-model-privacy.cjs').cleanSegmentPrefix(part, { rememberMissing: !exact });
  const bytes = JSON.stringify(clean), hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (exact && bytes !== JSON.stringify(part)) throw Error('Prefix requires privacy migration');
  const dir = folder(manifest), file = partPath(manifest, hash);
  assertNoLinks(path.dirname(manifest), file);
  await fsp.mkdir(dir, { mode: 0o700, recursive: true });
  assertNoLinks(path.dirname(manifest), file);
  try {
    if (snapshot.digest(path.dirname(manifest), file).revision !== hash) throw Error('Conversation segment changed');
    return hash;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    const stream = await fsp.open(temp, 'wx', 0o600);
    try { await stream.writeFile(bytes); await stream.sync(); } finally { await stream.close(); }
    // Identical writers publish identical immutable bytes. Rename also works
    // on volumes that do not implement hard links.
    await fsp.rename(temp, file);
  } finally { await fsp.unlink(temp).catch(() => {}); }
  return hash;
}

async function encode(manifest, row, previous) {
  const prefix = row.prefix;
  if (!prefix) return row;
  if (process.env.SODUWORK_DISABLE_INCREMENTAL_SEGMENTS === '1') {
    // Readers always verify and materialize v2. A subsequent save can publish a
    // standalone v1 snapshot atomically, applying the same receipt redaction.
    return { ...row, version: 1, prefix: require('../local-model-privacy.cjs').cleanSegmentPrefix(prefix) };
  }
  const same = known.get(prefix), prior = previous && known.get(previous);
  let parts;
  if (same && same.generation === active.get(manifest) && same.owner === row.owner) parts = same.parts;
  else if (prior && prior.generation === active.get(manifest) && prior.owner === row.owner) {
    const delta = {};
    for (const key of fields) {
      const old = previous[key] || [], current = prefix[key] || [];
      if (old.length > current.length) throw Error('Invalid conversation prefix');
      if (current.length > old.length) delta[key] = current.slice(old.length);
    }
    parts = Object.keys(delta).length ? [...prior.parts, await store(manifest, delta)] : prior.parts;
  } else if (previous || row.deviceHistoryComplete === true && Buffer.byteLength(JSON.stringify(prefix)) >= SPLIT_BYTES)
    parts = [await store(manifest, prefix)];
  else return row; // Reading a v1 backup never requires converting it in place.
  validate(parts);
  const { prefix: unused, ...header } = row;
  return { ...header, version: 2, prefixParts: parts };
}

// Upgrade only lossless snapshots. A privacy migration or repair is a separate operation.
async function splitLegacy(manifest, row) {
  const { prefix, ...header } = row;
  if (!prefix || typeof prefix !== 'object' || Array.isArray(prefix) ||
      fields.some(key => prefix[key] !== undefined && !Array.isArray(prefix[key])) ||
      Buffer.byteLength(JSON.stringify(prefix)) < SPLIT_BYTES) return;
  const hash = await store(manifest, prefix, true);
  return {
    header: { ...header, version: 2, prefixParts: [hash] },
    intact() {
      const verified = snapshot.digest(path.dirname(manifest), partPath(manifest, hash));
      return verified.stat.nlink === 1n && verified.revision === hash;
    },
  };
}

async function remove(manifest) {
  active.delete(manifest);
  // A conversation that never switched runtimes has no manifest directory.
  // A missing parent means there is no prefix to reclaim.
  try { assertNoLinks(path.dirname(manifest), folder(manifest)); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await fsp.rm(folder(manifest), { recursive: true, force: true });
}
module.exports = { check, validate, read, encode, remember, remove, splitLegacy, SPLIT_BYTES };
