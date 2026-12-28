'use strict';

// Authorization caches must observe bytes, not just file timestamps: Windows
// can report identical timestamps for consecutive, same-sized overwrites.
const fs = require('node:fs'), crypto = require('node:crypto');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const versions = require('./runtime-artifacts.cjs');
const { assertNoLinks } = require('../plugin-resources');
const MAX_BYTES = 2 * 1024 * 1024;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

function sameVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function changed() {
  return Object.assign(Error('Conversation metadata changed'), { code: 'CONVERSATION_METADATA_CHANGED' });
}
// Only the initial probe can establish absence. A file that disappears during
// verification must not be treated as a missing ownership restriction.
function afterObservation(error) {
  return error.code === 'ENOENT' ? changed() : error;
}
function openedLength(before, opened, limit) {
  // A filesystem filter may report the on-disk size by path and expose fewer
  // bytes on the handle. Accept distinct views only with a matching file ID.
  if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
      (!opened.ino && !sameVersion(before, opened))) throw changed();
  if (!(opened.size <= limit) || opened.size >= Number.MAX_SAFE_INTEGER)
    throw Object.assign(Error('Invalid conversation metadata'), { code: 'CONVERSATION_METADATA_TOO_LARGE' });
  return Number(opened.size);
}
function finish(before, after, opened, closed, byteLength) {
  if (!after.isFile() || !closed.isFile() || !sameVersion(before, after) || !sameVersion(opened, closed)) throw changed();
  // Recorded file versions use pathname stats. Expose the logical length
  // separately so callers can bound or parse the bytes they actually read.
  return { stat: after, byteLength };
}
function checkedStat(root, file, direct) {
  // For a direct child the pathname stat already inspects the final link.
  // Keep the parent check on both sides of every read, including cache hits.
  if (direct) {
    if (fs.lstatSync(root).isSymbolicLink()) throw Error('会话元数据目录不能是链接');
  } else assertNoLinks(root, file);
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink()) throw Error('会话元数据不能是链接');
  return stat;
}
function readHandle(root, file, maxBytes, consume) {
  const direct = root !== file && path.dirname(file) === root && path.resolve(file) === file;
  const before = checkedStat(root, file, direct);
  if (!before.isFile()) throw Error('Invalid conversation metadata');
  let fd;
  try {
    fd = fs.openSync(file, READ_FLAGS);
    const opened = fs.fstatSync(fd, { bigint: true });
    const byteLength = openedLength(before, opened, maxBytes);
    const result = consume(fd, byteLength);
    const after = checkedStat(root, file, direct), closed = fs.fstatSync(fd, { bigint: true });
    return { ...result, ...finish(before, after, opened, closed, byteLength) };
  } catch (error) { throw afterObservation(error); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function read(root, file, { maxBytes = MAX_BYTES, prefix = false, maxFileBytes = maxBytes } = {}) {
  return readHandle(root, file, prefix ? maxFileBytes : Math.min(maxBytes, maxFileBytes), (fd, byteLength) => {
    const capacity = prefix ? Math.min(maxBytes, byteLength) : byteLength + 1;
    const buffer = Buffer.alloc(capacity); let size = 0;
    while (size < capacity) {
      const count = fs.readSync(fd, buffer, size, Math.min(64 * 1024, capacity - size), size);
      if (!count) break;
      size += count;
    }
    if (size !== (prefix ? capacity : byteLength)) throw changed();
    const bytes = buffer.subarray(0, size);
    return { bytes, revision: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
}
function readRecorded(root, relative, expected, maxBytes) {
  require('./portable-workspace').portablePath(relative);
  const file = path.join(root, relative);
  const matches = stat => stat.isFile() && stat.nlink === 1n && versions.same(expected, versions.stamp(stat));
  if (!matches(fs.lstatSync(file, { bigint: true }))) throw Error('成果文件已改变');
  try {
    const verified = read(root, file, { maxBytes });
    if (!matches(verified.stat)) throw Error('成果文件已改变');
    return verified;
  } catch (error) {
    if (error.code === 'CONVERSATION_METADATA_TOO_LARGE')
      throw Object.assign(Error('成果文件超过大小限制'), { code: 'PACKAGE_TOO_LARGE' });
    throw afterObservation(error);
  }
}

function digest(root, file, maxBytes = Infinity, { keepSmall = false } = {}) {
  return readHandle(root, file, maxBytes, (fd, byteLength) => {
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(Math.min(64 * 1024, byteLength + 1));
    const retain = keepSmall && byteLength < buffer.length;
    const limit = byteLength + 1; let size = 0;
    while (size < limit) {
      const offset = retain ? size : 0;
      const count = fs.readSync(fd, buffer, offset, Math.min(buffer.length, limit - size), size);
      if (!count) break;
      hash.update(buffer.subarray(offset, offset + count)); size += count;
    }
    if (size !== byteLength) throw changed();
    return { revision: hash.digest('hex'), ...(retain ? { bytes: buffer.subarray(0, size) } : {}) };
  });
}

async function readHandleAsync(root, file, maxBytes, consume, singleLink = false) {
  assertNoLinks(root, file);
  const before = await fs.promises.lstat(file, { bigint: true });
  if (!before.isFile()) throw Error('Invalid conversation metadata');
  if (singleLink && before.nlink !== 1n) throw changed();
  let handle;
  try {
    handle = await fs.promises.open(file, READ_FLAGS);
    const opened = await handle.stat({ bigint: true });
    const byteLength = openedLength(before, opened, maxBytes);
    if (singleLink && opened.nlink !== 1n) throw changed();
    const result = await consume(handle, byteLength);
    assertNoLinks(root, file);
    const after = await fs.promises.lstat(file, { bigint: true }), closed = await handle.stat({ bigint: true });
    if (singleLink && (after.nlink !== 1n || closed.nlink !== 1n)) throw changed();
    return { ...result, ...finish(before, after, opened, closed, byteLength) };
  } catch (error) { throw afterObservation(error); }
  finally { if (handle) await handle.close(); }
}

function readAsync(root, file, { maxBytes = MAX_BYTES, prefix = false, maxFileBytes = maxBytes, singleLink = false } = {}) {
  const limit = prefix ? maxFileBytes : Math.min(maxBytes, maxFileBytes);
  return readHandleAsync(root, file, limit, async (handle, byteLength) => {
    const capacity = prefix ? Math.min(maxBytes, byteLength) : byteLength + 1;
    const buffer = Buffer.alloc(capacity);
    let size = 0;
    while (size < capacity) {
      const { bytesRead } = await handle.read(buffer, size, Math.min(64 * 1024, capacity - size), size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== (prefix ? capacity : byteLength)) throw changed();
    const bytes = buffer.subarray(0, size);
    return { bytes, revision: crypto.createHash('sha256').update(bytes).digest('hex') };
  }, singleLink);
}

function readChunks(root, file, maxBytes, consume) {
  return readHandleAsync(root, file, maxBytes, async (handle, byteLength) => {
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: byteLength })) {
      size += chunk.length;
      consume(chunk);
    }
    if (size !== byteLength) throw changed();
  });
}

async function digestAsync(root, file, maxBytes = Infinity) {
  const hash = crypto.createHash('sha256');
  const result = await readChunks(root, file, maxBytes, chunk => hash.update(chunk));
  return { ...result, revision: hash.digest('hex') };
}

async function readText(root, file, maxBytes) {
  const decoder = new StringDecoder('utf8');
  let text = '';
  await readChunks(root, file, maxBytes, chunk => { text += decoder.write(chunk); });
  return text + decoder.end();
}

module.exports = { read, readAsync, readRecorded, digest, digestAsync, readText, MAX_BYTES };
