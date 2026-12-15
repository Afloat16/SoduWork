'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const snapshots = require('../main/conversation/metadata-snapshot.cjs');
const versions = require('../main/conversation/runtime-artifacts.cjs');

// Model a filesystem filter by changing only the reported stats. Reads,
// descriptors, streams, hashes and the recorded file version use real files.
function fixture(t, pathView, handleView = () => ({})) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-metadata-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'owner.json');
  const bytes = Buffer.from('{"owner":"synthetic"}');
  fs.writeFileSync(file, bytes);
  function view(stat, fields) {
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, fields);
  }
  const lstat = fs.lstatSync, fstat = fs.fstatSync;
  const { lstat: asyncLstat, open } = fs.promises;
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = lstat(target, options);
    return target === file && options?.bigint ? view(stat, pathView(stat)) : stat;
  });
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    const stat = fstat(fd, options);
    return view(stat, handleView(stat));
  });
  t.mock.method(fs.promises, 'lstat', async (target, options) => {
    const stat = await asyncLstat(target, options);
    return target === file && options?.bigint ? view(stat, pathView(stat)) : stat;
  });
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    const stat = handle.stat.bind(handle);
    t.mock.method(handle, 'stat', async options => {
      const current = await stat(options);
      return view(current, handleView(current));
    });
    return handle;
  });
  return { root, file, bytes };
}
const envelope = stat => ({ size: stat.size + 4096n });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('stable path overhead permits bounded reads and hashes and preserves the recorded path stat', async t => {
  const { root, file, bytes } = fixture(t, envelope);
  const limit = bytes.length;
  const recorded = versions.stamp(fs.lstatSync(file, { bigint: true }));
  for (const result of [snapshots.read(root, file, { maxBytes: limit }),
    await snapshots.readAsync(root, file, { maxBytes: limit }),
    snapshots.readRecorded(root, 'owner.json', recorded, limit),
    snapshots.digest(root, file, limit), await snapshots.digestAsync(root, file, limit)]) {
    assert.equal(result.revision, hash(bytes));
    assert.equal(result.byteLength, limit);
    assert.deepEqual(versions.stamp(result.stat), recorded);
  }
  const prefix = snapshots.read(root, file, { prefix: true, maxBytes: 5, maxFileBytes: limit });
  assert.deepEqual(prefix.bytes, bytes.subarray(0, 5));
  assert.equal(prefix.byteLength, limit);
  assert.equal(prefix.revision, hash(prefix.bytes));
  const asyncPrefix = await snapshots.readAsync(root, file, { prefix: true, maxBytes: 5, maxFileBytes: limit });
  assert.deepEqual(asyncPrefix.bytes, prefix.bytes);
  assert.equal(asyncPrefix.byteLength, prefix.byteLength);
  assert.equal(asyncPrefix.revision, prefix.revision);
  assert.deepEqual(versions.stamp(asyncPrefix.stat), recorded);
  assert.throws(() => snapshots.readRecorded(root, 'owner.json', recorded, limit - 1), { code: 'PACKAGE_TOO_LARGE' });
  assert.throws(() => snapshots.readRecorded(root, 'owner.json', recorded.map(() => '0'), limit), /成果文件已改变/);
});

const readers = {
  read: (root, file, maxBytes) => snapshots.read(root, file, { maxBytes }),
  prefix: (root, file, maxBytes) => snapshots.read(root, file, { maxBytes: 2, maxFileBytes: maxBytes, prefix: true }),
  readAsync: (root, file, maxBytes) => snapshots.readAsync(root, file, { maxBytes }),
  prefixAsync: (root, file, maxBytes) => snapshots.readAsync(root, file, { maxBytes: 2, maxFileBytes: maxBytes, prefix: true }),
  digest: snapshots.digest,
  digestAsync: snapshots.digestAsync,
  readText: snapshots.readText,
};
for (const [name, reader] of Object.entries(readers)) {
  test(name + ' enforces the handle size before reading even if the path is smaller', async t => {
    const { root, file, bytes } = fixture(t, () => ({ size: 1n }));
    await assert.rejects(async () => reader(root, file, bytes.length - 1), { code: 'CONVERSATION_METADATA_TOO_LARGE' });
  });
  test(name + ' requires a matching, usable file ID for different file views', async t => {
    let zero = false;
    const { root, file } = fixture(t, stat => ({ ...envelope(stat), ino: zero ? 0n : stat.ino + 1n }),
      stat => ({ ino: zero ? 0n : stat.ino }));
    const check = () => assert.rejects(async () => reader(root, file, 8192), { code: 'CONVERSATION_METADATA_CHANGED' });
    await check();
    zero = true;
    await check();
  });
  test(name + ' rejects a change in either view while a file is being read', async t => {
    let pathCalls = 0, handleCalls = 0, changePath = true;
    const { root, file } = fixture(t, stat => ({ ...envelope(stat),
      mtimeNs: changePath && ++pathCalls === 2 ? stat.mtimeNs + 1n : stat.mtimeNs }),
    stat => ({ ctimeNs: !changePath && ++handleCalls === 2 ? stat.ctimeNs + 1n : stat.ctimeNs }));
    const check = () => assert.rejects(async () => reader(root, file, 8192), { code: 'CONVERSATION_METADATA_CHANGED' });
    await check();
    changePath = false;
    await check();
  });
}

test('short reads cannot certify the handle length of a complete snapshot', async t => {
  const { root, file } = fixture(t, envelope, stat => ({ size: stat.size + 3n }));
  for (const reader of [snapshots.digest, snapshots.digestAsync]) {
    await assert.rejects(async () => reader(root, file, 8192), { code: 'CONVERSATION_METADATA_CHANGED' });
  }
  assert.throws(() => snapshots.read(root, file), { code: 'CONVERSATION_METADATA_CHANGED' });
  await assert.rejects(snapshots.readAsync(root, file), { code: 'CONVERSATION_METADATA_CHANGED' });
});

test('asynchronous text reads keep a UTF-8 character split across stream chunks intact', async t => {
  const { root, file } = fixture(t, envelope);
  const text = 'x'.repeat(64 * 1024 - 1) + '🌏中文';
  fs.writeFileSync(file, text);
  assert.equal(await snapshots.readText(root, file, Buffer.byteLength(text)), text);
  fs.writeFileSync(file, '');
  assert.equal(await snapshots.readText(root, file, 0), '');
});

test('a same-size replacement between pathname inspection and open is rejected', async t => {
  const { root, file, bytes } = fixture(t, envelope);
  const pending = path.join(root, 'replacement');
  function replace() {
    fs.renameSync(pending, file);
  }
  const openSync = fs.openSync, open = fs.promises.open;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file) replace();
    return openSync(target, ...args);
  });
  t.mock.method(fs.promises, 'open', (target, ...args) => {
    if (target === file) replace();
    return open(target, ...args);
  });
  for (const reader of Object.values(readers)) {
    fs.writeFileSync(pending, Buffer.alloc(bytes.length, 120));
    await assert.rejects(async () => reader(root, file, 8192), { code: 'CONVERSATION_METADATA_CHANGED' });
  }
});

test('a linked ancestor cannot lend its target to any metadata reader', async t => {
  const { root, file } = fixture(t, envelope);
  const link = path.join(root, 'alias');
  fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const reader of Object.values(readers)) {
    await assert.rejects(async () => reader(root, path.join(link, path.basename(file)), 8192), /链接|联接/);
  }
});

test('only an initially missing file reports absence to ownership callers', async t => {
  const { root, file, bytes } = fixture(t, envelope);
  const openSync = fs.openSync, open = fs.promises.open;
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (target === file && typeof flags === 'number') fs.unlinkSync(file);
    return openSync(target, flags, ...args);
  });
  t.mock.method(fs.promises, 'open', (target, ...args) => {
    if (target === file) fs.unlinkSync(file);
    return open(target, ...args);
  });
  for (const reader of Object.values(readers)) {
    fs.writeFileSync(file, bytes);
    await assert.rejects(async () => reader(root, file, 8192), { code: 'CONVERSATION_METADATA_CHANGED' });
    await assert.rejects(async () => reader(root, file, 8192), { code: 'ENOENT' });
  }
});
