'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const path = require('node:path');
const { File } = require('node:buffer');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/package-chat-guide.js'), 'utf8');

function fixture(skill = false) {
  const input = { ref: 'thread', target: 'artifact', revision: 'a'.repeat(64), skill };
  const plugin = { name: 'Purchase check', key: 'purchase-check', version: '1.2.0' };
  const candidate = skill ? { ok: true, kind: 'skill', skillPackage: { name: 'purchase-check.skill',
    base64: Buffer.from('fixture').toString('base64') } } : { ok: true, body: plugin };
  const checks = [], writes = [], reads = [], closes = [], hooks = [];
  const state = { owner: 'owner', active: true, installed: [], checks: [], preview: true, candidate };
  const api = {
    taskStorageKey: () => state.owner,
    async preflightMySkill(file) {
      checks.push(file);
      return { ok: state.preview, checks: state.checks, files: [{ path: 'SKILL.md' }], skill: {
        name: 'purchase-check', checksum: 'new-digest', fileCount: 1, hasScripts: false,
      } };
    },
    async importMySkill(file) {
      writes.push(file);
      return state.result || { ok: true, enabled: true, skill: { name: 'purchase-check', checksum: 'new-digest' } };
    },
    async mySkills(options) {
      assert.equal(options.strict, true);
      return { skills: state.installed };
    },
    async preflightPluginDraft(body) {
      checks.push(body);
      return { ok: state.preview, manifest: body, checks: state.checks, capabilities: {
        network: true, runtime: ['files', 'terminal'], mcpServers: ['orders'], resources: [{ kind: 'script' }],
      } };
    },
    async createPluginDraft(body) { writes.push(body); return state.result || { ok: true, plugin: body }; },
  };
  const flow = {
    current: () => state.active,
    installed: plugin => (state.receipts ||= []).push(plugin),
    onDispose: callback => hooks.push(callback),
    busy: () => { state.prompt = null; },
    ask(title, detail, choices, onText) { state.prompt = { title, detail, choices, onText }; },
    finish(title, detail, done = true) {
      state.prompt = null;
      closes.push({ title, detail, done });
      hooks.forEach(callback => callback());
    },
  };
  const window = { CreationCredentials: require('../core/creation-credentials'), SoduWorkAPI: api,
    SoduWorkCapabilities: { tryPlugin(item) {
      (state.launched ||= []).push(item);
      if (state.launchError) throw Error('private diagnostics');
    } },
    petSay: message => { state.notice = message; },
    soduWorkAPI: {
      conversationSession: { async pluginDraft(...args) {
        reads.push(args);
        return structuredClone(state.candidate);
      } },
      personalPlugins: { async list(options) {
        assert.equal(options.includeDisabled, true);
        return { ok: true, items: state.installed };
      } },
    },
  };
  vm.runInNewContext(source, { window, File, atob, URL, TextEncoder });
  function choice(id) {
    const action = state.prompt?.choices.find(row => row.id === id);
    assert.ok(action, 'Missing choice ' + id);
    return action.run;
  }
  return { state, input, api, bridge: window.soduWorkAPI, checks, writes, reads, closes, choice,
    start: () => window.SoduWorkPackageChat.start(flow, input),
    cancel: () => hooks.forEach(callback => callback()) };
}

test('local plugin permissions and scripts are shown before a single, version-bound installation', async () => {
  const f = fixture();
  await f.start();
  assert.match(f.state.prompt.detail, /网络访问.*运行命令.*orders.*脚本/);
  assert.equal(f.writes.length, 0);
  const install = f.choice('install');
  await Promise.all([install(), install()]);
  assert.deepEqual(f.reads, Array(2).fill(['thread', 'artifact', f.input.revision]));
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0], f.checks[0]);
  assert.equal(f.closes[0].done, true);
});

test('install only, open app and try plugin share one verified install and leave no success transcript', async () => {
  for (const template of ['app', 'workflow']) for (const useNow of [false, true]) {
    const f = fixture();
    f.state.candidate.body.template = template;
    const plugin = { ...f.state.candidate.body, pluginId: 'local:purchase', enabled: true };
    f.state.result = { ok: true, plugin };
    await f.start();
    assert.deepEqual(Array.from(f.state.prompt.choices, row => row.label),
      ['仅安装', template === 'app' ? '安装并打开' : '安装并试用']);
    const only = f.choice('install'), use = f.choice('use');
    await Promise.all(useNow ? [use(), only(), use()] : [only(), use(), only()]);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.reads, Array(2).fill(['thread', 'artifact', f.input.revision]));
    assert.deepEqual(f.state.launched || [], useNow ? [plugin] : []);
    assert.deepEqual(f.closes, [{ title: '', detail: '', done: true }]);
  }
});

test('a stale review or lost session cannot start a trial and a launch failure never retries installation', async () => {
  for (const mode of ['changed', 'scope', 'init', 'wrong-app', 'launch']) {
    const f = fixture();
    const plugin = { ...f.state.candidate.body, pluginId: 'local:purchase', enabled: true };
    f.api.createPluginDraft = async body => {
      f.writes.push(body);
      if (mode === 'scope') f.state.owner = 'other account';
      if (mode === 'init') return { ok: false, installed: true };
      if (mode === 'wrong-app') plugin.template = 'app';
      return { ok: true, plugin };
    };
    f.state.launchError = true;
    await f.start();
    const use = f.choice('use');
    if (mode === 'changed') f.state.candidate.body.version = '2.0.0';
    await use();
    await use();
    assert.equal(f.writes.length, mode === 'changed' ? 0 : 1);
    assert.deepEqual(f.state.launched || [], mode === 'launch' ? [plugin] : []);
    if (mode === 'init') assert.match(f.closes[0].title, /初始化未完成/);
    if (mode === 'launch' || mode === 'wrong-app') {
      assert.match(f.state.notice, /已安装/);
      assert.doesNotMatch(f.state.notice, /private diagnostics/);
      assert.equal(f.state.prompt, null);
      assert.equal(f.closes[0].done, true);
    }
  }
});

test('local review shows script warnings before a single installation confirmation', async () => {
  const f = fixture(true);
  f.state.checks = [{ key: 'scripts', ok: false }];
  await f.start();
  assert.doesNotMatch(f.state.prompt.title, /Hub/);
  assert.equal(await f.checks[0].text(), 'fixture');
  assert.match(f.state.prompt.detail, /脚本.*不会运行/);
  assert.equal(f.writes.length, 0);
  await f.choice('install')();
  assert.equal(f.writes[0], f.checks[0]);
  assert.equal(f.reads.length, 2);
  assert.equal(f.closes[0].done, true);
});

test('a changed revision, wrong kind or disposed flow cannot install a skill', async () => {
  for (const change of ['revision', 'kind', 'scope', 'dispose']) {
    const f = fixture(true);
    await f.start();
    const install = f.choice('install');
    if (change === 'revision') f.state.candidate.skillPackage.base64 = 'bmV3';
    if (change === 'kind') f.state.candidate.kind = 'plugin';
    if (change === 'scope') f.state.owner = 'other';
    if (change === 'dispose') f.cancel();
    await install();
    assert.equal(f.checks.length, 1);
    assert.equal(f.writes.length, 0);
    assert.ok(!f.closes[0]?.done);
  }
});

test('a changed or disabled replacement needs fresh consent and cannot use a previous action', async () => {
  for (const skill of [false, true]) {
    const f = fixture(skill);
    await f.start();
    f.state.installed = [{ scope: 'personal', name: 'purchase-check', key: 'purchase-check',
      version: '1.0.0', checksum: 'first', enabled: false }];
    await f.choice('install')();
    assert.match(f.state.prompt.detail, /状态已变化.*已停用/);
    assert.equal(f.state.prompt.choices[0].label, '替换并启用');
    assert.equal(f.state.prompt.choices[0].aliases.includes('确认替换'), false);
    const replace = f.choice('replace');
    f.state.installed[0].checksum = 'second';
    await replace();
    await replace();
    assert.equal(f.writes.length, 0);
    await f.choice('replace')();
    assert.equal(f.writes.length, 1);
  }
});

test('built-ins, unchanged disabled skills and duplicate plugin versions remain untouched', async () => {
  for (const skill of [false, true]) for (const builtIn of [false, true]) {
    const f = fixture(skill);
    f.state.installed = [{ scope: 'personal', name: 'purchase-check', key: 'purchase-check',
      version: '1.2.0', checksum: 'new-digest', enabled: false, builtIn }];
    await f.start();
    assert.equal(f.closes[0].done, false);
    assert.equal(f.writes.length, 0);
  }
});

test('failed checks and stale bytes cannot be installed or expose a raw error in chat', async () => {
  for (const skill of [false, true]) {
    const f = fixture(skill);
    f.state.checks = [{ key: 'schema', ok: false, label: 'private diagnostics' }];
    await f.start();
    assert.equal(f.closes[0].done, false);
    assert.doesNotMatch(JSON.stringify(f.closes), /private diagnostics/);
    assert.equal(f.writes.length, 0);
    const stale = fixture(skill);
    await stale.start();
    stale.state.candidate = { ok: false, reason: 'private diagnostics' };
    await stale.choice('install')();
    assert.equal(stale.closes[0].done, false);
    assert.doesNotMatch(JSON.stringify(stale.closes), /private diagnostics/);
    assert.equal(stale.writes.length, 0);
  }
});

test('a strict local status failure requires a new review before installation', async () => {
  const f = fixture(true);
  const read = f.api.mySkills;
  f.api.mySkills = async () => { throw Error('private diagnostics'); };
  await f.start();
  assert.doesNotMatch(JSON.stringify(f.state.prompt), /private diagnostics/);
  f.api.mySkills = read;
  assert.equal(f.checks.length, 1);
  await f.choice('retry')();
  assert.equal(f.checks.length, 2);
  assert.equal(f.writes.length, 0);
});

test('a committed package with failed app initialization is not installed again', async () => {
  const f = fixture();
  f.state.result = { ok: false, installed: true };
  await f.start();
  await f.choice('install')();
  assert.match(f.closes[0].title, /初始化未完成/);
  assert.equal(f.closes[0].done, true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.state.receipts, undefined);
});

test('personal settings use host validation, retain defaults and save to this version only after confirmation', async t => {
  const personal = require('../main/personal-plugins');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-chat-setup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, handlers = new Map();
  personal.install({ app, ipcMain: { handle: (name, fn) => handlers.set(name, fn) } });
  const ipc = name => (...args) => handlers.get('personal-plugin-' + name)(null, ...args);
  const f = fixture();
  Object.assign(f.state.candidate.body, { template: 'workflow', description: 'Summarize user purchases',
    instructions: 'Summarize the provided purchase records.', setup: { preferences: [
      { key: 'copies', type: 'number', default: 0 }, { key: 'archived', type: 'boolean', default: false },
      { key: 'title', type: 'text', required: true, minLength: 2, maxLength: 8 },
      { key: 'url', type: 'url', required: true }, { key: 'amount', type: 'number', minimum: 1, maximum: 10 },
      { key: 'language', type: 'select', options: ['English', '中文'] },
      { key: 'teams', type: 'multiselect', required: true, options: ['sales', 'support', 'delivery'] },
      { key: 'includeCharts', type: 'boolean' }, { key: 'notes', type: 'textarea' },
    ] } });
  Object.assign(f.api, { preflightPluginDraft: ipc('preflight'), createPluginDraft: ipc('create'),
    personalPlugin: ipc('get'), configurePersonalPlugin: ipc('configure') });
  await f.start();
  await f.choice('install')();
  assert.equal(f.state.receipts.length, 1);
  const id = f.state.receipts[0].pluginId;
  await f.choice('setup')();
  const answer = async (key, value) => {
    assert.ok(f.state.prompt.title.endsWith(key), 'Expected field ' + key);
    await f.state.prompt.onText(value);
    assert.ok(!JSON.stringify(f.state.prompt).includes('private-marker'));
  };
  await answer('title', 'x');
  await answer('title', 'password=private-marker');
  await answer('title', 'Quarter');
  await answer('url', 'https://private-marker@example.org');
  await answer('url', 'https://example.org');
  await answer('amount', '20');
  await answer('amount', '3');
  await answer('language', '2');
  await answer('teams', '2,4');
  await answer('teams', '1，3');
  await f.choice('no')();
  await f.choice('skip')();
  assert.ok(!JSON.stringify(f.state.prompt).includes('example.org'));
  assert.equal(personal.get(app, id).setupConfigured, false);
  const save = f.choice('save');
  await Promise.all([save(), save()]);
  assert.equal(f.closes.length, 1);
  assert.match(f.closes[0].detail, /偏好已保存/);
  assert.deepEqual(personal.get(app, id).setupConfig, { copies: 0, archived: false, title: 'Quarter',
    url: 'https://example.org', amount: 3, language: '中文', teams: ['sales', 'delivery'], includeCharts: false });
});

test('deferral, stale preferences, unsafe fields and cancellation keep the installation without changing settings', async () => {
  for (const mode of ['later', 'changed', 'unsafe', 'cancel', 'configured', 'disabled', 'scope', 'oversize']) {
    const f = fixture();
    const plugin = { ...f.state.candidate.body, personal: true, enabled: true, pluginId: 'local:purchase',
      checksum: 'v1', setupConfigured: mode === 'configured', setupConfig: { title: 'retained' },
      setup: { preferences: [{ key: 'title', label: mode === 'unsafe' ? '账号密码' : 'Title', type: 'text' },
        { key: 'notes', label: 'Notes', type: 'textarea', required: true }] } };
    f.state.result = { ok: true, plugin };
    f.api.personalPlugin = async () => {
      if (mode === 'scope') f.state.owner = 'new owner';
      return { ok: true, plugin: { ...plugin, enabled: mode !== 'disabled', checksum: mode === 'changed' ? 'v2' : 'v1' } };
    };
    let saves = 0;
    f.api.configurePersonalPlugin = async () => { saves++; };
    await f.start();
    await f.choice('install')();
    assert.equal(f.state.receipts.length, 1);
    if (mode === 'later') await f.choice('later')();
    else if (!['unsafe', 'configured'].includes(mode)) {
      await f.choice('setup')();
      assert.match(f.state.prompt.title, /Notes/);
      await f.state.prompt.onText(mode === 'oversize' ? '文'.repeat(6000) : 'notes');
      if (mode === 'oversize') {
        assert.match(f.state.prompt.title, /过长/);
        await f.choice('later')();
      } else {
        const save = f.choice('save');
        if (mode === 'cancel') f.cancel();
        await save();
      }
    }
    assert.equal(saves, 0);
    assert.equal(f.writes.length, 1);
    if (!['scope', 'cancel'].includes(mode)) assert.equal(f.closes[0].done, true);
  }
});

test('skill scopes, checksums and commit receipts cannot be mistaken for a personal replacement', async () => {
  for (const scope of ['local', 'company', 'personal']) {
    const f = fixture(true);
    f.state.installed = [{ scope, name: 'purchase-check', enabled: false }];
    await f.start();
    if (scope === 'personal') {
      assert.equal(f.state.prompt.choices[0].id, 'retry');
      assert.equal(f.writes.length, 0);
      continue;
    }
    assert.match(f.state.prompt.detail, /仅安装个人版本/);
    f.state.result = { ok: true, enabled: true, skill: { name: 'purchase-check', checksum: 'different' } };
    await f.choice('install')();
    assert.equal(f.closes[0].done, false);
    assert.equal(f.writes.length, 1);
  }
});

test('main-process plugin updates require consent to re-enable and reject previously used versions', async t => {
  const personal = require('../main/personal-plugins');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-chat-install-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, handlers = new Map();
  personal.install({ app, ipcMain: { handle: (name, fn) => handlers.set(name, fn) } });
  const ipc = name => (...args) => handlers.get('personal-plugin-' + name)(null, ...args);
  const draft = { key: 'purchase-check', template: 'workflow', name: 'Purchase check', version: '1.0.0',
    description: 'Summarize purchase records', instructions: 'Summarize the purchases from the current request.' };
  const id = personal.create(app, draft).plugin.pluginId;
  const open = async version => {
    const f = fixture();
    f.state.candidate.body = { ...draft, version };
    f.bridge.personalPlugins = { list: ipc('list'), get: ipc('get') };
    f.api.preflightPluginDraft = ipc('preflight');
    f.api.createPluginDraft = ipc('create');
    await f.start();
    return f;
  };
  const update = await open('1.0.1');
  assert.match(update.state.prompt.detail, /将替换当前版本 1\.0\.0/);
  await ipc('enable')(id, false);
  await update.choice('replace')();
  assert.match(update.state.prompt.detail, /已停用/);
  assert.equal(personal.get(app, id).enabled, false);
  await update.choice('replace')();
  assert.equal(update.closes[0].done, true);
  const detail = personal.get(app, id);
  assert.equal(detail.enabled, true);
  assert.equal(detail.version, '1.0.1');
  assert.equal(detail.localVersions.length, 2);
  await ipc('enable')(id, false);
  for (const version of ['1.0.0', '1.0.1']) {
    const duplicate = await open(version);
    assert.match(duplicate.closes[0].title, /此插件版本已存在/);
    assert.match(duplicate.closes[0].detail, /未启用/);
    assert.equal(duplicate.closes[0].done, false);
    assert.equal(personal.get(app, id).enabled, false);
  }
});
