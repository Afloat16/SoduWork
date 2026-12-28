'use strict';
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const hash = value => createHash('sha256').update(value).digest('hex');
async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}
function fallbackTarget(target) {
  // Revision hashes omit titles, so each filename needs its own directory when
  // hard links are unavailable. Existing legacy archives keep their paths.
  const folder = path.dirname(target);
  const cachedFolder = path.join(path.dirname(folder), 'archive-' + hash(path.basename(folder) + '\0' + path.basename(target)));
  return path.join(cachedFolder, path.basename(target));
}

function longExtraction(target, files) {
  // Explorer suggests the ZIP stem as the extraction folder. JS string
  // lengths already count UTF-16 units. These are layout hints, never limits.
  const folder = target.slice(0, -4);
  return folder.length >= 248 || files.some(file => {
    const member = path.win32.join(folder, file.path);
    return member.length >= 260 || path.win32.dirname(member).length >= 248;
  });
}

async function publishArchive({ anchor, folder, target, bytes, guard }) {
  if (await exists(target)) return target;
  const cachedTarget = fallbackTarget(target);
  const cachedFolder = path.dirname(cachedTarget);
  assertNoLinks(anchor, cachedTarget);
  if (await exists(cachedTarget)) return cachedTarget;
  const staging = path.join(path.dirname(folder), '.delivery-' + randomUUID());
  const temporary = path.join(staging, path.basename(target));
  assertNoLinks(anchor, temporary);
  await fs.mkdir(staging, { mode: 0o700 });
  let output;
  try {
    output = await fs.open(temporary, 'wx', 0o600);
    await fs.writeFile(output, bytes);
    await output.close();
    await guard();
    assertNoLinks(anchor, temporary); assertNoLinks(anchor, target);
    try { await fs.link(temporary, target); }
    catch (error) {
      if (error.code === 'EEXIST') return target;
      // Some Windows volumes report EISDIR for a hard link from a regular file.
      const windowsFileLinkRejected = process.platform === 'win32' && error.code === 'EISDIR'
        && (await fs.lstat(temporary)).isFile() && !await exists(target);
      if (!windowsFileLinkRejected && !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
      await guard();
      assertNoLinks(anchor, temporary); assertNoLinks(anchor, cachedTarget);
      // Publishing the complete directory cannot replace a nonempty directory
      // installed by another writer. Cleanup never owns either final ZIP.
      try { await fs.rename(staging, cachedFolder); }
      catch (error) { if (!await exists(cachedTarget)) throw error; }
      return await exists(target) ? target : cachedTarget;
    }
    return target;
  } catch (error) {
    if (output) await output.close().catch(() => {});
    throw error;
  } finally {
    if (output) await fs.unlink(temporary).catch(() => {});
    await fs.rmdir(staging).catch(() => {});
  }
}
async function resolveDestination({ app, owner, result, revealFile = false }) {
  if (!result.manifest?.files?.length || !result.filename ||
      (!revealFile && (result.contentType !== 'application/zip' || !/\.zip$/i.test(result.filename))) ||
      !/^[a-f0-9]{64}$/.test(result.manifest?.revision || '') || !result.bytes) throw Error('当前成果不是压缩包');
  const anchor = app.getPath('userData');
  const root = path.join(anchor, 'delivery-archives');
  let folder = path.join(root, hash(owner), result.manifest.revision);
  let target = path.join(folder, path.basename(result.filename));
  if (process.platform === 'win32' && result.manifest.kind === 'bundle' &&
      result.contentType === 'application/zip' && /\.zip$/i.test(target) &&
      longExtraction(fallbackTarget(target), result.manifest.files)) {
    // The fallback directory adds eight characters to the normal layout.
    // Preserve both old locations, including any file edited by the user.
    assertNoLinks(anchor, target);
    if (!await exists(target)) {
      const fallback = fallbackTarget(target);
      assertNoLinks(anchor, fallback);
      if (!await exists(fallback)) {
        folder = path.join(root, hash(JSON.stringify([owner, result.manifest.revision])));
        target = path.join(folder, path.basename(target));
      }
    }
  }
  assertNoLinks(anchor, target);
  return { anchor, folder, target };
}
async function create(input) {
  const { guard, result } = input;
  const { anchor, folder, target: destination } = await resolveDestination(input);
  assertNoLinks(anchor, destination); await fs.mkdir(folder, { recursive: true }); assertNoLinks(anchor, destination);
  await guard();
  const target = await publishArchive({ anchor, folder, target: destination, bytes: result.bytes, guard });
  assertNoLinks(anchor, target);
  const stat = await fs.stat(target);
  const mismatch = () => Object.assign(Error('本地文件与交付版本不一致，请重新查看成果'), {code:'DELIVERY_ARCHIVE_INVALID'});
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== result.bytes.length) throw mismatch();
  let offset = 0;
  for await (const chunk of createReadStream(target)) {
    if (!chunk.equals(result.bytes.subarray(offset, offset + chunk.length))) throw mismatch();
    offset += chunk.length;
  }
  if (offset !== result.bytes.length) throw mismatch();
  await guard(); assertNoLinks(anchor, target);
  return target;
}
module.exports = { create, resolveDestination };
