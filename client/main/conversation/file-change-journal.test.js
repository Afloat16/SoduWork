'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const journal = require('./file-change-journal');

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-change-journal-'));
}

test('workspace receipts accept both native path spellings and reject links and foreign roots', async t => {
  const root = await fs.realpath(await tempDir());
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const long = path.join(root, 'Conversation Workspace'), short = path.join(root, 'ALTXYZ~9');
  const other = path.join(root, 'other'), linked = path.join(root, 'junction');
  await Promise.all([long, short, other].map(directory => fs.mkdir(directory)));
  await fs.symlink(long, linked, process.platform === 'win32' ? 'junction' : 'dir');

  // Model a Windows 8.3 spelling without requiring the test volume to enable short names.
  const { realpathSync } = require('node:fs'), native = realpathSync.native;
  t.mock.method(realpathSync, 'native', value => native(value === short ? long : value));
  for (const [left, right, expected] of [[short, long, true], [short, other, false], [linked, long, false]]) {
    assert.equal(journal.matchesRoot(left, right), expected);
    assert.equal(journal.matchesRoot(right, left), expected);
  }
});

test('macOS journal roots accept system aliases in both directions and reject links below them', {
  skip: process.platform !== 'darwin',
}, async t => {
  for (const parent of ['/var/tmp', '/tmp']) {
    const root = await fs.mkdtemp(path.join(parent, 'soduwork-journal-alias-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const real = await fs.realpath(root);
    assert.notEqual(root, real);
    assert.equal(journal.matchesRoot(root, real), true);
    assert.equal(journal.matchesRoot(real, root), true);
    const workspace = path.join(root, 'workspace'), alias = path.join(root, 'alias');
    await fs.mkdir(workspace);
    await fs.symlink(workspace, alias);
    assert.equal(journal.matchesRoot(alias, await fs.realpath(workspace)), false);
  }
});

test('compare reports created, modified and deleted files with bounded content', async () => {
  const cwd = await tempDir();
  await fs.writeFile(path.join(cwd, 'changed.md'), 'before\n', 'utf8');
  await fs.writeFile(path.join(cwd, 'deleted.txt'), 'gone\n', 'utf8');
  const before = await journal.snapshot(cwd);
  await fs.writeFile(path.join(cwd, 'changed.md'), 'after\n', 'utf8');
  await fs.writeFile(path.join(cwd, 'created.js'), 'export default 1;\n', 'utf8');
  await fs.rm(path.join(cwd, 'deleted.txt'));
  const after = await journal.snapshot(cwd);
  const result = journal.compare(before, after, { turnId: 'turn-1' });
  assert.deepEqual(result.stats, { created: 1, modified: 1, deleted: 1, renamed: 0, total: 3 });
  assert.equal(result.turnId, 'turn-1');
  const modified = result.files.find(file => file.path === 'changed.md');
  assert.equal(modified.action, 'modified');
  assert.equal(modified.before.text, 'before\n');
  assert.equal(modified.after.text, 'after\n');
  assert.equal(result.files.find(file => file.path === 'created.js').action, 'created');
  assert.equal(result.files.find(file => file.path === 'deleted.txt').action, 'deleted');
  await fs.rm(cwd, { recursive: true, force: true });
});

test('snapshot excludes runtime directories and does not follow symlinks', async () => {
  const cwd = await tempDir();
  await fs.mkdir(path.join(cwd, 'node_modules'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'node_modules', 'ignored.js'), 'ignored', 'utf8');
  await fs.writeFile(path.join(cwd, 'visible.js'), 'visible', 'utf8');
  const outside = await tempDir();
  await fs.writeFile(path.join(outside, 'secret.js'), 'secret', 'utf8');
  try { await fs.symlink(outside, path.join(cwd, 'linked')); } catch (_) { /* Windows may deny symlinks in CI. */ }
  const snap = await journal.snapshot(cwd);
  assert.ok(snap.files['visible.js']);
  assert.equal(snap.files['node_modules/ignored.js'], undefined);
  assert.equal(snap.files['linked/secret.js'], undefined);
  await fs.rm(cwd, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

test('snapshot bounds concurrent reads and spends file and text budgets in directory order', async t => {
  const cwd = await tempDir();
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  await Promise.all(names.map(name => fs.writeFile(path.join(cwd, name), name)));
  // Fix enumeration and stat order, then complete outstanding reads in reverse.
  const entries = await fs.readdir(cwd, { withFileTypes: true });
  t.mock.method(fs, 'readdir', async () => entries.sort((a, b) => a.name.localeCompare(b.name)));
  t.mock.method(fs, 'stat', require('node:fs').statSync);
  const pending = [], completed = [];
  t.mock.method(fs, 'readFile', file => new Promise((resolve, reject) => {
    const name = path.basename(file);
    pending.push(() => {
      completed.push(name);
      if (name === 'b') reject(new Error('file disappeared'));
      else resolve(Buffer.from(name));
    });
    if (pending.length === 1) setImmediate(() => {
      while (pending.length) pending.pop()();
    });
  }));
  const snap = await journal.snapshot(cwd, { maxFiles: 5, maxTotalTextBytes: 2 });
  assert.deepEqual(completed, ['d', 'c', 'b', 'a', 'f', 'e']);
  assert.deepEqual(Object.keys(snap.files), ['a', 'c', 'd', 'e', 'f']);
  assert.equal(snap.truncated, true);
  assert.deepEqual(Object.values(snap.files).map(f => [f.text, f.textTruncated]), [
    ['a', false], ['c', false], [null, true], [null, true], [null, true],
  ]);
});

test('snapshot propagates cancellation during prefetch instead of skipping the file', async t => {
  const cwd = await tempDir();
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.writeFile(path.join(cwd, 'file.txt'), 'text');
  const controller = new AbortController();
  let signal;
  t.mock.method(fs, 'readFile', async (_file, opts) => {
    signal = opts?.signal;
    controller.abort();
    throw new Error('read cancelled');
  });
  await assert.rejects(journal.snapshot(cwd, { signal: controller.signal }), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(signal, controller.signal);
});

test('a capped scan does not report unchanged displaced paths as deleted or created', async t => {
  const cwd = await tempDir();
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.writeFile(path.join(cwd, 'b.txt'), 'unchanged');
  await fs.writeFile(path.join(cwd, 'c.txt'), 'old');
  const before = await journal.snapshot(cwd);
  await fs.writeFile(path.join(cwd, 'a.txt'), 'new');
  await fs.writeFile(path.join(cwd, 'b.txt'), 'modified');
  const after = await journal.snapshot(cwd, { maxFiles: 2 });
  assert.equal(after.truncated, true);
  const changes = journal.compare(before, after);
  assert.deepEqual(changes.files.map(row => [row.path, row.action]), [['a.txt', 'created'], ['b.txt', 'modified']]);
  assert.equal(changes.truncated, true);
  const reverse = journal.compare(after, before);
  assert.deepEqual(reverse.files.map(row => [row.path, row.action]), [['a.txt', 'deleted'], ['b.txt', 'modified']]);
});

test('snapshot without a workspace never scans the process cwd', async () => {
  const snap = await journal.snapshot('');
  assert.equal(snap.cwd, '');
  assert.deepEqual(snap.files, {});
});

test('capture returns changes and preserves the wrapped result', async () => {
  const cwd = await tempDir();
  const captured = await journal.capture(cwd, 'turn-2', async () => {
    await fs.writeFile(path.join(cwd, 'result.json'), '{"ok":true}\n', 'utf8');
    return 42;
  });
  assert.equal(captured.value, 42);
  assert.equal(captured.changes.stats.created, 1);
  assert.equal(captured.changes.files[0].after.text, '{"ok":true}\n');
  await fs.rm(cwd, { recursive: true, force: true });
});

test('compare recognizes a same-content rename', async () => {
  const cwd = await tempDir();
  await fs.writeFile(path.join(cwd, 'old.txt'), 'same', 'utf8');
  const before = await journal.snapshot(cwd);
  await fs.rename(path.join(cwd, 'old.txt'), path.join(cwd, 'new.txt'));
  const after = await journal.snapshot(cwd);
  const result = journal.compare(before, after, { turnId: 'turn-rename' });
  assert.deepEqual(result.stats, { created: 0, modified: 0, deleted: 0, renamed: 1, total: 1 });
  assert.deepEqual(result.files[0], {
    path: 'new.txt', previousPath: 'old.txt', action: 'renamed',
    before: result.files[0].before, after: result.files[0].after,
  });
  await fs.rm(cwd, { recursive: true, force: true });
});

test('capture attaches file changes when the wrapped operation fails', async () => {
  const cwd = await tempDir();
  await assert.rejects(
    journal.capture(cwd, 'turn-3', async () => {
      await fs.writeFile(path.join(cwd, 'partial.txt'), 'partial', 'utf8');
      throw new Error('failed');
    }),
    error => error.message === 'failed' && error.fileChanges?.stats.created === 1,
  );
  await fs.rm(cwd, { recursive: true, force: true });
});

test('ambiguous content does not reuse a rename target or discard unrelated changes', () => {
  const file = (path, hash) => ({ path, hash, exists: true, text: hash });
  const before = { files: { 'a.txt': file('a.txt', 'same'), 'b.txt': file('b.txt', 'same'), 'z.txt': file('z.txt', 'old') } };
  const after = { files: { 'c.txt': file('c.txt', 'same'), 'z.txt': file('z.txt', 'new') } };
  const result = journal.compare(before, after);
  assert.deepEqual(result.stats, { created: 1, modified: 1, deleted: 2, renamed: 0, total: 4 });
  assert.deepEqual(result.files.map(row => [row.path, row.action]), [
    ['a.txt', 'deleted'], ['b.txt', 'deleted'], ['c.txt', 'created'], ['z.txt', 'modified'],
  ]);
  assert.deepEqual(journal.compare(after, before).stats,
    { created: 2, modified: 1, deleted: 1, renamed: 0, total: 4 });
});
