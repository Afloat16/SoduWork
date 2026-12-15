'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { EventEmitter } = require('node:events'), { pathToFileURL } = require('node:url');
const { commandFiles, instanceData, instanceFiles, relaunchArgs, create, MAX_BYTES } = require('../main/file-open.cjs');
const artifactRuntime = require('../main/conversation/artifact-runtime');
async function setup(t) {
  // Match the OS-resolved spelling (e.g. Windows TEMP versus Temp).
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-open-file-')));
  const handlers = new Map(), app = new EventEmitter();
  let ready = false, identity = 'a', reveals = 0;
  app.isReady = () => ready; app.isPackaged = false; app.getPath = () => root;
  const mainFrame = {}, sender = { mainFrame, isDestroyed: () => false, send() {},
    getURL: () => pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  const win = { isDestroyed: () => false, webContents: sender };
  const broker = create({ app, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    getWorkspace: () => win, revealWorkspace: () => reveals++, identityOf: async () => identity, ownerOf: x => x });
  const call = (channel, ...args) => handlers.get('file-open-' + channel)({ sender, senderFrame: mainFrame }, ...args);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, app, broker, call, handlers, sender, ready: () => { ready = true; },
    identity: x => { identity = x; }, reveals: () => reveals };
}
test('launch arguments preserve Unicode, spaces and metacharacters without shell evaluation', () => {
  const file = path.resolve('材料 & draft #1.html');
  assert.deepEqual(commandFiles(['app.exe', '--soduwork-open-file', file, '--updated'], process.cwd()), [file]);
  assert.deepEqual(commandFiles(['electron', 'main.js', file], process.cwd(), false), [file]);
  assert.deepEqual(commandFiles(['app.exe', '--soduwork-open-file', 'relative.txt'], process.cwd()), [path.resolve('relative.txt')]);
  assert.deepEqual(commandFiles(['app.exe', '--updated', '--soduwork-open-file', '--inspect=9'], process.cwd()), []);
  assert.deepEqual(commandFiles(['app.exe', 'https://example.com'], process.cwd()), []);
});

test('source launch switches before the known application entry never queue that entry as a file', () => {
  const entry = path.resolve(__dirname, '..'), file = path.resolve('report.html');
  assert.deepEqual(commandFiles(['electron', '--inspect=9222', entry], process.cwd(), false), []);
  assert.deepEqual(commandFiles(['electron', '--inspect=9222', entry, file], process.cwd(), false), [file]);
  assert.deepEqual(instanceData(['electron', '--inspect=9222', entry, file], process.cwd(), false),
    { soduworkOpenFiles: { version: 1, files: [file] } });
  assert.deepEqual(instanceFiles(['electron', '--inspect=9222', entry, file], process.cwd(), false), [file]);
});

test('source instance capture recognizes both loaded application entries without extra caller arguments', () => {
  const root = path.resolve(__dirname, '..'), file = path.resolve('report.html');
  for (const entry of [root, path.resolve(root, require('../package.json').main)]) {
    assert.deepEqual(instanceData(['electron', '--inspect=9222', entry], process.cwd(), false),
      { soduworkOpenFiles: { version: 1, files: [] } });
    assert.deepEqual(instanceFiles(['electron', '--inspect=9222', entry, file], process.cwd(), false), [file]);
  }
});

test('Windows source launches accept the filesystem casing of the entry and preserve requested paths',
  { skip: process.platform !== 'win32' }, () => {
    const root = path.resolve(__dirname, '..');
    const file = path.join(root, 'Mixed Case Report.txt');
    for (const entry of [root, path.join(root, require('../package.json').main)]) {
      const argv = ['electron', '--disable-gpu', entry.toUpperCase(), file];
      assert.deepEqual(commandFiles(argv, process.cwd(), false), [file]);
      const data = instanceData(argv, process.cwd(), false);
      assert.deepEqual(data.soduworkOpenFiles.files, [file]);
      assert.deepEqual(instanceFiles(argv, process.cwd(), false, data), [file]);
    }
  });

test('only the Electron entry and preceding switches are consumed on source launches', () => {
  const root = path.resolve(__dirname, '..');
  const alias = path.resolve('linked-client');
  const preload = path.resolve('preload.cjs');
  const files = [path.resolve('notes.txt'), path.join(root, require('../package.json').main)];
  for (const start of [
    ['--disable-gpu', alias],
    ['--require', preload, '-r', preload, alias],
    ['--disable-gpu', '--app=' + alias],
  ]) {
    const argv = ['electron', ...start, ...files];
    assert.deepEqual(commandFiles(argv, process.cwd(), false), files);
    assert.deepEqual(instanceData(argv, process.cwd(), false).soduworkOpenFiles.files, files);
  }
});

test('the source file broker skips the application directory when collecting cold requests', async t => {
  const h = await setup(t), file = path.join(h.root, 'report.html');
  await fs.writeFile(file, '<h1>Exact user file</h1>');
  assert.equal(h.broker.fromCommand(['electron', '--inspect=9222', h.root], process.cwd()), 0);
  assert.equal(h.broker.fromCommand(['electron', '--inspect=9222', h.root, file], process.cwd()), 1);
  const list = await h.call('list');
  assert.deepEqual(list.items.map(row => row.name), ['report.html']);
  const result = await h.call('claim', list.items[0].id);
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(result.file.path, 'utf8'), '<h1>Exact user file</h1>');
});

test('the source file broker also skips a package main script used as its entry', async t => {
  const h = await setup(t), file = path.join(h.root, 'report.html');
  const root = path.resolve(__dirname, '..'), entry = path.resolve(root, require('../package.json').main);
  await fs.writeFile(file, '<h1>Source script launch</h1>');
  assert.equal(h.broker.fromCommand(['electron', '--inspect=9222', entry], process.cwd()), 0);
  assert.equal(h.broker.fromCommand(['electron', '--inspect=9222', entry, file], process.cwd()), 1);
  const list = await h.call('list');
  assert.deepEqual(list.items.map(row => row.name), ['report.html']);
  const result = await h.call('claim', list.items[0].id);
  assert.equal(result.ok, true);
  assert.notEqual(result.file.path, file);
  assert.equal(await fs.readFile(result.file.path, 'utf8'), '<h1>Source script launch</h1>');
  assert.equal(await fs.readFile(file, 'utf8'), '<h1>Source script launch</h1>');
});

test('source entry filtering preserves relaunch handoffs and never reopens an earlier file', () => {
  const root = path.resolve(__dirname, '..'), entry = path.resolve(root, require('../package.json').main);
  const old = path.resolve('earlier.html'), current = path.resolve('材料 & current.html');
  const argv = ['electron', '--inspect=9222', entry, '--soduwork-open-file', old];
  for (const expected of [[current], []]) {
    const handoff = ['electron', ...relaunchArgs(argv, expected)];
    assert.deepEqual(commandFiles(handoff, process.cwd(), false), expected);
    assert.deepEqual(instanceData(handoff, process.cwd(), false),
      { soduworkOpenFiles: { version: 1, files: expected } });
    assert.deepEqual(instanceFiles(handoff, process.cwd(), false), expected);
    assert.deepEqual(instanceFiles(argv, process.cwd(), false,
      instanceData(handoff, process.cwd(), false)), expected);
  }
  assert.deepEqual(commandFiles([...argv, '--soduwork-relaunch-files', '{'], process.cwd(), false), []);
});

test('second-instance preserves the requested file when Chromium reorders switches', () => {
  const file = path.resolve('中文 页面 & one.html'), entry = path.resolve('main.js');
  const original = ['electron.exe', entry, '--soduwork-open-file', file];
  const reordered = ['electron.exe', '--soduwork-open-file', '--allow-file-access-from-files', entry, file];
  const data = instanceData(original, process.cwd(), false);
  assert.deepEqual(commandFiles(reordered, process.cwd(), false), []);
  assert.deepEqual(instanceFiles(reordered, process.cwd(), false, data), [file]);
  assert.deepEqual(instanceFiles(['app.exe', '--soduwork-open-file', file], process.cwd()), [file]);
  assert.deepEqual(instanceFiles(reordered, process.cwd(), false), [], 'legacy input must not guess the entry point');
  const preload = path.resolve('preload.cjs');
  const withPreload = ['electron.exe', '-r', preload, '--disable-gpu', entry, file];
  const movedSwitch = ['electron.exe', '-r', '--disable-gpu', preload, entry, file];
  assert.deepEqual(instanceFiles(movedSwitch, process.cwd(), false), []);
  assert.deepEqual(instanceFiles(movedSwitch, process.cwd(), false,
    instanceData(withPreload, process.cwd(), false)), [file]);
});

test('structured launch requests reject malformed input and never fall back to unrelated arguments', () => {
  const file = path.resolve('demo.html'), args = ['app.exe', '--soduwork-open-file', file];
  for (const request of [null, {}, { version: 2, files: [file] }, { version: 1, files: file }]) {
    assert.deepEqual(instanceFiles(args, process.cwd(), true, { soduworkOpenFiles: request }), []);
  }
  assert.deepEqual(instanceFiles(args, process.cwd(), true, { soduworkOpenFiles: {
    version: 1, files: [null, {}, 'relative.html', file + '\n', file, file],
  } }), [file]);
  const files = Array.from({length: 24}, (_, i) => path.resolve('file-' + i + '.html'));
  assert.equal(instanceFiles(args, process.cwd(), true, {soduworkOpenFiles:{version:1,files}}).length, 20);
  assert.deepEqual(instanceFiles(args, process.cwd(), false,
    instanceData(['electron.exe', path.resolve('main.js')], process.cwd(), false)), []);
});
test('OS SVG inputs preview only the isolated copy before an artifact ID exists', async t => {
  const h = await setup(t), file = path.join(h.root, '小鸟.SVG');
  await fs.writeFile(file, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  h.broker.enqueue([file]);
  const result = await h.call('claim', (await h.call('list')).items[0].id);
  assert.equal(result.preview, true);
  assert.equal(result.file.type, 'image/svg+xml');
  const target = require('../main/pi-session/attachment-contract').previewPath(result.file.previewRef);
  assert.equal(target, result.file.path);
  assert.notEqual(target, file);
  assert.equal(path.dirname(target), result.cwd);
});
test('cold OS request snapshots previewable files before opening a conversation', async t => {
  const h = await setup(t), file = path.join(h.root, '中文 页面.html');
  await fs.writeFile(file, '<h1>原文件</h1>');
  let prevented = false; h.app.emit('open-file', { preventDefault: () => { prevented = true; } }, file);
  h.broker.enqueue([file]); assert.ok(prevented); assert.equal(h.reveals(), 0);
  h.ready(); h.broker.signal(); assert.equal(h.reveals(), 1);
  const list = await h.call('list'); assert.equal(list.items.length, 1);
  const result = await h.call('claim', list.items[0].id);
  assert.equal(result.ok, true); assert.equal(result.preview, true);
  assert.equal(result.isolated, true); assert.equal(result.workspaceLabel, '隔离工作区');
  assert.equal(result.cwd, path.dirname(result.file.path)); assert.notEqual(result.file.path, file);
  assert.match(result.file.path, /file-inputs/);
  assert.equal(await fs.readFile(result.file.path, 'utf8'), '<h1>原文件</h1>');
  await fs.writeFile(result.file.path, '<h1>模型修改副本</h1>');
  assert.equal(await fs.readFile(file, 'utf8'), '<h1>原文件</h1>');
  const preview = await artifactRuntime.previewInput({ cwd: result.cwd }, 'file-open-input-preview', result.file.path);
  assert.equal(preview.ok, true); artifactRuntime.closeRef('file-open-input-preview');
  await h.call('ack', result.id); assert.deepEqual((await h.call('list')).items, []);
});
test('unsupported files are prepared once as bounded private attachments without extraction', async t => {
  const h = await setup(t), file = path.join(h.root, 'notes.zip'), bytes = Buffer.from([0, 1, 255, 42]);
  await fs.writeFile(file, bytes); h.broker.enqueue([file]);
  const id = (await h.call('list')).items[0].id;
  const results = await Promise.all([h.call('claim', id), h.call('claim', id)]);
  const r = results[0]; assert.equal(r.preview, false);
  assert.equal(r.isolated, true); assert.equal(r.workspaceLabel, '隔离工作区');
  assert.equal(r.cwd, path.dirname(r.file.path));
  assert.notEqual(r.file.path, file); assert.deepEqual(await fs.readFile(r.file.path), bytes);
  assert.equal(results[1].file.path, r.file.path);
  h.identity('b'); assert.equal((await h.call('claim', id)).ok, false);
  assert.deepEqual((await h.call('list')).items, [], 'another account cannot see the previous claimed file names');
});
test('unknown IDs, subframes and other windows cannot read an arbitrary path', async t => {
  const h = await setup(t);
  assert.equal((await h.call('claim', path.join(h.root, 'secret.txt'))).ok, false);
  assert.equal((await h.handlers.get('file-open-list')({ sender: h.sender, senderFrame: {} })).ok, false);
  assert.equal((await h.handlers.get('file-open-list')({ sender: { ...h.sender }, senderFrame: h.sender.mainFrame })).ok, false);
});
test('deleted paths, folders and oversized files report a recoverable error', async t => {
  const h = await setup(t), huge = path.join(h.root, 'large.txt');
  await fs.writeFile(huge, ''); await fs.truncate(huge, MAX_BYTES + 1);
  h.broker.enqueue([path.join(h.root, 'gone.txt'), h.root, huge]);
  for (const row of (await h.call('list')).items) {
    const r = await h.call('claim', row.id); assert.equal(r.ok, false); assert.ok(r.reason);
  }
  assert.equal((await h.call('list')).items.length, 3, 'failure remains retryable until acknowledged');
});
test('large text is prepared as an attachment instead of blocking the text renderer', async t => {
  const h = await setup(t), file = path.join(h.root, 'large.log.txt');
  await fs.writeFile(file, ''); await fs.truncate(file, 2 * 1024 * 1024 + 1);
  h.broker.enqueue([file]); const id = (await h.call('list')).items[0].id;
  const result = await h.call('claim', id);
  assert.equal(result.ok, true); assert.equal(result.preview, false);
  assert.equal((await fs.stat(result.file.path)).size, 2 * 1024 * 1024 + 1);
});
