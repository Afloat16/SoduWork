'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const { MAX_BYTES, contentType } = require('../../core/plugin-shared-media.cjs');
const { candidate, resource, BASELINE } = require('./device-history-plugins.cjs');
const { stamp, same } = require('./runtime-artifacts.cjs');
const { portablePath } = require('./portable-workspace');
const RECORD = /^[a-f0-9]{64}$/;

function possible(name) {
  return /\.soduwork-plugin$/i.test(name) || /(?:^|\/)shared-media\//.test(name) && Boolean(contentType(name));
}

// Only a host-validated native app can raise the ordinary per-file limit.
// The file itself must be present in this conversation's separate journal.
async function plan(id, root, desired, oldFiles, readWorkspace, ordinaryLimit, guard) {
  const permitted = new Map();
  const fresh = new Set();
  for (const [name, entry] of desired) {
    if (!possible(name) || entry.metadata.size <= ordinaryLimit || entry.metadata.size > MAX_BYTES) continue;
    const old = oldFiles.get(name);
    if (old?.sharedMedia && same(old.sourceStamp, entry.stamp)) permitted.set(name, old.sha256);
    else if (readWorkspace && !entry.archiveOnly && entry.source?.sessionId === id) fresh.add(name);
  }
  if (!fresh.size) return permitted;
  const rows = [...desired.values()].filter(row => !row.archiveOnly && row.source?.sessionId === id);
  const manifests = rows.filter(row => candidate(row.metadata.relative) &&
    (fresh.has(row.metadata.relative) || /\.json$/i.test(row.metadata.relative) && [...fresh].some(name =>
      path.posix.relative(path.posix.dirname(row.metadata.relative), name).startsWith('shared-media/'))));
  const receipts = rows.map(row => [row.metadata.relative, row.stamp]);
  for (const row of manifests) {
    guard();
    const relative = row.metadata.relative;
    const scoped = receipts.filter(([name]) => name === relative || BASELINE.test(name) ||
      resource(path.posix.relative(path.posix.dirname(relative), name)));
    let card;
    try {
      [card] = await require('../app-resource-cache.cjs').request({ action:'history-package-cards', root,
        files:[{ relative, stamp:row.stamp }], receipts:scoped });
    } catch { continue; }
    guard();
    if (card?.pluginValidation?.state !== 'ready') continue;
    if (fresh.has(relative) && card.pluginPackage && RECORD.test(card.pluginManifestDigest))
      permitted.set(relative, card.pluginManifestDigest);
    for (const member of card.looseResources || []) {
      const name = path.posix.join(path.posix.dirname(relative), member.name);
      if (fresh.has(name) && RECORD.test(member.sha256) && desired.get(name).metadata.size === member.size)
        permitted.set(name, member.sha256);
    }
  }
  return permitted;
}

// Verify and copy the same opened file, even on filesystems without reflinks.
// A mismatched digest or a revoked receipt never publishes the partial copy.
async function streamDigest(root, relative, expected, output, guard) {
  const file = path.join(root, portablePath(relative));
  const size = Number(expected?.[2]);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES) return null;
  const matches = stat => stat.isFile() && stat.nlink === 1n && same(expected, stamp(stat));
  assertNoLinks(root, file);
  if (!matches(await fs.lstat(file, { bigint:true }))) return null;
  const input = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    if (!matches(await input.stat({ bigint:true }))) return null;
    const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(size || 1, 1024 * 1024));
    let offset = 0;
    while (offset < size) {
      guard();
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) return null;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (output) await output.writeFile(chunk);
      offset += bytesRead;
    }
    assertNoLinks(root, file);
    if (!matches(await input.stat({ bigint:true })) || !matches(await fs.lstat(file, { bigint:true }))) return null;
    return hash.digest('hex');
  } finally { await input.close(); }
}

async function copy(root, relative, stamp, digest, output, guard) {
  return RECORD.test(digest) && await streamDigest(root, relative, stamp, output, guard) === digest;
}

module.exports = { possible, plan, copy, streamDigest };
