'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { create } = require('../main/conversation/replica-store.cjs');
const files = require('../main/conversation/reply-files.cjs');
const { versionId } = require('../main/conversation/artifact-versions.cjs');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const cwd = process.cwd(), id = 'local', turnId = 'one';
const source = { sessionId: id, turnId, completedTurn: true, userMessageIndex: 0 };
const assistant = text => ({ role: 'assistant', done: true, text });
const snapshot = text => ({ messages: [{ role: 'user', submissionId: turnId }, assistant(text)], tools: [] });
const entry = (relative, text) => ({ path: relative, action: 'created',
  after: { exists: true, path: relative, text, size: Buffer.byteLength(text), hash: digest(text) } });
const journal = (...changes) => ({ ...source, files: changes });
const text = 'print("v1")\r\n', link = '[脚本](src/新%20文件.py)';
const relative = 'src/新 文件.py';
const receipt = () => files.capture(cwd, journal(entry(relative, text)), snapshot(link));

test('only verified, complete, explicitly referenced source text survives a successful turn', () => {
  const item = entry(relative, text);
  const results = files.capture(cwd, journal(item, entry('other.py', text)), snapshot(link));
  assert.equal(results.length, 1);
  assert.equal(results[0].relative, relative);
  assert.equal(results[0].bytes.toString(), text);
  assert.deepEqual(files.capture(cwd, journal(entry(relative, 'password = "fixture"')), snapshot(link)), []);
  for (const ref of ['> ' + link, '~~~\n' + link + '\n~~~', '~~' + link + '~~', '![image](src/新%20文件.py)',
    '[脚本](../src/新%20文件.py)', '新 文件.py', '[脚本](新%20文件.py)'])
    assert.deepEqual(files.capture(cwd, journal(item), snapshot(ref)), []);
  for (const name of ['auth.py', '.hidden/code.ts', 'secret.js', 'credentials.yaml', 'token.go', '../app.py', 'a.exe'])
    assert.deepEqual(files.capture(cwd, journal(entry(name, text)), snapshot('`' + name + '`')), []);
  for (const patch of [{ hash: 'meta:1' }, { size: 2 }, { textTruncated: true }, { text: null },
    { exists: false }, { isBinary: true }, { path: 'other.py' }])
    assert.deepEqual(files.capture(cwd, journal({ ...item, after: { ...item.after, ...patch } }), snapshot(link)), []);
  for (const patch of [{ failedTurn: true }, { truncated: true }, { turnId: 'other' }])
    assert.deepEqual(files.capture(cwd, { ...journal(item), ...patch }, snapshot(link)), []);
  for (const patch of [{ done: false }, { role: 'user' }, { stopReason: 'error' }, { taskId: 'remote' }]) {
    const snap = snapshot(link);
    Object.assign(snap.messages[1], patch);
    assert.deepEqual(files.capture(cwd, journal(item), snap), []);
  }
});

test('private source survives restart, stays out of history and sync, and follows deletion', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'reply-sources-'));
  const db = path.join(root, 'history.sqlite');
  let store = create(db);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.register([{ id, title: 'sample' }]);
  const data = { snapshot: snapshot(link) };
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, relative), text);
  assert.ok(files.safeSource(root, receipt()[0]));
  fs.linkSync(path.join(root, relative), path.join(root, 'linked.py'));
  assert.equal(files.safeSource(root, receipt()[0]), false);
  const options = { expectedTransferId: '', expectedRevision: 0, expectedHistoryDigest: null, replyFiles: receipt() };
  assert.equal(store.saveDeviceHistory(id, data, { ...options, expectedRevision: 1 }).ok, false);
  assert.deepEqual(store.replyFileIndex(id), []);
  const saved = store.saveDeviceHistory(id, data, options);
  assert.ok(saved.ok);
  assert.equal(store.saveDeviceHistory(id, data, options).ok, false);
  store.close();
  store = create(db);
  assert.deepEqual(store.deviceHistory(id).snapshot, data.snapshot);
  assert.equal(JSON.stringify(store.changes()).includes('print('), false);
  const stored = store.replyFileIndex(id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].bytes, undefined);
  assert.equal(await files.read(root, id, store, stored[0]), text);
  await assert.rejects(files.read(root, 'another', store, stored[0]));
  await assert.rejects(files.read(root, id, { replyFileBytes: () => Buffer.from(text.replace('1', '2')) }, stored[0]));
  store.lifecycle(id, 'delete');
  assert.deepEqual(store.replyFileIndex(id), []);
  await assert.rejects(files.read(root, id, store, stored[0]));
});

test('Pi creator can reopen first-turn source links after adding a website, device sharing cannot', async t => {
  const { identity } = require('./helpers/platform-session-fixture.cjs');
  const runtime = require('../main/conversation/artifact-runtime');
  const changes = require('../main/conversation/file-change-journal');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pi-replies-')));
  const ref = 'chat-test-1234', cwd = path.join(root, 'temp', ref);
  fs.mkdirSync(cwd, { recursive: true });
  const row = { id: crypto.randomUUID(), cwd, adapterId: 'pi' };
  const session = { historyEntry: async () => ({ ok: false, notFound: true }) };
  let current = identity();
  const history = require('../main/conversation/shared-history.cjs').create({
    app: { getPath: () => root }, session, identityOf: () => current, workRoot: () => root,
  });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const messages = [], handle = { ref, cwd, sessionId: row.id, adapterId: 'pi',
    snapshot: () => ({ messages, tools: [] }), historyRow: () => messages.length ? row : null };
  history.observe(handle, current);
  async function turn(submissionId, files, answer) {
    const before = await changes.snapshot(cwd);
    for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), data);
    messages.push({ role: 'user', submissionId }, assistant('Writing files'), assistant(answer));
    await handle.captureArtifactTurn(changes.compare(before, await changes.snapshot(cwd), { turnId: submissionId }));
  }
  const originals = { 'game.js': 'const version = 1;', 'style.css': 'p{color:seagreen}', 'clean.py': text };
  await turn('first', originals, '[game.js](game.js)\n[style.css](style.css)\n[clean.py](clean.py)');
  await turn('second', { 'index.html': '<link rel="stylesheet" href="style.css"><script src="game.js"></script>' },
    '[index.html](index.html)');
  const saved = await history.store.get(row.id);
  assert.equal(saved.workOwner, undefined);
  assert.equal(saved.creator.account, 'one');
  const links = await runtime.replyFiles(handle);
  assert.deepEqual(links.map(link => link.relative).sort(), Object.keys(originals).sort());
  for (const { relative, token, messageIndex } of links) {
    assert.equal(messageIndex, 2);
    assert.equal((await runtime.replyFiles(handle, token)).text, originals[relative]);
  }
  for (const viewer of [identity('two'), { ...identity(), hub: 'https://other.invalid' }]) {
    current = viewer;
    const shared = { ...handle, historyRow: () => null };
    history.observe(shared, current);
    await assert.rejects(runtime.replyFiles(shared, links[0].token), /无法确认历史原件归属/);
  }
});

test('absolute message positions and unambiguous originals bind links across pages and revisions', () => {
  const name = 'app.js', sha256 = digest(text);
  const version = { turnId, relative: name, resource: true, source, sha256, versionId: versionId(turnId, name, sha256),
    metadata: { relative: name, size: Buffer.byteLength(text) } };
  const snap = snapshot('`app.js`');
  const archive = { versions: [version] };
  assert.deepEqual(files.capture(cwd, journal(entry(name, text)), snap, archive), []);
  const index = files.index(id, cwd, snap, archive, []);
  assert.equal(index.size, 1);
  const [{ link: row }] = index.values();
  assert.deepEqual(Object.keys(row).sort(), ['messageIndex', 'relative', 'token']);
  const page = { messages: snap.messages.slice(1), history: { leadingUserMessageIndex: 0, messageIndices: [1] } };
  assert.deepEqual(files.index(id, cwd, page, archive, []), index);
  assert.equal(files.index(id, cwd, page, { versions: [version, version] }, []).size, 0);
  for (const patch of [{ userMessageIndex: 2 }, { sessionId: 'another' }, { completedTurn: false }, { failedTurn: true }])
    assert.equal(files.index(id, cwd, snap, { versions: [{ ...version, source: { ...source, ...patch } }] }, []).size, 0);
  assert.equal(files.index(id, cwd, snapshot('see [other](other.js)'), archive, []).size, 0);
  const stored = receipt().map(({ bytes, ...file }) => ({ ...file, size: bytes.length }));
  assert.equal(files.index(id, cwd, snapshot(link), null, stored).size, 1);
  assert.equal(files.index(id, cwd, snapshot(link + '!'), null, stored).size, 0);
  assert.equal(files.index(id, cwd, snapshot(link), null, [...stored, ...stored]).size, 0);
});
