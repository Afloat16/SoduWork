'use strict';

/*
 * A small, transport-neutral description of files changed by one local turn.
 *
 * The execution adapters deliberately do not need to know whether a model
 * used an edit tool, a shell command, or a generated script.  We take a
 * bounded workspace snapshot before and after the turn and compare the
 * snapshots here.  The result is consumed by the UI and by cloud delivery;
 * it is not used to decide whether a turn succeeded.
 */
const crypto = require('node:crypto');
const { expandMacSystemAlias } = require('./directory-identity.cjs');
const { mtimeMs } = require('../file-stat-time.cjs');
const fs = require('node:fs');
const fsp = fs.promises;
const { publishedDirectory } = require('./delivery-workspace.cjs');
const path = require('node:path');

const SCHEMA_VERSION = 1;
// Limit speculative reads to four small files (normally at most 1 MiB).
const PREFETCH_FILES = 4;
const PREFETCH_BYTES = 256 * 1024;
const DEFAULTS = Object.freeze({
  maxFiles: 2000,
  maxDepth: 6,
  maxTextBytes: 1024 * 1024,
  maxHashBytes: 32 * 1024 * 1024,
  maxTotalTextBytes: 8 * 1024 * 1024,
});
const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', '.pi', 'node_modules', '__pycache__',
  '.venv', 'node-compile-cache', 'skills',
]);
const SKIP_EXT = new Set(['.tmp', '.part', '.crdownload', '.swp']);

function options(raw) { return { ...DEFAULTS, ...(raw || {}) }; }

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  const error = new Error('Workspace file snapshot was cancelled');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

function ignored(name) {
  return !name || name.startsWith('.') || name.startsWith('~$') ||
    SKIP_DIRS.has(name) || SKIP_EXT.has(path.extname(name).toLowerCase());
}

function safeRelative(root, full) {
  const rel = path.relative(root, full).split(path.sep).join('/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : '';
}

function isBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  for (const byte of sample) if (byte === 0) return true;
  return false;
}

function hash(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }

const mediaDigests = new Map();
async function mediaDigest(root, file, relative, size, guard) {
  require('../plugin-resources').assertNoLinks(root, file);
  const current = await fsp.lstat(file, {bigint:true});
  if (!current.isFile() || current.nlink !== 1n || current.size !== BigInt(size)) return null;
  const expected = require('./runtime-artifacts.cjs').stamp(current), key = expected.join(':');
  // Windows can report identical timestamps for consecutive same-sized writes.
  const cacheable = current.ino !== 0n && process.platform !== 'win32';
  if (cacheable && mediaDigests.get(file)?.key === key) return mediaDigests.get(file).sha;
  const sha = await require('./archive-shared-media.cjs').streamDigest(root, relative, expected, null, guard);
  if (sha && cacheable) {
    if (mediaDigests.size >= 128) mediaDigests.delete(mediaDigests.keys().next().value);
    mediaDigests.set(file, { key, sha });
  }
  return sha;
}

async function readBytes(full, signal) {
  try { return await fsp.readFile(full, signal ? { signal } : undefined); }
  catch (_) { throwIfAborted(signal); return null; }
}

// Prefetch only small files. Large files and media remain serial, as do
// text retention and media budget decisions in directory order.
async function prefetch({ full, relative }, opts) {
  throwIfAborted(opts.signal);
  let stat;
  try { stat = await fsp.stat(full); }
  catch (_) { throwIfAborted(opts.signal); return null; }
  throwIfAborted(opts.signal);
  let bytes;
  if (stat.size <= PREFETCH_BYTES && stat.size <= opts.maxHashBytes) {
    bytes = await readBytes(full, opts.signal);
    if (!bytes) return null;
  }
  return { full, relative, stat, bytes };
}

async function readFileRecord(root, full, relative, stat, opts, budget, prefetched) {
  throwIfAborted(opts.signal);
  const base = {
    path: relative,
    size: Number(stat.size) || 0,
    mtimeMs: Number(stat.mtimeMs) || 0,
    exists: true,
    isBinary: false,
    text: null,
    textTruncated: false,
  };
  // Large files keep metadata-only receipts unless an app can reference them.
  if (base.size > opts.maxHashBytes) {
    base.hash = `meta:${base.size}:${base.mtimeMs}`;
    const media = require('./archive-shared-media.cjs');
    if (media.possible(relative) && budget.media + base.size <= require('../../core/plugin-shared-media.cjs').MAX_BYTES) {
      budget.media += base.size;
      // App archives and their passive media can have strong journal receipts
      // without retaining hundreds of MiB in either memory or the journal.
      try {
        const digest = await mediaDigest(root, full, relative, base.size, () => throwIfAborted(opts.signal));
        if (digest) base.hash = digest;
      } catch { throwIfAborted(opts.signal); }
    }
    base.textTruncated = true;
    return base;
  }
  const bytes = prefetched || await readBytes(full, opts.signal);
  if (!bytes) return null;
  base.hash = hash(bytes);
  base.isBinary = isBinary(bytes);
  if (!base.isBinary && base.size <= opts.maxTextBytes && budget.used + bytes.length <= opts.maxTotalTextBytes) {
    base.text = bytes.toString('utf8');
    budget.used += bytes.length;
  } else if (!base.isBinary && base.size <= opts.maxTextBytes) {
    base.textTruncated = true;
  }
  return base;
}

async function walk(root, opts) {
  const files = new Map();
  const budget = { used: 0, media: 0 };
  let truncated = false;
  async function visit(dir, depth) {
    throwIfAborted(opts.signal);
    if (depth > opts.maxDepth || files.size >= opts.maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (_) { throwIfAborted(opts.signal); return; }
    const batch = [];
    async function flush() {
      const ready = await Promise.all(batch.map(item => prefetch(item, opts)));
      batch.length = 0;
      for (const item of ready) {
        if (!item) continue;
        const { full, relative, stat, bytes } = item;
        const record = await readFileRecord(root, full, relative, stat, opts, budget, bytes);
        if (record) files.set(relative, record);
      }
    }
    // Process files before descending into folders.  A cache directory must
    // not consume the complete cap before a report beside it is indexed.
    for (const ent of entries) {
      throwIfAborted(opts.signal);
      if (files.size >= opts.maxFiles) { truncated = true; break; }
      if (!ent.isFile() || ignored(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const relative = safeRelative(root, full);
      if (!relative) continue;
      batch.push({ full, relative });
      if (batch.length >= PREFETCH_FILES || files.size + batch.length >= opts.maxFiles) await flush();
    }
    if (batch.length) await flush();
    if (files.size >= opts.maxFiles) { truncated = true; return; }
    for (const ent of entries) {
      throwIfAborted(opts.signal);
      if (!ent.isDirectory() || ignored(ent.name) || publishedDirectory(root, dir, ent.name)) continue;
      // Symlinks are not Dirent directories, so they cannot escape cwd.
      await visit(path.join(dir, ent.name), depth + 1);
      if (files.size >= opts.maxFiles) { truncated = true; break; }
    }
  }
  await visit(root, 0);
  return { files, truncated };
}

async function snapshot(cwd, rawOptions) {
  const opts = options(rawOptions);
  throwIfAborted(opts.signal);
  if (!String(cwd || '').trim()) {
    return { schemaVersion: SCHEMA_VERSION, cwd: '', files: {}, truncated: false, capturedAt: Date.now() };
  }
  let root;
  try { root = await fsp.realpath(path.resolve(String(cwd || ''))); } catch (_) {
    throwIfAborted(opts.signal);
    return { schemaVersion: SCHEMA_VERSION, cwd: '', files: {}, truncated: false, capturedAt: Date.now() };
  }
  let stat;
  try { stat = await fsp.stat(root); }
  catch (_) {
    throwIfAborted(opts.signal);
    return { schemaVersion: SCHEMA_VERSION, cwd: root, files: {}, truncated: false, capturedAt: Date.now() };
  }
  if (!stat.isDirectory()) return { schemaVersion: SCHEMA_VERSION, cwd: root, files: {}, truncated: false, capturedAt: Date.now() };
  const walked = await walk(root, opts);
  if (opts.includeEvidence || opts.scratchWorkRoot &&
      require('./workspace-binding.cjs').ownsScratch(opts.workspaceBinding, opts.scratchWorkRoot, cwd, root)) {
    const { stamp } = require('./runtime-artifacts.cjs');
    const { readVersion } = require('./device-artifact-archive.cjs');
    // Only the reserved raster evidence directory can add hidden files to a
    // private turn receipt. Apply the ordinary file cap and cancellation.
    for (const image of require('./screenshot-evidence').collect(root)) {
      throwIfAborted(opts.signal);
      if (walked.files.size >= opts.maxFiles) { walked.truncated = true; break; }
      try {
        const stat = await fsp.lstat(image.path, { bigint: true });
        const bytes = await readVersion(root, image.relative, stamp(stat));
        if (!bytes) { walked.truncated = true; break; }
        walked.files.set(image.relative, { path: image.relative, exists: true, size: bytes.length,
          mtimeMs: mtimeMs(stat), hash: hash(bytes), isBinary: true, text: null, textTruncated: false });
      } catch (_) { walked.truncated = true; break; }
    }
  }
  throwIfAborted(opts.signal);
  const files = {};
  for (const [relative, record] of walked.files) files[relative] = record;
  return { schemaVersion: SCHEMA_VERSION, cwd: root, files, truncated: walked.truncated, capturedAt: Date.now() };
}

function publicRecord(record) {
  if (!record) return null;
  const { path: filePath, size, mtimeMs, exists, isBinary, hash: digest, text, textTruncated } = record;
  return { path: filePath, size, mtimeMs, exists, isBinary, hash: digest, text, textTruncated };
}

function compare(before, after, metadata = {}) {
  const left = before?.files || {}, right = after?.files || {};
  const names = new Set([...Object.keys(left), ...Object.keys(right)]);
  const files = [];
  const deleted = [];
  const created = [];
  for (const relative of [...names].sort((a, b) => a.localeCompare(b))) {
    const oldFile = left[relative] || null;
    const newFile = right[relative] || null;
    // An omitted path in a bounded scan is unknown, not evidence of absence.
    if ((!oldFile && before?.truncated) || (!newFile && after?.truncated)) continue;
    if (oldFile && newFile && oldFile.hash === newFile.hash) continue;
    const action = !oldFile ? 'created' : !newFile ? 'deleted' : 'modified';
    const row = { path: relative, action, before: publicRecord(oldFile), after: publicRecord(newFile) };
    files.push(row);
    if (action === 'created') created.push(row);
    if (action === 'deleted') deleted.push(row);
  }
  // A same-content delete/create pair is a rename.  Keep the destination in
  // `path`, retain the original path explicitly, and leave unrelated pairs
  // as ordinary creates/deletes.  This avoids claiming a rename when two
  // files merely happen to contain identical content.
  const renamed = [];
  for (const oldRow of deleted) {
    const index = created.findIndex(newRow => oldRow.before?.hash &&
      oldRow.before.hash === newRow.after?.hash);
    if (index < 0) continue;
    const digest = oldRow.before.hash;
    if (deleted.filter(row => row.before?.hash === digest).length !== 1 ||
        created.filter(row => row.after?.hash === digest).length !== 1) continue;
    const newRow = created[index];
    renamed.push({
      path: newRow.path,
      previousPath: oldRow.path,
      action: 'renamed',
      before: oldRow.before,
      after: newRow.after,
    });
    files.splice(files.indexOf(oldRow), 1);
    files.splice(files.indexOf(newRow), 1);
  }
  files.push(...renamed);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    schemaVersion: SCHEMA_VERSION,
    cwd: String(after?.cwd || before?.cwd || metadata.cwd || ''),
    turnId: String(metadata.turnId || ''),
    capturedAt: Date.now(),
    truncated: Boolean(before?.truncated || after?.truncated),
    files,
    stats: {
      created: files.filter(file => file.action === 'created').length,
      modified: files.filter(file => file.action === 'modified').length,
      deleted: files.filter(file => file.action === 'deleted').length,
      renamed: files.filter(file => file.action === 'renamed').length,
      total: files.length,
    },
  };
}

async function capture(cwd, turnId, fn, rawOptions) {
  const before = await snapshot(cwd, rawOptions);
  let value, error;
  try { value = await fn(); } catch (err) { error = err; }
  const after = await snapshot(cwd, rawOptions);
  const changes = compare(before, after, { turnId });
  if (error) { error.fileChanges = changes; throw error; }
  return { value, changes };
}

function matchesRoot(root, cwd) {
  const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.split(/[\\/]/).includes('..');
  if (!absolute(root) || !absolute(cwd)) return false;
  if (cwd === root) return true;
  try {
    // A Windows workspace and its journal can use different 8.3 spellings
    // in either order. Reject junctions before comparing native identities.
    const { assertNoLinks } = require('../plugin-resources');
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const canonical = value => {
      const supplied = expandMacSystemAlias(path.resolve(value)), volume = path.parse(supplied).root;
      if (supplied !== volume) assertNoLinks(volume, supplied);
      return realpath(supplied);
    };
    return canonical(root) === canonical(cwd);
  } catch (_) { return false; }
}

module.exports = {
  matchesRoot,
  SCHEMA_VERSION,
  DEFAULTS,
  snapshot,
  compare,
  capture,
  _isBinary: isBinary,
};
