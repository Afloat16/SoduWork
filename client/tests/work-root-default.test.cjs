'use strict';

/* Default and native-picker workspace preferences survive renderer reloads. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('main process preserves the public default workspace directory', t => {
  const main = read('main.js');
  const handler = main.match(/^ipcMain\.handle\('work-root-default', \(\) => \{[\s\S]*?^\}\);/m)?.[0];
  assert.ok(handler, '主进程必须注册默认工作目录 IPC');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-default-work-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const id of ['stage', 'internal', 'cn', 'global']) {
    let callback;
    const profile = require('../main/distribution.cjs').current();
    vm.runInNewContext(handler, { _distribution: { current: () => profile },
      ipcMain: { handle: (_, fn) => { callback = fn; } },
      require: name => name === 'os' ? { homedir: () => home } : require(name) });
    const expected = path.join(home, 'SoduWork');
    assert.equal(callback(), expected);
    assert.equal(fs.statSync(expected).isDirectory(), true);
  }
  assert.match(read('preload.js'), /getDefaultWorkRoot:.*work-root-default/);
});

function storage(initial = {}) {
  return Object.assign({
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; },
    setItem(key, value) { this[key] = String(value); },
    removeItem(key) { delete this[key]; },
  }, initial);
}

function settingsFixture(options = {}) {
  const localStorage = options.storage || storage();
  const listeners = {};
  const elements = {
    workRootPath: { value: '', title: '' },
    workRootSave: {
      disabled: false, textContent: '更改目录',
      addEventListener(type, listener) { listeners[type] = listener; },
    },
    workRootNote: { textContent: 'Choose a local workspace' },
  };
  const defaultRoot = 'C:\\Users\\fixture\\SoduWork';
  const calls = [];
  const saves = [];
  const picker = async request => {
    calls.push(request);
    return options.pick ? options.pick(request) : { ok: false, canceled: true };
  };
  const saveWorkdir = async (dir, flags) => {
    saves.push({ dir, storedRoot: localStorage.getItem('soduwork_work_root') });
    return options.save ? options.save(dir, flags) : { ok: true, dir };
  };
  const bridge = {
    getDefaultWorkRoot: async () => defaultRoot,
    [options.legacy ? 'piSession' : 'conversationSession']: { workdir: options.workdir, pickWorkdir: picker, saveWorkdir },
  };
  const sandbox = {
    localStorage, soduWorkAPI: bridge, console,
    document: {
      readyState: 'loading',
      getElementById: id => elements[id] || null,
      addEventListener() {},
    },
    petSay() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('components/settings/settings.js'), sandbox);
  sandbox._bindWorkRoot();
  return {
    ...elements, localStorage, calls, saves, defaultRoot,
    click: () => listeners.click(),
    root: () => sandbox.workRoot(),
    ready: () => new Promise(resolve => setImmediate(resolve)),
  };
}

test('settings provides a read-only path and opens the system folder picker', () => {
  const html = read('desk.html');
  assert.match(html, /<output id="workRootPath" data-user-content>/);
  assert.match(html, /id="workRootOpen"[^>]*aria-label="打开工作目录"/);
  assert.doesNotMatch(html, /workRootHint|新对话默认使用此目录/);
  assert.match(html, /id="workRootNote" role="status"><\/small>/);
  assert.match(html, /id="workRootSave"[^>]*aria-describedby="workRootPath"[^>]*>更改目录<\/button>/);
});

test('an unset workspace gets its default while reopening retains the saved preference', async () => {
  const first = settingsFixture();
  await first.ready();
  assert.equal(first.root(), first.defaultRoot);
  assert.equal(first.workRootPath.value, first.defaultRoot);
  first.localStorage.setItem('soduwork_work_root', 'D:\\My Work\\采购资料');
  const reopened = settingsFixture({ storage: first.localStorage });
  await reopened.ready();
  assert.equal(reopened.root(), 'D:\\My Work\\采购资料');
  assert.equal(reopened.workRootPath.value, 'D:\\My Work\\采购资料');
});

test('selecting a folder saves the native result and survives reopening', async () => {
  for (const legacy of [false, true]) {
    const previous = 'C:\\Users\\fixture\\SoduWork';
    const selected = 'D:\\Team Work\\报价资料';
    const fixture = settingsFixture({
      legacy, storage: storage({ soduwork_work_root: previous }),
      pick: async () => ({ ok: true, dir: selected }),
    });
    await fixture.click();
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.calls[0].defaultPath, previous);
    assert.equal(fixture.calls[0].persist, false);
    assert.deepEqual(fixture.saves, [{ dir: selected, storedRoot: selected }]);
    assert.equal(fixture.root(), selected);
    assert.equal(fixture.workRootPath.value, selected);
    assert.equal(fixture.workRootPath.title, selected);
    assert.equal(fixture.workRootSave.disabled, false);
    const reopened = settingsFixture({ storage: fixture.localStorage });
    await reopened.ready();
    assert.equal(reopened.workRootPath.value, selected);
  }
});

test('canceling the native picker keeps the saved path and visible field', async () => {
  const previous = 'D:\\Existing Work';
  const fixture = settingsFixture({ storage: storage({ soduwork_work_root: previous }) });
  await fixture.click();
  assert.equal(fixture.saves.length, 0);
  assert.equal(fixture.root(), previous);
  assert.equal(fixture.workRootPath.value, previous);
  assert.equal(fixture.workRootSave.disabled, false);
});

test('a pending folder selection accepts one click and re-enables after completion', async () => {
  let resolveSelection;
  const selection = new Promise(resolve => { resolveSelection = resolve; });
  const fixture = settingsFixture({
    storage: storage({ soduwork_work_root: 'D:\\Existing Work' }),
    pick: () => selection,
  });
  const first = fixture.click();
  await fixture.click();
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.workRootSave.disabled, true);
  resolveSelection({ ok: true, dir: 'E:\\New Work' });
  await first;
  assert.equal(fixture.root(), 'E:\\New Work');
  assert.equal(fixture.workRootSave.disabled, false);
});

test('picker rejection, reported failure and empty result keep the saved preference', async () => {
  for (const pick of [
    async () => { throw Error('Directory permission denied'); },
    async () => ({ ok: false, reason: 'Directory permission denied' }),
    async () => ({ ok: true, dir: '' }),
  ]) {
    const fixture = settingsFixture({
      storage: storage({ soduwork_work_root: 'D:\\Existing Work' }), pick,
    });
    const previousNote = fixture.workRootNote.textContent;
    await fixture.click();
    assert.equal(fixture.saves.length, 0);
    assert.equal(fixture.root(), 'D:\\Existing Work');
    assert.equal(fixture.workRootPath.value, 'D:\\Existing Work');
    assert.equal(fixture.workRootSave.disabled, false);
    assert.notEqual(fixture.workRootNote.textContent, previousNote);
    assert.doesNotMatch(fixture.workRootNote.textContent, /工作目录已保存|已设为|记下了/);
  }
});

test('storage failure leaves the old renderer preference visible and permits retry', async () => {
  const localStorage = storage({ soduwork_work_root: 'D:\\Existing Work' });
  const fixture = settingsFixture({
    storage: localStorage, pick: async () => ({ ok: true, dir: 'E:\\New Work' }),
  });
  localStorage.setItem = () => { throw Error('Storage write failed'); };
  const previousNote = fixture.workRootNote.textContent;
  await fixture.click();
  assert.equal(fixture.saves.length, 0);
  assert.equal(fixture.root(), 'D:\\Existing Work');
  assert.equal(fixture.workRootPath.value, 'D:\\Existing Work');
  assert.equal(fixture.workRootSave.disabled, false);
  assert.notEqual(fixture.workRootNote.textContent, previousNote);
  assert.doesNotMatch(fixture.workRootNote.textContent, /工作目录已保存|已设为|记下了/);
});

test('main-process save failure rolls back the renderer preference and visible path', async () => {
  for (const save of [
    async () => ({ ok: false, reason: 'Unable to persist workspace' }),
    async () => { throw Error('Unable to persist workspace'); },
  ]) {
    const fixture = settingsFixture({
      storage: storage({ soduwork_work_root: 'D:\\Existing Work' }),
      pick: async () => ({ ok: true, dir: 'E:\\New Work' }), save,
    });
    const previousNote = fixture.workRootNote.textContent;
    await fixture.click();
    assert.deepEqual(fixture.saves, [{ dir: 'E:\\New Work', storedRoot: 'E:\\New Work' }]);
    assert.equal(fixture.root(), 'D:\\Existing Work');
    assert.equal(fixture.workRootPath.value, 'D:\\Existing Work');
    assert.equal(fixture.workRootSave.disabled, false);
    assert.notEqual(fixture.workRootNote.textContent, previousNote);
    assert.doesNotMatch(fixture.workRootNote.textContent, /工作目录已保存|已设为|记下了/);
    const reopened = settingsFixture({ storage: fixture.localStorage });
    await reopened.ready();
    assert.equal(reopened.root(), 'D:\\Existing Work');
  }
});

test('success is shown only after main-process persistence completes', async () => {
  let finishSave;
  const pendingSave = new Promise(resolve => { finishSave = resolve; });
  const fixture = settingsFixture({
    storage: storage({ soduwork_work_root: 'D:\\Existing Work' }),
    pick: async () => ({ ok: true, dir: 'E:\\New Work' }),
    save: () => pendingSave,
  });
  const first = fixture.click();
  await fixture.ready();
  assert.equal(fixture.saves.length, 1);
  assert.equal(fixture.workRootSave.disabled, true);
  assert.equal(fixture.workRootPath.value, 'D:\\Existing Work');
  assert.doesNotMatch(fixture.workRootNote.textContent, /工作目录已保存/);
  await fixture.click();
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.saves.length, 1);
  finishSave({ ok: true, dir: 'E:\\New Work' });
  await first;
  assert.equal(fixture.workRootPath.value, 'E:\\New Work');
  assert.match(fixture.workRootNote.textContent, /工作目录已保存/);
  assert.equal(fixture.workRootSave.disabled, false);
});

test('drive roots and UNC share roots retain their native trailing separator', async () => {
  for (const selected of ['D:\\', '\\\\server\\share\\']) {
    const fixture = settingsFixture({
      storage: storage({ soduwork_work_root: 'C:\\Users\\fixture\\SoduWork' }),
      pick: async () => ({ ok: true, dir: selected }),
    });
    await fixture.click();
    assert.equal(fixture.root(), selected);
    assert.equal(fixture.workRootPath.value, selected);
    assert.equal(fixture.workRootPath.title, selected);
    const reopened = settingsFixture({ storage: fixture.localStorage });
    await reopened.ready();
    assert.equal(reopened.root(), selected);
  }
});

test('the native session directory wins over a stale renderer path without a write', async () => {
  const fixture = settingsFixture({
    storage: storage({ soduwork_work_root: '/old' }),
    workdir: async () => ({ ok: true, configured: true, dir: '/active' }),
  });
  await fixture.ready();
  assert.equal(fixture.workRootPath.value, '/active');
  assert.equal(fixture.root(), '/active');
  assert.deepEqual(fixture.saves, []);
});

test('an upgrade carries forward only an explicit legacy choice when the native setting is empty', async () => {
  const workdir = async () => ({ ok: true, configured: false, dir: '/native-default' });
  const generated = settingsFixture({
    workdir, storage: storage({ soduwork_work_root: 'C:\\Users\\fixture\\SoduWork' }),
  });
  await generated.ready();
  assert.deepEqual(generated.saves, []);
  assert.equal(generated.workRootPath.value, '/native-default');

  let flags;
  const selected = settingsFixture({
    workdir, storage: storage({ soduwork_work_root: '/my-project' }),
    save: async (dir, options) => { flags = options; return { ok: true, dir }; },
  });
  await selected.ready();
  assert.equal(flags?.onlyIfUnset, true);
  assert.deepEqual(selected.saves, [{ dir: '/my-project', storedRoot: '/my-project' }]);
  assert.equal(selected.workRootPath.value, '/my-project');
});

test('upgrading preserves saved chat folders when the default changes, including archive-only sessions', async t => {
  // Match workspace-binding's native path when Windows TEMP contains an 8.3 alias.
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-work-root-upgrade-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = { getPath: () => home };
  const { createConfiguration } = require('../main/pi-session/environment-ipc');
  const bindings = require('../main/pi-session/resume-cwd');
  const original = createConfiguration(() => app);
  const cwd = original._newSessionCwd(app, 'chat-original');
  fs.writeFileSync(path.join(cwd, 'draft.txt'), 'original');
  const record = bindings.write(app, 'chat-original', bindings.capture(cwd), null);
  const archive = original._newSessionCwd(app, 'chat-legacy');
  const next = path.join(home, 'new-default');
  original._saveConf({ workDir: next });
  const restarted = createConfiguration(() => app);
  const options = { workRoot: restarted.workDir(app), fallback: assert.fail, choose: assert.fail };
  const resumed = await bindings.resolve(app, 'chat-original', cwd, options);
  assert.deepEqual(resumed, record);
  assert.equal(fs.readFileSync(path.join(resumed.cwd, 'draft.txt'), 'utf8'), 'original');
  assert.equal((await bindings.resolve(app, 'chat-legacy', archive, options)).cwd, archive);
  assert.equal(restarted._newSessionCwd(app, 'chat-new'), path.join(next, 'temp', 'chat-new'));
});
