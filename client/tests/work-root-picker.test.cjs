'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function fixture(t, fileSystem = fs, platform = process.platform) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-root-picker-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temporary)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  const app = { getPath: name => path.join(temporary, name) };
  fs.mkdirSync(app.getPath('userData'));
  const file = path.resolve(__dirname, '../main/pi-session/environment-ipc.js');
  const localRequire = createRequire(file);
  const module = { exports: {} };
  const owner = {};
  const sessions = new Map(), opened = [];
  const sender = { mainFrame: {} };
  const shell = { async openPath(dir) { opened.push(dir); return ''; } };
  const picker = { result: { canceled: true, filePaths: [] }, calls: [] };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, console, Promise, setTimeout, clearTimeout, process: { platform },
    require(name) {
      if (name === 'fs') return fileSystem;
      if (name === 'electron') return {
        shell, BrowserWindow: { fromWebContents: () => owner },
        dialog: { async showOpenDialog(parent, options) {
          picker.calls.push({ parent, options });
          return picker.result;
        } },
      };
      if (name === '../native-locale.cjs') return { dialogOptions: value => value };
      return localRequire(name);
    },
  }, { filename: file });
  const config = module.exports.createConfiguration(() => app);
  const handlers = new Map();
  function install(save = config._saveConf) {
    module.exports.install({ app, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      session: sessions, isRemote: handle => sessions.remote === handle.sessionId, identityOf: async () => ({}), capabilityGrantsOf: () => [],
      _skillDirs: () => [], ...config, _saveConf: save });
  }
  install();
  return { temporary, app, picker, owner, config, install, sessions, opened, sender, shell,
    open: (ref, event = { sender, senderFrame: sender.mainFrame }) => handlers.get('pi-session-open-session-workdir')(event, ref),
    draft: ref => handlers.get('pi-session-open-session-workdir')({ sender, senderFrame: sender.mainFrame }, ref, 'new-chat'),
    dialogue: ref => handlers.get('pi-session-open-session-workdir')({ sender, senderFrame: sender.mainFrame }, ref, 'device-dialogue'),
    reopen: () => module.exports.createConfiguration(() => app),
    select: options => handlers.get('pi-session-pick-workdir')({ sender: {} }, options),
    save: dir => handlers.get('pi-session-save-workdir')({ sender: {} }, dir) };
}

test('native folder selection persists the chosen directory for new conversations after restart', async t => {
  const f = fixture(t);
  const selected = path.join(f.temporary, 'selected folder');
  fs.mkdirSync(selected);
  f.picker.result = { canceled: false, filePaths: [selected] };
  f.config._saveConf({ workDir: f.temporary });
  const result = await f.select({ defaultPath: f.temporary, persist: false });
  assert.equal(result.ok, true);
  assert.equal(result.dir, selected);
  assert.deepEqual(fs.readdirSync(selected), []);
  assert.equal(f.config.workDir(f.app), f.temporary, 'selection alone must not change the native root');
  assert.equal((await f.save(result.dir)).ok, true);
  assert.equal(f.picker.calls[0].parent, f.owner);
  assert.equal(f.picker.calls[0].options.defaultPath, f.temporary);
  assert.deepEqual(Array.from(f.picker.calls[0].options.properties), ['openDirectory', 'createDirectory']);
  const restarted = f.reopen();
  assert.equal(restarted.workDir(f.app), selected);
  assert.equal(restarted._newSessionCwd(f.app, 'next-chat', {}), path.join(selected, 'temp', 'next-chat'));
});

test('canceling the native picker preserves the persisted directory', async t => {
  const f = fixture(t);
  f.config._saveConf({ workDir: f.temporary });
  const before = fs.readFileSync(path.join(f.app.getPath('userData'), 'chat-config.json'), 'utf8');
  const result = await f.select();
  assert.equal(result.canceled, true);
  assert.equal(f.picker.calls[0].options.defaultPath, f.temporary);
  assert.equal(fs.readFileSync(path.join(f.app.getPath('userData'), 'chat-config.json'), 'utf8'), before);
});

test('a writable filesystem root retains its absolute path when selected', async t => {
  const f = fixture(t, { ...fs, accessSync() {},
    mkdtempSync: prefix => fs.mkdtempSync(path.join(os.tmpdir(), path.basename(prefix))) });
  const selected = path.parse(f.temporary).root;
  f.picker.result = { canceled: false, filePaths: [selected] };
  const result = await f.select({ defaultPath: selected });
  assert.equal(result.ok, true);
  assert.equal(f.picker.calls[0].options.defaultPath, selected);
  assert.equal(f.reopen()._conf().workDir, selected);
  assert.equal(path.isAbsolute(result.dir), true);
});

test('a failed settings write does not report a successful directory change', async t => {
  const f = fixture(t);
  const selected = path.join(f.temporary, 'new');
  fs.mkdirSync(selected);
  f.config._saveConf({ workDir: f.temporary });
  f.install(patch => ({ ...f.config._conf(), ...patch }));
  f.picker.result = { canceled: false, filePaths: [selected] };
  const result = await f.save(selected);
  assert.equal(result.ok, false);
  assert.equal(result.reason, '无法保存工作目录，请重试');
  assert.equal(f.reopen().workDir(f.app), f.temporary);
});

test('saving an invalid directory preserves the native work root', async t => {
  const f = fixture(t);
  f.config._saveConf({ workDir: f.temporary });
  const ordinaryFile = path.join(f.temporary, 'file.txt');
  fs.writeFileSync(ordinaryFile, 'not a directory');
  for (const dir of ['', 'relative/path', ordinaryFile, path.join(f.temporary, 'missing')]) {
    assert.equal((await f.save(dir)).ok, false);
    assert.equal(f.reopen().workDir(f.app), f.temporary);
  }
});

test('unusable picker results report a reason and preserve the saved directory', async t => {
  const f = fixture(t);
  f.config._saveConf({ workDir: f.temporary });
  const ordinaryFile = path.join(f.temporary, 'file.txt');
  fs.writeFileSync(ordinaryFile, 'not a directory');
  for (const selected of [ordinaryFile, path.join(f.temporary, 'unmounted')]) {
    f.picker.result = { canceled: false, filePaths: [selected] };
    for (const persist of [false, true]) {
      const result = await f.select({ persist });
      assert.equal(result.ok, false);
      assert.ok(result.reason);
      assert.equal(f.reopen()._conf().workDir, f.temporary);
    }
  }
});

test('read-only folders cannot be returned by the picker or saved directly', async t => {
  const f = fixture(t, { ...fs, accessSync(dir, mode) {
    if (mode & fs.constants.W_OK) throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
    fs.accessSync(dir, mode);
  } });
  f.config._saveConf({ workDir: f.temporary });
  const selected = path.join(f.temporary, 'read-only');
  fs.mkdirSync(selected);
  f.picker.result = { canceled: false, filePaths: [selected] };
  for (const result of [await f.save(selected), await f.select({ persist: false }), await f.select()]) {
    assert.equal(result.ok, false);
    assert.ok(result.reason);
  }
  assert.equal(f.reopen()._conf().workDir, f.temporary);
});

test('Windows folder ACLs can deny creation even after the access check succeeds', async t => {
  const f = fixture(t, { ...fs, accessSync() {}, mkdtempSync() {
    throw Object.assign(new Error('Access is denied'), { code: 'EPERM' });
  } }, 'win32');
  f.config._saveConf({ workDir: f.temporary });
  const selected = path.join(f.temporary, 'acl-protected');
  fs.mkdirSync(selected);
  assert.equal((await f.save(selected)).ok, false);
  assert.equal(f.reopen()._conf().workDir, f.temporary);
});
function historyFixture(t) {
  const f = fixture(t), id = 'native-chat';
  const context = require('../main/conversation/requirement-context');
  const { identity } = require('./helpers/platform-session-fixture.cjs');
  let actor = identity();
  t.mock.method(context, 'cachedIdentity', () => actor);
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(f.temporary, 'workspace-')));
  const row = { id, adapterId: 'deepseek', cwd: dir, localReplica: true, creator: { hub: actor.hub, account: 'one' } };
  const handle = { localReplica: true, sessionId: id, adapterId: row.adapterId, attachedWindow: { webContents: f.sender } };
  f.sessions.set('view', handle);
  f.sessions.indexedHistoryRow = async () => row;
  f.sessions.archivedConversation = async () => ({ ...row });
  return { ...f, dir, row, handle, switchUser: () => { actor = identity('two'); } };
}

test('open location resolves a DeepSeek archive from its verified binding without starting a runtime', async t => {
  const f = historyFixture(t), bindings = require('../main/conversation/workspace-binding.cjs');
  const binding = bindings.capture(f.dir);
  bindings.write(f.app, f.row.id, binding, null);
  f.sessions.archivedConversation = async () => { throw Error('Native runtime unavailable'); };
  const result = await f.open('view');
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(f.opened, [f.dir]);
  assert.equal(f.handle.cwd, undefined);
  fs.renameSync(f.dir, f.dir + '-moved');
  fs.mkdirSync(f.dir);
  assert.equal((await f.open('view')).reason, '原工作目录已移动、被替换或无法验证，请重新定位工作目录');
  fs.rmdirSync(f.dir);
  assert.equal((await f.open('view')).ok, false);
  assert.equal(fs.existsSync(f.dir), false, 'Opening a missing folder must not recreate it');
  assert.equal(f.opened.length, 1);
});

test('an unresolved Pi draft carries only verified file names and history counts', async t => {
  const f = historyFixture(t);
  f.row.adapterId = f.handle.adapterId = 'pi';
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'HISTORY_UNRESOLVED_TOOLS' } });
  assert.equal((await f.draft('view')).ok, false);
  f.handle.historyRow = () => ({ ...f.row, title: 'Agent delivery' });
  f.handle.verifyHistoryDraft = async guard => {
    guard();
    return { messageCount: 2, unknownTools: 1 };
  };
  f.handle.historyArtifacts = {
    snapshotAsync: async () => ({ delivery: { items: [
      { relative: 'output/guide.md', path: 'verified' }, { relative: 'draft.md', path: 'missing' },
    ] } }),
    prepare: async id => id === 'verified',
    verify: id => id === 'verified',
  };
  assert.deepEqual(await f.draft('view'), { ok: true, cwd: f.dir,
    reference: { title: 'Agent delivery', messageCount: 2, unknownTools: 1, files: ['guide.md'] } });
  assert.deepEqual(f.opened, []);
  f.handle.verifyHistoryDraft = async guard => {
    guard();
    f.sessions.indexedHistoryRow = async () => ({ ...f.row, revision: 2 });
    return { messageCount: 2, unknownTools: 1 };
  };
  assert.equal((await f.draft('view')).ok, false, 'A separate catalog update invalidates the draft lookup');
});

test('a fresh draft can use only the verified folder of the current oversized preview', async t => {
  const f = historyFixture(t);
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'HISTORY_TOO_LARGE' } });
  assert.deepEqual(await f.draft('view'), { ok: true, cwd: f.dir });
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'NATIVE_SEGMENT_UNAVAILABLE' } });
  assert.deepEqual(await f.draft('view'), { ok: true, cwd: f.dir });
  assert.deepEqual(f.opened, []);
  f.handle.snapshot = () => ({});
  assert.equal((await f.draft('view')).ok, false);
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'HISTORY_TOO_LARGE' } });
  f.switchUser();
  assert.equal((await f.draft('view')).ok, false);
});

test('a missing archive directory permits an independent draft only for the verified owner', async t => {
  const f = historyFixture(t);
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'NATIVE_SEGMENT_UNAVAILABLE' } });
  const bindings = require('../main/conversation/workspace-binding.cjs');
  fs.renameSync(f.dir, f.dir + '-moved');
  assert.deepEqual(await f.draft('view'), { ok: true });
  fs.renameSync(f.dir + '-moved', f.dir);
  bindings.write(f.app, f.row.id, bindings.capture(f.dir), null);
  fs.renameSync(f.dir, f.dir + '-moved');
  assert.deepEqual(await f.draft('view'), { ok: true });
  const lookup = f.sessions.indexedHistoryRow;
  f.sessions.indexedHistoryRow = async id => { f.switchUser(); return lookup(id); };
  assert.equal((await f.draft('view')).ok, false);
  assert.deepEqual(f.opened, []);
});

test('a draft from oversized history gets a new scratch directory, including after a work root change', async t => {
  const f = historyFixture(t);
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'HISTORY_TOO_LARGE' } });
  const oldRoot = fs.realpathSync.native(f.temporary);
  f.config._saveConf({ workDir: oldRoot });
  const scratch = f.config._newSessionCwd(f.app, 'chat-abcdef-1234', {});
  f.row.cwd = scratch;
  fs.writeFileSync(path.join(scratch, 'staged.txt'), 'old chat');
  assert.deepEqual(await f.draft('view'), { ok: true });
  f.handle.snapshot = () => ({ historyRecovery: { reasonCode: 'NATIVE_SEGMENT_UNAVAILABLE' } });
  assert.deepEqual(await f.draft('view'), { ok: true });
  assert.equal((await f.open('view')).ok, true);
  assert.deepEqual(f.opened, [scratch]);

  const currentRoot = path.join(oldRoot, 'new-root');
  f.config._saveConf({ workDir: currentRoot });
  const draft = await f.draft('view');
  assert.deepEqual(draft, { ok: true });
  const next = f.config._newSessionCwd(f.app, 'chat-fedcba-4321', draft);
  assert.equal(next, path.join(currentRoot, 'temp', 'chat-fedcba-4321'));
  assert.deepEqual(fs.readdirSync(next), []);
  assert.equal(fs.readFileSync(path.join(scratch, 'staged.txt'), 'utf8'), 'old chat');

  const uuid = 'chat-' + require('node:crypto').randomUUID();
  const privateSubdir = path.join(oldRoot, 'temp', uuid, 'staged-files');
  fs.mkdirSync(privateSubdir, { recursive: true });
  f.row.cwd = privateSubdir;
  assert.deepEqual(await f.draft('view'), { ok: true });

  const project = path.join(oldRoot, 'projects', uuid);
  fs.mkdirSync(project, { recursive: true });
  f.row.cwd = project;
  assert.deepEqual(await f.draft('view'), { ok: true, cwd: project });
});

test('legacy history resolves native metadata only for the current owner and exact local session', async t => {
  const f = historyFixture(t);
  assert.equal((await f.open('view')).ok, true);
  assert.deepEqual(f.opened, [f.dir]);
  const bindings = require('../main/conversation/workspace-binding.cjs');
  assert.equal(bindings.read(f.app, f.row.id), null, 'Viewing a pre-binding archive must not grant it a directory');
  for (const extra of [{ id: 'another' }, { cwd: f.temporary }, { deviceTransferId: 'other' },
    { creator: { hub: f.row.creator.hub, account: 'two' } }]) {
    f.sessions.archivedConversation = async () => ({ ...f.row, ...extra });
    assert.equal((await f.open('view')).ok, false);
  }
  f.sessions.indexedHistoryRow = async () => ({ ...f.row, cwd: '' });
  f.sessions.archivedConversation = async () => f.row;
  assert.equal((await f.open('view')).ok, false, 'A native path alone cannot establish a legacy workspace');
  for (const marker of [{ cached: true }, { cloud: true }, { deviceTransferId: 'peer' }, { importedHistory: true }]) {
    f.sessions.indexedHistoryRow = async () => ({ ...f.row, ...marker });
    assert.equal((await f.open('view')).ok, false);
  }
  f.sessions.indexedHistoryRow = async () => f.row;
  f.switchUser();
  assert.equal((await f.open('view')).ok, false, 'Access to a device-shared transcript is not access to its source workspace');
  assert.equal(f.opened.length, 1);
});


test('a transferred archive opens only the verified active receiver workspace', async t => {
  const f = historyFixture(t), { randomUUID } = require('node:crypto');
  const ledger = require('../main/conversation/device-transfer-store.cjs').open(f.app);
  const transfer = require('../main/conversation/device-transfer.cjs').create({ app: f.app });
  const bindings = require('../main/conversation/workspace-binding.cjs');
  try {
    f.sessions.deviceTransfer = () => transfer;
    const op = randomUUID(), scope = JSON.stringify([f.row.creator.hub, 'one']);
    const receiver = path.join(ledger.root, 'workspaces', op);
    fs.mkdirSync(receiver, { recursive: true });
    const binding = bindings.capture(receiver);
    bindings.write(f.app, f.row.id, binding, null);
    Object.assign(f.row, { deviceTransferId: op, cwd: receiver,
      workOwner: require('../main/platform-connections/runtime.cjs').scope(require('./helpers/platform-session-fixture.cjs').identity()) });
    assert.equal((await f.open('view')).ok, false, 'The transcript alone cannot establish receipt');
    const record = { op, scope, sid: f.row.id, source: 'peer', target: 'device', gen: 1, direction: 'in', state: 'ready', meta: {} };
    ledger.insert(record);
    assert.equal((await f.open('view')).ok, false, 'Staged files are not an activated receiver workspace');
    ledger.state(op, 'ready', 'active');
    f.row.cwd = f.dir;
    assert.equal((await f.open('view')).ok, false, 'A source path cannot substitute for the received workspace');
    f.row.cwd = receiver;
    const result = await f.open('view');
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(f.opened, [binding.cwd]);
    ledger.insert({ ...record, op: randomUUID(), gen: 2, direction: 'out', source: 'device', target: 'peer', state: 'done' });
    assert.equal((await f.open('view')).ok, false, 'The former receiver has since handed off this session');
    f.handle.localReplica = false;
    f.handle.cwd = receiver;
    assert.equal((await f.open('view')).ok, false, 'A stale live handle cannot bypass the transfer fence');
    assert.equal(f.opened.length, 1);
  } finally {
    transfer.close();
    ledger.close();
  }
});

test('a legacy directory created after both local records is rejected without inferring ownership from timestamps', async t => {
  const f = historyFixture(t);
  const statSync = fs.statSync, birth = Date.now();
  t.mock.method(fs, 'statSync', (file, ...options) => {
    const stat = statSync(file, ...options);
    if (file === f.dir && !options.length) {
      stat.birthtimeMs = birth;
      stat.ctimeMs = birth + 1;
    }
    return stat;
  });
  Object.assign(f.row, { at: birth - 60000, replicaUpdatedAt: birth - 60000 });
  assert.equal((await f.open('view')).reason, '原工作目录已移动、被替换或无法验证，请重新定位工作目录');
  assert.deepEqual(f.opened, []);
  f.row.replicaUpdatedAt = Date.now();
  assert.equal((await f.open('view')).ok, true, 'One stale timestamp cannot reject corroborated local paths');
  f.sessions.archivedConversation = async () => ({ ...f.row, cwd: f.temporary });
  assert.equal((await f.open('view')).ok, false, 'Timestamps cannot replace independent local path evidence');
});

test('a binding created during a legacy lookup requires reopening the location', async t => {
  const f = historyFixture(t), bindings = require('../main/conversation/workspace-binding.cjs');
  f.sessions.archivedConversation = async () => {
    bindings.write(f.app, f.row.id, bindings.capture(f.dir), null);
    return { ...f.row };
  };
  assert.equal((await f.open('view')).reason, '原工作目录已移动、被替换或无法验证，请重新定位工作目录');
  assert.deepEqual(f.opened, []);
});

test('open location checks the owner frame, foreground session and current catalog after an async lookup', async t => {
  const f = historyFixture(t);
  assert.equal((await f.open('view', { sender: f.sender, senderFrame: {} })).ok, false);
  for (const invalidate of [() => { f.handle.detached = true; }, () => { f.row.deleted = true; }, () => f.switchUser()]) {
    f.handle.detached = false; delete f.row.deleted;
    f.sessions.archivedConversation = async () => { const snapshot = { ...f.row }; invalidate(); return snapshot; };
    assert.equal((await f.open('view')).ok, false);
  }
  assert.deepEqual(f.opened, []);
});

test('live chats open their working directory while remote history never materializes a local cache', async t => {
  const f = historyFixture(t);
  const live = { cwd: f.dir, sessionId: 'active', attachedWindow: { webContents: f.sender } };
  f.sessions.set('live', live);
  assert.equal((await f.open('live')).ok, true);
  assert.deepEqual(f.opened, [f.dir]);
  for (const open of [async () => 'Finder unavailable', async () => { throw Error('Finder unavailable'); }]) {
    f.shell.openPath = open;
    assert.equal((await f.open('live')).reason, '系统文件管理器无法打开这个目录');
  }
  let attempts = 0;
  Object.defineProperty(live, 'cwd', { get() { attempts++; return f.dir; } });
  live.passiveCloudView = true;
  assert.equal((await f.open('live')).ok, false);
  delete live.passiveCloudView; f.sessions.remote = live.sessionId;
  assert.equal((await f.open('live')).ok, false);
  assert.equal(attempts, 0);
});

test('a fresh device dialogue carries displayed text only and rechecks local ownership at send time', async t => {
  const f = historyFixture(t);
  const snap = { execution: { canForkOnDevice: true }, messages: [
    { role: 'user', text: 'Original question', attachments: [{ path: 'sensitive-attachment' }] },
    { role: 'assistant', text: 'Progress so far' }, { role: 'system', text: 'hidden instruction' },
  ], tools: [{ name: 'write', state: 'done', result: 'private receipt' }] };
  f.handle.snapshot = () => snap;
  const response = await f.dialogue('view');
  assert.equal(response.ok, true, response.reason);
  assert.match(response.contextPrompt, /Original question/);
  assert.match(response.contextPrompt, /Progress so far/);
  assert.doesNotMatch(response.contextPrompt, /sensitive-attachment|hidden instruction|private receipt/);
  assert.equal(response.cwd, undefined);
  f.sessions.indexedHistoryRow = async () => ({ ...f.row, cloud: true });
  assert.equal((await f.dialogue('view')).ok, false);
  f.sessions.indexedHistoryRow = async () => ({ ...f.row, deleted: true });
  assert.equal((await f.dialogue('view')).ok, false);
  f.sessions.indexedHistoryRow = async () => { f.switchUser(); return f.row; };
  assert.equal((await f.dialogue('view')).ok, false);
});
