'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const { previewPath } = require('./attachment-contract');
const { stamp, same } = require('../conversation/runtime-artifacts.cjs');
const unavailable = () => Error('原附件已移动、已变化或暂不可读取');
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourcePath = file => previewPath(file.previewRef) || file.path;
function hasSource(file) {
  const source = sourcePath(file);
  return typeof source === 'string' && source.length > 0 && Number.isSafeInteger(file.size) && file.size >= 0;
}
function key(id, message, slot, file) {
  return hash([id, message.id, message.streamId, message.position, message.revision, slot,
    sourcePath(file), file.name, file.size]);
}
// A picker can select an arbitrary workspace. Only runtime records and refs
// observed by main while staging a real input can establish its owner.
function ownerFile(app, id, ref, filename) {
  return path.join(app.getPath('userData'), 'paired-history-input-owners', hash(filename ? [id, ref, filename] : [id, ref]));
}
async function remember(app, id, ref, filename) {
  if (!id || typeof ref !== 'string' || !/^[a-z0-9_-]{1,160}$/i.test(ref)) return;
  const file = ownerFile(app, id, ref, filename);
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') console.warn('Could not retain paired input provenance:', error.code);
  }
}
function hasFileReceipt(app, id, ref, filename) {
  return Boolean(id && filename && fs.existsSync(ownerFile(app, id, ref, filename)));
}
function ownsStagingRef({ app, row, ref, filename }) {
  if (!row?.id || row.deviceTransferId || !/^[a-z0-9_-]{1,160}$/i.test(ref || '')) return false;
  if (row.ref === ref || fs.existsSync(ownerFile(app, row.id, ref)) ||
      hasFileReceipt(app, row.id, ref, filename)) return true;
  const record = require('../conversation/runtime-segments').read(app, row.id, true);
  const segments = [record?.active, ...(record?.segments || [])].filter(Boolean);
  if (segments.some(part => part.ref === ref)) return true;
  // Runner's first dispatch allocated a stable UUID even before refs were indexed.
  return [row, ...segments].some(part => part.adapterId && part.adapterId !== 'pi' &&
    (part.sessionId || part.id) === require('../agent-runtime/runner-adapter').runnerRefForDispatch('chat:' + ref + ':' + part.adapterId));
}
function stagingLocation(workRoot, target) {
  if (!workRoot || !target || !path.isAbsolute(target)) return null;
  const dir = path.dirname(target), leaf = path.basename(target), ref = path.basename(path.dirname(dir));
  if (path.basename(dir) !== '.soduwork-inputs' || !leaf || leaf === '.' || leaf === '..' ||
      !/^[a-z0-9_-]{1,160}$/i.test(ref)) return null;
  const tail = path.join('temp', ref, '.soduwork-inputs', leaf);
  try {
    // Resolve only the configured root. Children stay lexical for the link checks at the point of access.
    const root = fs.realpathSync.native(workRoot), source = path.join(root, tail);
    if (!path.relative(source, target) || !path.relative(path.join(workRoot, tail), target))
      return { ref, root, source };
  } catch { /* Unavailable roots cannot authorize an input. */ }
  return null;
}
async function read({ app, row, session, workRoot, file, offset, version }) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size ||
      file.size > 256 * 1024 * 1024 || (offset > 0 && !/^[a-f0-9]{64}$/.test(version)))
    throw unavailable();
  const manifest = require('../conversation/runtime-segments').read(app, row.id, true);
  const live = session.findBySessionId?.(row.id);
  const refs = new Set([row.ref, live?.ref, manifest?.active?.ref, ...(manifest?.segments || []).map(segment => segment.ref)]);
  const source = sourcePath(file);
  const location = stagingLocation(workRoot, path.isAbsolute(source) ? path.normalize(source) : row.cwd && path.resolve(row.cwd, source));
  if (!location) throw unavailable();
  const { ref, root, source: target } = location;
  if (!refs.has(ref) && !fs.existsSync(ownerFile(app, row.id, ref)) &&
      !hasFileReceipt(app, row.id, ref, path.basename(target))) throw unavailable();
  try {
    assertNoLinks(root, target);
    const before = await fs.promises.lstat(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(file.size)) throw unavailable();
    const expected = stamp(before), current = hash(expected);
    if (version !== undefined && version !== current) throw unavailable();
    const handle = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (!same(stamp(await handle.stat({ bigint: true })), expected)) throw unavailable();
      const bytes = Buffer.alloc(Math.min(512 * 1024, file.size - offset));
      let read = 0;
      while (read < bytes.length) {
        const { bytesRead } = await handle.read(bytes, read, bytes.length - read, offset + read);
        if (!bytesRead) throw unavailable();
        read += bytesRead;
      }
      assertNoLinks(root, target);
      if (!same(stamp(await handle.stat({ bigint: true })), expected) ||
          !same(stamp(await fs.promises.lstat(target, { bigint: true })), expected)) throw unavailable();
      return { offset, size: file.size, version: current, data: bytes.toString('base64') };
    } finally { await handle.close(); }
  } catch { throw unavailable(); }
}
module.exports = { hasSource, key, read, remember, stagingLocation, hasFileReceipt, ownsStagingRef };
