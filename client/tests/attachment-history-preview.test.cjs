'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const contract = require('../main/pi-session/attachment-contract');

function fixture(t, profilePath = value => value, parent = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(parent, 'soduwork-history-image-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(parent));
    assert.ok(path.basename(root).startsWith('soduwork-history-image-'));
    fs.rmSync(root, {recursive: true, force: true});
  });
  const cwd = path.join(root, 'project'), work = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZioAAAAASUVORK5CYII=', 'base64');
  const write = name => {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), {recursive: true}); fs.writeFileSync(target, bytes);
    return target;
  };
  let messages = [], current = true;
  const revealed = [];
  const sender = { mainFrame: {} }, event = { sender, senderFrame: sender.mainFrame };
  const handle = {cwd, attachedWindow: { webContents: sender }, snapshot: () => ({messages})}, handlers = new Map();
  require('../main/pi-session/artifact-ipc').install({app: {getPath: () => profilePath(root)},
    ipcMain: {handle: (name, fn) => handlers.set(name, fn)}, BrowserWindow: {}, workDir: () => work,
    revealInput: target => revealed.push(target),
    session: {get: ref => current && ref === 'chat-reopened' ? handle : null}});
  return {root, bytes, write, handle, revealed,
    open: target => handlers.get('pi-session-open-input-attachment')(event, 'chat-reopened', contract.previewRef(target)),
    record(target, role = 'user') {
      // Round trip through the same legacy message protocol used by history.
      messages = [{role, attachments: contract.parse(contract.augment('旧图片', [{path: target, name: '旧图片.png'}])).files}];
    },
    close() { current = false; },
    read: target => handlers.get('pi-session-attachment-image')(event, 'chat-reopened', contract.previewRef(target), 'full'),
    copy: target => handlers.get('pi-session-copy-attachment-image')(event, 'chat-reopened', contract.previewRef(target)),
  };
}

test('reopened history reads the exact recorded image from its original runtime staging folder', async t => {
  const f = fixture(t), target = f.write('work/temp/chat-original/.soduwork-inputs/old.png');
  f.record(target);
  const result = await f.read(target);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(Buffer.from(result.data, 'base64'), f.bytes);
  assert.equal(result.mimeType, 'image/png');
});

test('current workspace and current staging attachments still preview normally', async t => {
  const f = fixture(t);
  for (const target of [f.write('project/current.png'), f.write('work/temp/chat-reopened/.soduwork-inputs/current.png')]) {
    const result = await f.read(target);
    assert.equal(result.ok, true, result.reason);
  }
  assert.equal((await f.read('current.png')).ok, true);
});

test('history authorization never grants its sibling files, another conversation or arbitrary recorded paths', async t => {
  const f = fixture(t), own = f.write('work/temp/chat-original/.soduwork-inputs/own.png');
  f.record(own);
  for (const other of [f.write('work/temp/chat-original/.soduwork-inputs/sibling.png'),
    f.write('work/temp/chat-other/.soduwork-inputs/other.png')]) {
    assert.equal((await f.read(other)).ok, false);
    assert.equal((await f.copy(other)).ok, false);
  }
  for (const outside of [f.write('outside.png'), f.write('work/temp/chat-original/not-input.png')]) {
    f.record(outside);
    assert.equal((await f.read(outside)).ok, false);
  }
  f.record(own, 'assistant');
  assert.equal((await f.read(own)).ok, false);
  f.record(own); f.close();
  assert.equal((await f.read(own)).ok, false);
});

test('history preview rejects directory junctions escaping the original staging location', async t => {
  const f = fixture(t), outside = f.write('outside/image.png');
  const link = path.join(f.root, 'work/temp/chat-original/.soduwork-inputs');
  fs.mkdirSync(path.dirname(link), {recursive: true});
  fs.symlinkSync(path.dirname(outside), link, process.platform === 'win32' ? 'junction' : 'dir');
  const target = path.join(link, 'image.png');
  f.record(target);
  assert.equal((await f.read(target)).ok, false);
});

test('missing historic images fail explicitly without substituting a same-name current image', async t => {
  const f = fixture(t), target = f.write('work/temp/chat-original/.soduwork-inputs/gone.png');
  f.write('work/temp/chat-reopened/.soduwork-inputs/gone.png');
  f.record(target); fs.unlinkSync(target);
  const result = await f.read(target);
  assert.equal(result.ok, false);
  assert.equal(result.reason, '本机附件文件已不存在，请重新添加原文件');
  assert.equal((await f.copy(target)).reason, result.reason);
});

test('owner requirement preview reads recorded images without granting access to the whole workspace', async t => {
  const f = fixture(t), cwd = f.handle.cwd, app = { getPath: () => f.root };
  const bindings = require('../main/conversation/workspace-binding.cjs');
  Object.assign(f.handle, { sessionId: 'original', cwd: undefined, requirementPreview: { cwd } });
  bindings.write(app, 'original', bindings.capture(cwd), null);
  const target = f.write('project/recorded.png'), sibling = f.write('project/unrelated.png');
  f.record(target);
  assert.equal((await f.read(target)).ok, true);
  assert.equal((await f.read(sibling)).ok, false);
  fs.renameSync(cwd, cwd + '-renamed');
  f.write('project/recorded.png');
  assert.equal((await f.read(target)).ok, false, 'A replacement directory cannot inherit an image grant');
  const staged = f.write('work/temp/chat-original/.soduwork-inputs/recorded.png');
  f.record(staged);
  assert.equal((await f.read(staged)).ok, true);
});

test('a passive local history can preview only its recorded user inputs after reopening', async t => {
  const f = fixture(t), cwd = path.join(f.root, 'work/temp/chat-original');
  Object.assign(f.handle, { cwd: undefined, localReplica: true, resolveInputDirectory: async () => cwd });
  const staged = f.write('work/temp/chat-original/.soduwork-inputs/pasted.png');
  const sibling = f.write('work/temp/chat-original/.soduwork-inputs/other.png');
  const relative = '.soduwork-inputs/pasted.png';
  const unrelated = f.write('project/unrelated.png');
  f.record(unrelated);
  assert.equal((await f.read(unrelated)).ok, false);
  for (const source of [staged, relative]) {
    f.record(source);
    const result = await f.read(source);
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(Buffer.from(result.data, 'base64'), f.bytes);
    assert.equal((await f.read(sibling)).ok, false);
    f.record(source, 'assistant');
    assert.equal((await f.read(source)).ok, false);
  }
  f.handle.resolveInputDirectory = async () => '';
  f.record(staged);
  assert.equal((await f.read(staged)).ok, true, 'Managed inputs outlive a removed workspace');
  f.handle.resolveInputDirectory = async () => { throw Error('Session owner changed'); };
  assert.equal((await f.read(staged)).ok, false);
  assert.equal((await f.copy(staged)).ok, false);
});

test('an earlier history page can preview its displayed input until its local handle closes', async t => {
  const f = fixture(t), staged = f.write('work/temp/chat-original/.soduwork-inputs/earlier.png');
  Object.assign(f.handle, { localReplica: true, cwd: undefined,
    hasPresentedInputAttachment: ref => ref === contract.previewRef(staged),
    resolveInputDirectory: async () => '',
  });
  const result = await f.read(staged);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(Buffer.from(result.data, 'base64'), f.bytes);
  f.handle.resolveInputDirectory = async () => { f.close(); return ''; };
  assert.equal((await f.read(staged)).ok, false);
});

test('a reopened Runner chat previews and reveals only recorded inputs belonging to its native run', async t => {
  const f = fixture(t), app = { getPath: () => f.root };
  const row = { id: 'own-run', adapterId: 'opencode' };
  const owns = run => require('../main/conversation/presented-input-attachments.cjs').ownsRunnerInputs(app, row, run);
  Object.assign(f.handle, { sessionId: row.id, adapterId: row.adapterId, historyRow: () => row });
  const image = f.write('runner/data/local-runs/own-run/inputs/image.png');
  const file = f.write('runner/data/local-runs/own-run/inputs/notes.bin');
  const sibling = f.write('runner/data/local-runs/own-run/inputs/other.png');
  const unrelated = f.write('runner/data/local-runs/other-run/inputs/image.png');
  for (const passive of [false, true]) {
    if (passive) Object.assign(f.handle, { cwd: undefined, localReplica: true, resolveInputDirectory: async () => '', ownsRunnerInputs: owns });
    // Windows can give Electron a short profile path and Runner its long spelling.
    for (const recorded of new Set([image, fs.realpathSync.native(image)])) {
      f.record(recorded);
      const read = await f.read(recorded);
      assert.equal(read.ok, true, read.reason);
      assert.deepEqual(Buffer.from(read.data, 'base64'), f.bytes);
    }
    assert.equal((await f.read(sibling)).ok, false);
    f.record(file);
    assert.equal((await f.open(file)).revealed, true);
    assert.equal(f.revealed.at(-1), fs.realpathSync.native(file));
    f.record(unrelated);
    assert.equal((await f.read(unrelated)).ok, false);
  }
  const alias = path.join(f.root, 'runner/data/local-runs/own-run/inputs/junction');
  const external = f.write('outside/image.png');
  fs.symlinkSync(path.dirname(external), alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.record(path.join(alias, 'image.png'));
  assert.equal((await f.read(path.join(alias, 'image.png'))).ok, false);
  f.handle.ownsRunnerInputs = async () => false;
  f.record(image);
  assert.equal((await f.read(image)).ok, false);
});

test('a canonical profile can reopen the original Runner attachment recorded through an OS profile alias', async t => {
  const f = fixture(t, fs.realpathSync.native);
  Object.assign(f.handle, { localReplica: true, resolveInputDirectory: async () => '', ownsRunnerInputs: run => run === 'own-run' });
  const file = f.write('runner/data/local-runs/own-run/inputs/original.png');
  f.record(file);
  const result = await f.read(file);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(Buffer.from(result.data, 'base64'), f.bytes);
});

test('macOS Runner records under /var reopen under /private/var only for the recorded run and file', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = fixture(t, fs.realpathSync.native, '/var/tmp');
  assert.notEqual(f.root, fs.realpathSync.native(f.root));
  Object.assign(f.handle, { localReplica: true, resolveInputDirectory: async () => '',
    ownsRunnerInputs: run => run === 'own-run' });
  const file = f.write('runner/data/local-runs/own-run/inputs/original.png');
  f.record(file);
  const reply = await f.read(file);
  assert.equal(reply.ok, true, reply.reason);
  assert.deepEqual(Buffer.from(reply.data, 'base64'), f.bytes);
  assert.equal((await f.read(f.write('runner/data/local-runs/own-run/inputs/sibling.png'))).ok, false);
  const foreign = f.write('runner/data/local-runs/other-run/inputs/other.png');
  f.record(foreign);
  assert.equal((await f.read(foreign)).ok, false);
  const linked = path.join(f.root, 'alias');
  fs.symlinkSync(f.root, linked);
  const indirect = path.join(linked, path.relative(f.root, file));
  f.record(indirect);
  assert.equal((await f.read(indirect)).ok, false);
});

test('project directories that resemble Runner archives keep normal image previews', async t => {
  const f = fixture(t, fs.realpathSync.native);
  const project = f.write('project/runner/data/local-runs/project-run/inputs/diagram.png');
  const image = await f.read(project);
  assert.equal(image.ok, true, image.reason);
  assert.deepEqual(Buffer.from(image.data, 'base64'), f.bytes);
  // A broad workspace must not turn other files in the actual archive into previews.
  f.handle.cwd = f.root;
  const nested = f.write('runner/data/local-runs/own-run/notes/nested/image.png');
  assert.equal((await f.read(nested)).ok, false);
});
