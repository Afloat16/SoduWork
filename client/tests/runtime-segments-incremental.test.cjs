'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const segments = require('../main/conversation/runtime-segments');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-incremental-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const app = {getPath: () => home}, id = 'existing-public-chat';
  const dir = path.join(home, 'conversation-runtime-segments');
  const file = path.join(dir, crypto.createHash('sha256').update(id).digest('hex') + '.json');
  const row = {version: 1, id, owner: 'first', title: 'A chat', segments: [],
    active: {sessionId: id, adapterId: 'pi'}, prefix: {messages: [], tools: [], usageReceipts: [], turnMetrics: []}};
  return {home, app, row, file, dir, parts: file + '.parts', stored: () => JSON.parse(fs.readFileSync(file, 'utf8'))};
}
function append(record, message) {
  return {...record, prefix: {...record.prefix, messages: [...record.prefix.messages, message]}};
}

test('large recovered chats keep the verified identity index independent of the transcript', async t => {
  const f = fixture(t);
  const row = append({...f.row, deviceHistoryComplete: true}, {role: 'user', text: '文'.repeat(256 * 1024)});
  await segments.save(f.app, row);
  assert.equal(f.stored().version, 2);
  assert.ok(fs.statSync(f.file).size < 1024);
  assert.deepEqual(segments.read(f.app, row.id).prefix, row.prefix);
});

test('one-time compaction preserves legacy rows and active readers, including all non-message fields', async t => {
  const f = fixture(t), row = append({...f.row, deviceHistoryComplete: true, custom: {value: 10}},
    {role: 'assistant', text: 'x'.repeat(512 * 1024)});
  row.prefix.extra = ['retained'];
  fs.mkdirSync(f.dir);
  fs.writeFileSync(f.file, JSON.stringify(row));
  const held = segments.read(f.app, row.id);
  const identity = segments.identities(f.app);
  assert.equal(await segments.compactHistory(f.app), 0, 'requires the desktop lock');
  f.app.hasSingleInstanceLock = () => true;
  assert.equal(await segments.compactHistory(f.app), 1);
  assert.equal(f.stored().version, 2);
  assert.ok(fs.statSync(f.file).size < 1024);
  assert.deepEqual(segments.identities(f.app), identity);
  assert.equal(segments.read(f.app, row.id), held);
  assert.deepEqual(require('../main/conversation/runtime-prefix.cjs').read(f.file, f.stored().prefixParts), row.prefix);
  assert.deepEqual(f.stored().custom, row.custom);
  assert.equal(await segments.compactHistory(f.app), 0);
});

test('the limited startup pass prioritizes the largest transcript before smaller records', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.dir);
  const rows = ['sample-one', 'sample-two'].map(id => ({
    id, name: crypto.createHash('sha256').update(id).digest('hex') + '.json',
  })).sort((a, b) => a.name.localeCompare(b.name));
  rows.forEach(({id, name}, index) => fs.writeFileSync(path.join(f.dir, name),
    JSON.stringify(append({...f.row, id}, {role: 'user', text: 'x'.repeat((index + 1) * 300 * 1024)}))));
  let locked = true;
  f.app.hasSingleInstanceLock = () => locked;
  assert.equal(await segments.compactHistory(f.app, {budgetMs: 0}), 0);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to.endsWith('.json')) locked = false;
  });
  assert.equal(await segments.compactHistory(f.app), 1);
  assert.deepEqual(rows.map(({name}) => JSON.parse(fs.readFileSync(path.join(f.dir, name))).version), [1, 2]);
});

test('history compaction never overwrites changed, invalid or unavailable originals', async t => {
  const f = fixture(t), row = append({...f.row, deviceHistoryComplete: true}, {role: 'user', text: 'x'.repeat(512 * 1024)});
  fs.mkdirSync(f.dir);
  f.app.hasSingleInstanceLock = () => true;
  const original = JSON.stringify(row), updated = original.replace('first', 'other');
  for (const data of [original.slice(0, -1), JSON.stringify({...row, prefixParts: []}),
    JSON.stringify({...row, prefix: {...row.prefix, tools: {}}})]) {
    fs.writeFileSync(f.file, data);
    assert.equal(await segments.compactHistory(f.app), 0);
    assert.equal(fs.readFileSync(f.file, 'utf8'), data);
  }
  fs.writeFileSync(f.file, original);
  const write = fsp.writeFile;
  const change = t.mock.method(fsp, 'writeFile', async (...args) => {
    await write(...args);
    if (args[0].startsWith(f.file + '.')) fs.writeFileSync(f.file, updated);
  });
  assert.equal(await segments.compactHistory(f.app), 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), updated);
  change.mock.restore();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw Error('destination busy');
    rename(from, to);
  });
  assert.equal(await segments.compactHistory(f.app), 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), updated);
});

test('a lost lock or damaged part before publication leaves the complete original available', async t => {
  const f = fixture(t), row = append(f.row, {role:'user', text:'a'.repeat(512 * 1024)});
  fs.mkdirSync(f.dir);
  const bytes = JSON.stringify(row);
  fs.writeFileSync(f.file, bytes);
  let locked = true, loseLock = true;
  f.app.hasSingleInstanceLock = () => locked;
  const write = fsp.writeFile;
  t.mock.method(fsp, 'writeFile', async (file, data, opts) => {
    await write(file, data, opts);
    if (path.dirname(file) !== f.dir) return;
    if (loseLock) locked = false;
    else fs.truncateSync(path.join(f.parts, JSON.parse(data).prefixParts[0] + '.part'));
  });
  assert.equal(await segments.compactHistory(f.app), 0);
  assert.equal(locked, false);
  locked = true;
  loseLock = false;
  assert.equal(await segments.compactHistory(f.app), 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  assert.deepEqual(segments.read(f.app, row.id).prefix, row.prefix);
});

test('legacy history upgrades at its next switch, later switches write only the new part and manifest', async t => {
  const f = fixture(t);
  const large = append(f.row, {role: 'user', text: 'a'.repeat(8 * 1024 * 1024)});
  await segments.save(f.app, large);
  assert.equal(f.stored().version, 1);
  const fromDisk = segments.read(f.app, large.id);
  const first = append(fromDisk, {role: 'assistant', text: 'first switch'});
  await segments.save(f.app, first, fromDisk.prefix);
  const base = f.stored(), baseFile = path.join(f.parts, base.prefixParts[0] + '.part');
  assert.equal(base.version, 2); assert.equal(base.prefix, undefined);
  const original = fs.statSync(baseFile, {bigint: true});
  let current = first, bytes = 0, millis = 0;
  for (let index = 0; index < 5; index++) {
    const next = append(current, {role: 'assistant', text: 'small message ' + index});
    const before = performance.now();
    await segments.save(f.app, next, current.prefix);
    millis += performance.now() - before;
    const manifest = fs.readFileSync(f.file);
    const {prefixParts} = JSON.parse(manifest.toString('utf8'));
    const latest = path.join(f.parts, prefixParts.at(-1) + '.part');
    bytes += fs.readFileSync(latest).byteLength + manifest.byteLength;
    assert.equal(prefixParts.length, index + 2);
    current = next;
  }
  assert.ok(bytes < 8192, 'sum of five actual incremental writes stays under 8 KiB');
  const baseline = fs.statSync(baseFile, {bigint: true});
  assert.deepEqual([baseline.ino, baseline.mtimeNs], [original.ino, original.mtimeNs]);
  const same = f.stored().prefixParts;
  await segments.save(f.app, {...current, title: 'renamed'});
  assert.deepEqual(f.stored().prefixParts, same);
  const backup = path.join(f.home, 'backup'), backupDir = path.join(backup, path.basename(f.dir));
  fs.cpSync(f.dir, backupDir, {recursive: true});
  const reader = {getPath: () => backup};
  for (const name of fs.readdirSync(path.join(backupDir, path.basename(f.parts))))
    fs.chmodSync(path.join(backupDir, path.basename(f.parts), name), 0o400);
  assert.deepEqual(segments.read(reader, current.id).prefix.messages, current.prefix.messages);
  await segments.remove(f.app, current.id);
  assert.deepEqual(fs.readdirSync(f.dir), []);
  assert.deepEqual(segments.read(reader, current.id).prefix.messages, current.prefix.messages);
  t.diagnostic('8 MiB archived; five incremental saves wrote ' + bytes + ' bytes including the manifests in ' + millis.toFixed(1) + ' ms');
});

test('metadata-only reads verify v2 manifest bytes once per lookup and full reads still require the parts', async t => {
  const f = fixture(t), first = append(f.row, {role: 'user', text: 'persisted'});
  await segments.save(f.app, first, f.row.prefix);
  const header = f.stored(), part = path.join(f.parts, header.prefixParts[0] + '.part');
  const snapshot = require('../main/conversation/metadata-snapshot.cjs');
  const digest = t.mock.method(snapshot, 'digest'), read = t.mock.method(snapshot, 'read');
  const meta = segments.read(f.app, first.id, true);
  assert.equal(meta.prefix, undefined);
  assert.equal(meta.owner, first.owner);
  meta.active.sessionId = 'modified-by-caller';
  assert.equal(segments.identities(f.app)[0].active.sessionId, first.id);
  assert.equal(digest.mock.callCount(), 2);
  assert.equal(read.mock.callCount(), 0, 'the small header is parsed directly from its verified digest buffer');
  fs.writeFileSync(f.file, JSON.stringify({...header, owner: 'other'}));
  assert.equal(segments.read(f.app, first.id, true).owner, 'other');
  assert.deepEqual(segments.read(f.app, first.id).prefix.messages, first.prefix.messages);
  fs.unlinkSync(part);
  assert.throws(() => segments.read(f.app, first.id), /切换记录/);
  assert.equal(segments.read(f.app, first.id, true).owner, 'other');
  assert.throws(() => segments.read(f.app, first.id), /切换记录/);
});

test('a failed manifest publication leaves the old chat readable and a retry never duplicates the new rows', async t => {
  const f = fixture(t), first = append(f.row, {role: 'user', text: 'original'});
  await segments.save(f.app, first, f.row.prefix);
  const next = append(first, {role: 'assistant', text: 'second'});
  const real = fsp.rename, mock = t.mock.method(fsp, 'rename', async (source, target) => {
    if (target === f.file) throw Object.assign(Error('storage full'), {code:'ENOSPC'});
    return real(source, target);
  });
  await assert.rejects(segments.save(f.app, next, first.prefix), /storage full/);
  assert.deepEqual(segments.read(f.app, first.id).prefix.messages, first.prefix.messages);
  mock.mock.restore();
  await segments.save(f.app, next, first.prefix);
  assert.deepEqual(segments.read(f.app, next.id).prefix.messages, next.prefix.messages);
  assert.equal(fs.readdirSync(f.parts).length, 2);
});

test('deletion invalidates old in-memory prefix references before the same logical ID is restored', async t => {
  const f = fixture(t), first = append(f.row, {role:'user', text:'restore'});
  await segments.save(f.app, first, f.row.prefix);
  await segments.remove(f.app, first.id);
  const next = append(first, {role:'assistant', text:'restored'});
  await segments.save(f.app, next, first.prefix);
  assert.deepEqual(segments.read(f.app, next.id).prefix.messages, next.prefix.messages);
});

test('catalog checks only manifest authority and a transcript read rejects missing, changed or linked parts', async t => {
  const f = fixture(t), first = append(f.row, {role: 'user', text: 'integrity'});
  await segments.save(f.app, first, f.row.prefix);
  const part = path.join(f.parts, f.stored().prefixParts[0] + '.part');
  const body = fs.readFileSync(part);
  assert.equal(segments.read(f.app, first.id).prefix.messages[0].text, 'integrity');
  fs.writeFileSync(part, body.toString().replace('integrity', 'corrupted'));
  assert.deepEqual(segments.identities(f.app).map(row => row.owner), ['first']);
  assert.throws(() => segments.read(f.app, first.id), /切换记录/);
  fs.unlinkSync(part);
  assert.throws(() => segments.read(f.app, first.id), /切换记录/);
  const outside = path.join(f.home, 'external'); fs.writeFileSync(outside, body);
  try { fs.symlinkSync(outside, part, 'file'); }
  catch (error) { if (error.code === 'EPERM') return; throw error; }
  assert.throws(() => segments.read(f.app, first.id), /切换记录/);
});

test('local provider receipts are redacted before sealing, literal user text is preserved', async t => {
  const f = fixture(t);
  const local = 'local:model-' + 'a'.repeat(32), sensitive = 'raw-provider-response';
  const next = append(f.row, {role:'user', text:sensitive, usageModel:local, usageLocalOnly:true,
    usageProvider:'private-endpoint', responseId:sensitive, responseModel: 'private-model'});
  await segments.save(f.app, next, f.row.prefix);
  const part = path.join(f.parts, f.stored().prefixParts[0] + '.part');
  const message = JSON.parse(fs.readFileSync(part)).messages[0];
  assert.equal(message.text, sensitive);
  assert.equal(message.responseId, undefined);
  assert.equal(message.usageProvider, 'local');
  assert.equal(message.responseModel, message.usageModel);
});

test('disabling incremental sealing reads v2 and publishes a redacted standalone history on the next save', async t => {
  const f = fixture(t), first = append(f.row, {role:'user', text:'original'});
  await segments.save(f.app, first, f.row.prefix);
  const oldManifest = f.stored(), files = fs.readdirSync(f.parts);
  const prior = process.env.SODUWORK_DISABLE_INCREMENTAL_SEGMENTS;
  const restore = () => { if (prior === undefined) delete process.env.SODUWORK_DISABLE_INCREMENTAL_SEGMENTS;
    else process.env.SODUWORK_DISABLE_INCREMENTAL_SEGMENTS = prior; };
  t.after(restore); process.env.SODUWORK_DISABLE_INCREMENTAL_SEGMENTS = '1';
  const read = segments.read(f.app, first.id);
  assert.deepEqual(read.prefix.messages, first.prefix.messages);
  assert.deepEqual(f.stored(), oldManifest, 'opening an existing archive must not rewrite it');
  const next = append(read, {role:'assistant', text:'second', usageModel:'local:model-' + 'a'.repeat(32),
    usageLocalOnly:true, responseId:'private-id'});
  const rename = fsp.rename;
  const failure = t.mock.method(fsp, 'rename', (source, target) => {
    if (target === f.file) throw Error('simulated disk failure');
    return rename(source, target);
  });
  await assert.rejects(segments.save(f.app, next, read.prefix), /simulated disk failure/);
  assert.deepEqual(segments.read(f.app, first.id).prefix.messages, first.prefix.messages);
  failure.mock.restore();
  for (let i = 0; i < 2; i++) await segments.save(f.app, next, read.prefix);
  const single = f.stored();
  assert.equal(single.version, 1); assert.equal(single.prefixParts, undefined);
  assert.deepEqual(single.prefix.messages.map(row => row.text), ['original', 'second']);
  assert.equal(single.prefix.messages[1].responseId, undefined);
  assert.deepEqual(fs.readdirSync(f.parts), files, 'fallback does not create any segment files');
  const originalPart = path.join(f.parts, files[0]);
  fs.unlinkSync(originalPart);
  assert.deepEqual(segments.read(f.app, first.id).prefix, single.prefix);
  restore();
  const current = segments.read(f.app, first.id);
  const third = append(current, {role:'user', text:'third'});
  await segments.save(f.app, third, current.prefix);
  assert.equal(f.stored().version, 2);
  assert.deepEqual(segments.read(f.app, first.id).prefix.messages.map(row => row.text), ['original', 'second', 'third']);
});
