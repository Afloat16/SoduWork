'use strict';
const { test } = require('node:test');
const { File } = require('node:buffer');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function fixture() {
  const requests = [], notices = [], listeners = new Map(), callbacks = new Set();
  let root, timer, flow, scope = 'a', receipts = 0, disposed = 0;
  const el = () => ({
    dataset: {}, children: [], isConnected: true, style: {}, setAttribute() {}, scrollIntoView() {},
    remove() { this.isConnected = false; }, closest() { return null; },
    value: '', focus() { this.focused = true; }, dispatchEvent() {},
    append(...children) { this.children.push(...children); }, insertBefore(child) { this.children.push(child); },
    addEventListener(event, handle) { this[event] = handle; },
  });
  const user = { role: 'user', text: '连接「Gmail」', submissionId: 'first', plugins: [{ pluginId: 'local:mcp-studio' }] };
  const ctx = { _ref: 'local', _viewEpoch: 1, _draftScopeEpoch: 1,
    _snap: { messages: [user, { role: 'assistant', text: '连接「Notion」' }] } };
  const list = { after(item) { root = item; }, querySelectorAll() { return []; } };
  const window = {
    addEventListener: (key, fn) => listeners.set(key, fn),
    document: { createElement: el }, petSay: text => notices.push(text),
    CreationCredentials: require('../core/creation-credentials'), ConnectorSecretFile: require('../core/connector-secret-file'),
    SoduWorkAPI: { taskStorageKey: () => scope },
    NativeChat: { creationReceipt: () => () => { receipts++; } },
    SoduWorkCreation: { current: () => ({ kind: 'connector' }), enabled: () => true,
      restricted: () => !!ctx.locked, pluginId: () => 'local:mcp-studio' },
  };
  const sandbox = { window, Event, URLSearchParams, File, atob,
    setTimeout(fn) { callbacks.add(fn); return timer = fn; }, clearTimeout: fn => callbacks.delete(fn) };
  for (const file of ['../../core/creator-registry', '../../core/connector-setup', 'connector-config', '../../core/connector-database-input',
    'connector-chat-guide', 'package-chat-guide', 'package-creators', 'mcp-studio-creator', 'creation-dialogue'])
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../components/panels/' + file + '.js'), 'utf8'), sandbox);
  window.SoduWorkConnectorChat = { ...window.SoduWorkConnectorChat, start(local, data) {
    requests.push(data);
    flow = local;
    flow.onDispose(() => { disposed++; });
    flow.ask('Permissions', 'details', [{ id: 'read', label: '只读', run() {
      flow.ask('Name', '', [], value => {
        flow.ask('Approve', '', [{ id: 'save', label: '确认启用', run: () => flow.finish('Saved') }]);
      });
    } }]);
  } };
  const dialogue = window.SoduWorkCreationDialogue;
  return {
    window, ctx, list, user, requests, notices, dialogue, callbacks,
    get flow() { return flow; }, get disposed() { return disposed; }, get receipts() { return receipts; },
    get root() { return root; }, get timeout() { return timer; },
    sync: (settled = true) => dialogue.sync(ctx, list, settled),
    changeOwner() { scope = 'b'; listeners.get('soduwork-data-scope-changed')(); },
    send(value) {
      const input = { value, dispatchEvent() {} };
      const accepted = dialogue.reply(ctx, input);
      if (accepted) assert.equal(input.value, '');
      return accepted;
    },
  };
}

test('only a settled, bound user turn can trigger a local service, including localized requests', () => {
  const f = fixture();
  f.sync(false);
  f.ctx.locked = true; f.sync();
  f.ctx.locked = false; f.ctx._pending = 'pending'; f.sync();
  f.ctx._pending = ''; f.ctx._snap.pendingUi = {}; f.sync();
  delete f.ctx._snap.pendingUi;
  f.user.plugins = [{ pluginId: 'remote:mcp-studio' }]; f.sync();
  assert.equal(f.requests.length, 0);
  f.user.plugins = ['local:mcp-studio'];
  for (const text of ['连接「Gmail」', '我想连接我的 Gmail 邮箱', 'Connect to “Gmail”', '「Gmail」に接続', '‘Gmail’에 연결']) {
    f.user.text = f.user.submissionId = text;
    f.sync(); f.sync();
    assert.equal(f.requests.at(-1).name, 'Gmail');
  }
  assert.equal(f.requests.length, 5);
  f.user.text = f.user.submissionId = '连接钉钉';
  f.sync();
  assert.equal(f.requests.at(-1).platform, 'dingtalk');
  f.user.text = f.user.submissionId = '连接企业微信';
  f.sync();
  assert.equal(f.requests.at(-1).platform, 'wecom');
});

test('local fields retain invalid answers, reject conflicting inputs and submit once', () => {
  const f = fixture(), answers = [];
  const composer = { value: '', dispatchEvent() {} };
  f.ctx._mount = () => ({ querySelector: () => composer });
  f.sync();
  const ask = () => f.flow.ask('Host', '', [{ id: 'skip', label: 'Skip', run: () => answers.push('skip') }],
    value => { answers.push(value); ask(); },
    { key: 'MONGO_HOST', placeholder: 'db.example.invalid', validate: value => value === 'broken' ? 'Invalid host' : '' });
  ask();
  const group = () => f.root.children.at(-1).children.at(-1).children;
  const [field, next, skip] = group();
  assert.equal(field.dataset.creationField, 'MONGO_HOST');
  next.click();
  assert.equal(field.focused, true);
  field.value = 'ya29.' + 'a'.repeat(22);
  next.click();
  field.value = 'broken';
  next.click();
  assert.equal(field.value, 'broken');
  assert.equal(f.root.children.at(-1).children.at(-1).textContent, 'Invalid host');
  field.value = 'cancel';
  composer.value = 'localhost';
  next.click();
  skip.click();
  assert.equal(f.dialogue.reply(f.ctx, composer), false);
  assert.deepEqual(answers, []);
  composer.value = '';
  next.click();
  assert.equal(field.value, '');
  next.click();
  assert.deepEqual(answers, ['cancel']);
  const [other, submit] = group();
  assert.equal(other.focused, true);
  composer.value = 'localhost';
  submit.click();
  assert.deepEqual(answers, ['cancel', 'localhost']);
  assert.equal(composer.value, '');
});

test('pasting a multiline address into a host card preserves the username boundary', () => {
  const f = fixture();
  f.sync();
  let answer;
  f.flow.ask('Address', '', [], value => { answer = value; }, {key:'PG_HOST',joinLines:true});
  const [field, next] = f.root.children.at(-1).children.at(-1).children;
  field.setRangeText = text => { field.value = text; };
  let prevented = false;
  field.paste({preventDefault() { prevented = true; },
    clipboardData: {getData: () => 'jdbc:postgresql://db.invalid/orders\r\n用户名 reader'}});
  next.click();
  assert.equal(prevented, true);
  assert.equal(answer, 'jdbc:postgresql://db.invalid/orders 用户名 reader');
});

test('local answers never echo free text, and stale clicks cannot approve another step', () => {
  const f = fixture();
  f.sync();
  const first = f.root.children.at(-1).children.at(-1).children[0];
  assert.equal(f.send('确认启用'), false);
  assert.match(f.root.children.at(-1).children.at(-1).textContent, /回复上方选项/);
  first.click();
  const privateText = 'ya29.' + 'a'.repeat(22);
  assert.equal(f.send(privateText), false);
  assert.equal(f.send('# SODUWORK_CONNECTOR_SECRET_V1'), false);
  f.ctx._messageAttachments = { has: () => true };
  assert.equal(f.send('test'), false);
  delete f.ctx._messageAttachments;
  assert.equal(f.send('private-value'), true);
  first.click();
  assert.equal(f.receipts, 0);
  assert.equal(f.send('确认启用'), true);
  assert.equal(f.send('确认启用'), false);
  f.sync();
  assert.equal(f.receipts, 1);
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.disposed, 1);
  assert.doesNotMatch(JSON.stringify([f.root, f.notices]), /ya29|private-value|SECRET_V1/);
});

test('cancellation, expiry, account switch and navigation invalidate every continuation', () => {
  for (const change of [f => f.send('取消'), f => f.timeout(), f => f.changeOwner(), f => {
    f.ctx._viewEpoch++; f.sync(false);
  }]) {
    const f = fixture();
    f.sync();
    const prior = f.flow;
    change(f);
    prior.finish('late response');
    assert.equal(prior.current(), false);
    assert.equal(f.receipts, 0);
    assert.equal(f.disposed, 1);
    assert.equal(f.callbacks.size, 0);
    assert.equal(f.dialogue.active(f.ctx), false);
  }
});

test('package deliveries wait for a click even after the current turn settles and repaints', async () => {
  for (const template of ['method', 'app', 'skill']) {
    const f = fixture(), calls = [];
    const skill = template === 'skill', kind = skill ? 'skill' : 'plugin';
    const entry = f.window.SoduWorkCreatorRegistry.get(kind);
    f.window.SoduWorkCreation.current = () => ({ kind });
    f.user.plugins = [entry.pluginId];
    f.window.soduWorkAPI = {
      conversationSession: { async pluginDraft(ref, target, revision) {
        calls.push([ref, target, revision]);
        return skill ? { ok: true, kind, skillPackage: { name: 'test.skill', base64: 'YQ==' } } :
          { ok: true, body: { key: 'sample', name: 'Sample', version: '1.0.0', template } };
      } },
      personalPlugins: { list: async () => ({ items: [] }) },
    };
    f.window.SoduWorkAPI.preflightPluginDraft = async manifest => {
      calls.push(manifest.template);
      return { ok: true, manifest };
    };
    f.window.SoduWorkAPI.preflightMySkill = async () => {
      calls.push('check');
      return { ok: true, skill: { name: 'test', checksum: 'a'.repeat(64) } };
    };
    f.window.SoduWorkAPI.mySkills = async () => ({ skills: [] });
    const card = { dataset: { pluginDraftRevision: 'v1', skillPackage: String(skill) }, style: {} };
    const button = { dataset: { installPluginDraft: 'version:package', pluginDraftRef: 'local' },
      closest: selector => selector === '#nchatList' ? f.list : selector === entry.artifact.selector ? button :
        selector === '.nplugin-draft' ? card : null };
    f.list.querySelectorAll = selector => selector.endsWith(entry.artifact.selector) ? [button] : [];
    f.sync(false); f.sync(); f.sync();
    assert.deepEqual(calls, [], template);
    assert.equal(f.root, undefined);
    assert.notEqual(card.style.display, 'none');
    assert.equal(f.dialogue.openTarget(f.ctx, button), true);
    f.dialogue.openTarget(f.ctx, button);
    f.sync();
    await new Promise(resolve => setImmediate(resolve));
    const expected = [['local', 'version:package', 'v1']];
    expected.push(skill ? 'check' : template);
    assert.deepEqual(calls, expected);
    const choice = f.root.children.at(-1).children.at(-1).children[0];
    assert.equal(choice.dataset.creationChoice, 'install');
    assert.equal(card.style.display, 'none');
    f.send('取消');
    f.sync();
    assert.equal(card.style.display, '');
    assert.deepEqual(calls, expected);
  }
});

test('plugin review closes with its owner and cannot replay a stale click or typed confirmation', async () => {
  for (const mode of ['scope', 'session', 'timeout', 'cancel', 'typed', 'click']) {
    const f = fixture(), draft = { key: 'orders', name: 'Orders', version: '1.0.0', template: 'app' };
    const calls = [];
    let choose, dismiss;
    f.window.soduWorkAPI = {
      conversationSession: { pluginDraft: async () => ({ ok: true, body: draft }) },
      personalPlugins: { list: async () => ({ items: [] }) },
    };
    f.window.SoduWorkAPI.preflightPluginDraft = async manifest => ({ ok: true, manifest, capabilities: { network: true } });
    f.window.SoduWorkAPI.createPluginDraft = async body => {
      calls.push('install');
      return { ok: true, plugin: { ...body, pluginId: 'local:orders' } };
    };
    f.window.SoduWorkCapabilities = {
      reviewPluginDraft(review, accept, cancel) {
        assert.equal(review.preview.manifest, draft);
        assert.match(review.access, /网络访问/);
        choose = accept;
        dismiss = cancel;
        return () => calls.push('close');
      },
      tryPlugin(item) { calls.push(item.pluginId); },
    };
    const card = { dataset: { pluginDraftRevision: 'revision', skillPackage: 'false' }, style: {} };
    const button = { dataset: { installPluginDraft: 'artifact', pluginDraftRef: 'local' },
      closest: selector => selector === '#nchatList' ? f.list : card };
    f.list.querySelectorAll = () => [button];
    f.dialogue.open(f.ctx, button);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(card.style.display, 'none');
    if (mode === 'scope') f.changeOwner();
    if (mode === 'session') { f.ctx._ref = 'different'; f.sync(); }
    if (mode === 'timeout') f.timeout();
    if (mode === 'cancel') dismiss();
    if (mode === 'typed') assert.ok(f.send('仅安装'));
    if (mode === 'click') choose(true);
    choose(true);
    assert.equal(f.send('安装并打开'), false);
    await new Promise(resolve => setImmediate(resolve));
    const done = mode === 'typed' || mode === 'click';
    const expected = mode === 'click' ? ['close', 'install', 'local:orders'] : done ? ['close', 'install'] : ['close'];
    assert.deepEqual(calls, expected, mode);
    assert.equal(f.receipts, Number(done));
    assert.equal(card.style.display, '');
    assert.equal(f.dialogue.active(f.ctx), false);
    if (done) assert.equal(f.root.isConnected, false);
  }
});

const flushReview = () => new Promise(resolve => setImmediate(resolve));
async function skillReview(existing) {
  const f = fixture(), dialogs = [], checks = [], installs = [];
  const skill = { name: 'orders', checksum: 'a'.repeat(64) };
  const preview = { ok: true, skill, files: [{ path: 'SKILL.md' }] };
  const skillPackage = { name: 'orders.skill', base64: Buffer.from([0, 128, 255]).toString('base64') };
  f.window.soduWorkAPI = { conversationSession: { pluginDraft: async () => ({ ok: true, kind: 'skill', skillPackage }) } };
  Object.assign(f.window.SoduWorkAPI, {
    async preflightMySkill(file) { checks.push(file); return preview; },
    async mySkills() { return { skills: existing ? [{ ...skill, scope: 'personal', ...existing }] : [] }; },
    async importMySkill(file) { installs.push(file); return { ok: true, enabled: true, skill }; },
  });
  f.window.SoduWorkCapabilities = {
    reviewSkillDraft(review, choose, cancel) {
      const dialog = { review, choose, cancel, closed: 0 };
      dialogs.push(dialog);
      return () => { dialog.closed++; };
    },
  };
  const card = { dataset: { pluginDraftRevision: 'revision', skillPackage: 'true' }, style: {} };
  const { artifact, pluginId } = f.window.SoduWorkCreatorRegistry.get('skill');
  f.window.SoduWorkCreation.current = () => ({ kind: 'skill' });
  f.user.plugins = [pluginId];
  const button = { dataset: { installPluginDraft: 'artifact', pluginDraftRef: 'local' },
    closest(selector) {
      if (selector === '#nchatList') return f.list;
      if (selector === artifact.selector) return this;
      return selector === '.nplugin-draft' ? card : null;
    } };
  f.list.querySelectorAll = selector => selector === artifact.selector ? [button] : [];
  assert.ok(f.dialogue.openTarget(f.ctx, button));
  await flushReview();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].review.preview, preview);
  assert.equal(dialogs[0].review.file, checks[0]);
  assert.equal(checks.length, 1);
  return { f, dialogs, checks, installs, preview, card };
}

test('the direct skill review rejects late callbacks after cancellation, expiry or navigation', async () => {
  for (const mode of ['cancel', 'timeout', 'scope', 'session']) {
    const { f, dialogs, checks, installs, card } = await skillReview();
    const dialog = dialogs[0];
    if (mode === 'cancel') dialog.cancel();
    if (mode === 'timeout') f.timeout();
    if (mode === 'scope') f.changeOwner();
    if (mode === 'session') { f.ctx._ref = 'different'; f.sync(); }
    dialog.choose();
    assert.equal(f.send('安装并启用'), false);
    await flushReview();
    assert.equal(dialog.closed, 1, mode);
    assert.equal(checks.length, 1, mode);
    assert.equal(installs.length, 0);
    assert.equal(f.receipts, 0);
    assert.equal(card.style.display, '');
    assert.equal(f.callbacks.size, 0);
  }
});

test('typed and clicked approvals install only the locally reviewed bytes once', async () => {
  for (const typed of [true, false]) {
    const { f, dialogs, checks, installs } = await skillReview();
    const { choose } = dialogs[0];
    if (typed) assert.ok(f.send('安装并启用'));
    else choose();
    choose();
    assert.equal(f.send('安装并启用'), false);
    await flushReview();
    assert.equal(dialogs[0].closed, 1);
    assert.equal(checks.length, 1);
    assert.equal(installs.length, 1);
    assert.deepEqual([...new Uint8Array(await checks[0].arrayBuffer())], [0, 128, 255]);
    assert.equal(installs[0], checks[0]);
    assert.equal(f.receipts, 1);
  }
});

test('an installed, disabled or built-in skill opens a read-only review', async () => {
  for (const [existing, label] of [[{ enabled: true }, '已安装并启用'], [{ enabled: false }, '已安装（未启用）'],
    [{ builtIn: true }, '不能覆盖内置技能']]) {
    const { f, dialogs, installs } = await skillReview(existing);
    assert.equal(dialogs[0].choose, null);
    assert.equal(dialogs[0].review.label, label);
    assert.equal(f.send('安装并启用'), false);
    dialogs[0].cancel();
    await flushReview();
    assert.equal(dialogs[0].closed, 1);
    assert.equal(installs.length, 0);
    assert.equal(f.receipts, existing.enabled ? 1 : 0);
  }
});

test('closing an installed skill preview cannot confirm a version replaced elsewhere', async () => {
  const existing = { enabled: true };
  const { f, dialogs, installs, card } = await skillReview(existing);
  existing.checksum = 'b'.repeat(64);
  dialogs[0].cancel();
  await flushReview();
  assert.equal(f.receipts, 0);
  assert.equal(installs.length, 0);
  assert.equal(card.style.display, '');
});

test('verified database drafts receive only the current user address and never borrow an assistant or prior account', () => {
  const f = fixture();
  const earlier = 'jdbc:postgresql://previous.invalid:6432/other?user=previous';
  f.ctx._snap.messages.unshift({role:'user',text:earlier}, {role:'assistant',text:'OK'});
  f.ctx._snap.messages.at(-1).text = 'jdbc:postgresql://assistant.invalid:5433/foo?user=other';
  f.user.text = '连接 PostgreSQL，jdbc:postgresql://current.invalid:5544/test';
  const card = {dataset:{},style:{}};
  const button = {dataset:{openConnectorDraft:'version:current',connectorDraftRevision:'rev',connectorDraftRef:'local'},
    closest: selector => selector === '#nchatList' ? f.list : card};
  f.list.querySelectorAll = () => [button];
  f.sync();
  assert.equal(f.requests[0].revision,'rev');
  assert.deepEqual({...f.requests[0].input.values},{PG_HOST:'current.invalid',PG_PORT:'5544',PG_DATABASE:'test'});
});

test('a manual historical artifact cannot take an address from the newest user message', () => {
  const f = fixture();
  f.user.text = '连接 PostgreSQL jdbc:postgresql://current.invalid:5544/test';
  const card = {dataset:{},style:{}};
  const button = {dataset:{openConnectorDraft:'version:older',connectorDraftRevision:'rev',connectorDraftRef:'local'},
    closest: selector => selector === '#nchatList' ? f.list : selector === '.nplugin-draft' ? card : null};
  f.dialogue.open(f.ctx, button);
  assert.equal(f.requests[0].target, 'version:older');
  assert.equal(f.requests[0].input, undefined);
});

test('a generated draft cannot replace the native sign-in or an explicit account action', () => {
  const f = fixture();
  f.user.text = '连接飞书';
  f.list.querySelectorAll = () => [{ closest: () => { throw Error('unexpected draft'); } }];
  f.sync();
  assert.equal(f.requests[0].platform, 'feishu');
});

test('a custom connection is taken from the host card, and cancellation returns its action', () => {
  const f = fixture();
  // A service name inferred from text cannot replace a verified custom endpoint.
  f.user.text = '连接「Gmail」';
  const card = { dataset: {}, style: {} };
  const button = { dataset: { openConnectorDraft: 'version:approved', connectorDraftRevision: 'digest', connectorDraftRef: 'local' },
    closest: selector => selector === '#nchatList' ? f.list : card };
  f.list.querySelectorAll = selector => selector.includes('data-open-connector-draft') ? [button] : [];
  f.sync();
  assert.equal(f.requests[0].target, 'version:approved');
  assert.equal(f.requests[0].revision, 'digest');
  assert.equal(card.style.display, 'none');
  f.send('取消');
  f.sync();
  assert.equal(card.style.display, '');
  assert.equal(f.requests.length, 1);
  button.dataset.connectorDraftRef = 'other';
  f.dialogue.open(f.ctx, button);
  assert.equal(f.requests.length, 1);
});

test('unloading a creator disposes a local turn and blocks replay after registration', () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  f.sync();
  const old = registry.get('connector'), prior = f.flow;
  const button = f.root.children.at(-1).children.at(-1).children[0];
  assert.equal(registry.remove(old), true);
  assert.equal(f.disposed, 1);
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.dialogue.active(f.ctx), false);
  registry.register(old);
  f.sync();
  button.click();
  prior.finish('stale');
  assert.equal(f.requests.length, 1);
  assert.equal(f.receipts, 0);
  f.user.submissionId = 'second';
  f.sync();
  assert.equal(f.requests.length, 2);
  assert.equal(f.dialogue.active(f.ctx), true);
});

test('SQL stays in the local card and only an explicit click answers the checkpoint', () => {
  const sql = "UPDATE orders\nSET note = '<em>原样</em>'\nWHERE id = 42;";
  for (const warning of ['', '请核对目标。\n注意外键级联。']) {
    const f = fixture(), answers = [];
    f.ctx._api = () => ({ answerUi: async (_, data) => { answers.push({ ...data }); return { ok: true }; } });
    f.ctx._snap.pendingUi = { method: 'connector', requestId: 'one', kind: 'confirm', title: '确认修改记录？',
      label: 'Orders', previewFormat: 'sql', preview: warning ? warning + '\n\n' + sql : sql };
    f.sync();
    const card = f.root.children.at(-1);
    const block = card.children.find(node => node.className === 'connector-sql');
    assert.equal(block.dataset.userContent, '');
    assert.deepEqual(block.children.map(node => node.textContent), ['Orders', warning, sql].filter(Boolean));
    assert.equal(f.send('确认执行'), false);
    assert.deepEqual(answers, []);
    const approve = card.children.find(node => node.className === 'nask-btns').children[0];
    approve.click();
    approve.click();
    assert.deepEqual(answers, [{ method: 'connector', requestId: 'one', action: 'approve' }]);
    assert.doesNotMatch(JSON.stringify([f.ctx._snap.messages, f.notices]), /UPDATE|原样/);
  }
});

test('a removed runtime handler can only cancel its existing checkpoint', async () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  const answers = [];
  f.ctx._api = () => ({ answerUi: async (ref, data) => { answers.push({ ref, ...data }); return { ok: true }; } });
  f.ctx._snap.pendingUi = { method: 'connector', requestId: 'one', kind: 'confirm', title: 'Review',
    preview: 'preview', label: 'Request', expiresAt: Date.now() + 10000 };
  f.sync();
  const preview = f.root.children.at(-1).children.find(node => node.className === 'connector-preview');
  assert.equal(preview.dataset.userContent, '');
  assert.equal(preview.textContent, 'Request\npreview');
  assert.equal(f.send('确认执行'), false);
  const approve = f.root.children.at(-1).children.find(node => node.className === 'nask-btns').children[0];
  registry.remove(registry.get('connector'));
  approve.click();
  assert.equal(f.send('确认执行'), false);
  assert.equal(f.send('取消'), true);
  assert.deepEqual(answers, [{ ref: 'local', method: 'connector', requestId: 'one', action: 'cancel' }]);
});

test('a registered post-install step is scoped to its owner and finalizes only once', () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  let followUp;
  f.window.SoduWorkConnectorChat.dependencies = flow => { followUp = flow; };
  f.window.SoduWorkPackageChat = { start(flow) {
    flow.installed({ dependencyReadiness: { requiredMcp: ['example'] } });
    flow.finish('installed');
  } };
  const card = { dataset: { pluginDraftRevision: 'revision', skillPackage: 'false' }, style: {} };
  const button = { dataset: { installPluginDraft: 'version:package', pluginDraftRef: 'local' },
    closest: selector => selector === '#nchatList' ? f.list : card };
  assert.equal(f.dialogue.open(f.ctx, button), true);
  assert.equal(followUp.current(), true);
  assert.equal(f.receipts, 0);
  registry.remove(registry.get('connector'));
  assert.equal(followUp.current(), false);
  followUp.finish('stale');
  assert.equal(f.receipts, 0);
});

test('a retired artifact button cannot fall through to the legacy importer', () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  const old = registry.get('connector');
  registry.remove(old);
  const target = { closest: selector => selector === '.nplugin-draft' || selector === old.artifact.selector ? target : null };
  assert.equal(f.dialogue.openTarget(f.ctx, target), true);
  assert.equal(f.requests.length, 0);
  assert.match(f.notices.at(-1), /不可用/);
});

function replaceConnector(f, overrides) {
  const registry = f.window.SoduWorkCreatorRegistry;
  const old = registry.get('connector');
  registry.remove(old);
  return registry.register({ ...old, ...overrides });
}

test('a faulty planner never starts a draft or repeats a notice on repaint', () => {
  for (const plan of [() => { throw Error('private'); }, async () => { throw Error('private'); }, () => ({})]) {
    const f = fixture();
    replaceConnector(f, { plan });
    f.list.querySelectorAll = () => { throw Error('unexpected fallback'); };
    f.sync();
    f.sync();
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0], /不可用/);
    assert.equal(f.dialogue.active(f.ctx), false);
  }
});

test('failed field validators preserve input and disposal drains every hook, including late registrations', () => {
  const f = fixture();
  f.sync();
  const flow = f.flow, cleaned = [];
  flow.onDispose(() => { throw Error('private'); });
  flow.onDispose(async () => { throw Error('private'); });
  flow.onDispose(() => cleaned.push('next'));
  flow.ask('Host', '', [], () => assert.fail('unexpected submit'), {
    key: 'HOST', validate: async () => { throw Error('private'); },
  });
  const item = f.root.children.at(-1);
  const [field, next, cancel] = item.children.at(-1).children;
  field.value = 'db.invalid';
  next.click();
  assert.equal(field.value, 'db.invalid');
  assert.match(item.children.at(-1).textContent, /操作未完成/);
  cancel.click();
  flow.onDispose(() => cleaned.push('late'));
  assert.deepEqual(cleaned, ['next', 'late']);
  assert.equal(field.value, '');
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.receipts, 0);
});

test('reused choices cannot activate a later question via stale controls or timers', () => {
  const f = fixture();
  f.sync();
  let actions = 0;
  const choice = { id: 'save', label: 'Save', run: () => { actions++; } };
  f.flow.ask('first', '', [choice]);
  const previous = f.root.children.at(-1).children.at(-1).children[0], timeout = f.timeout;
  f.flow.ask('second', '', [choice]);
  previous.click();
  timeout();
  assert.equal(actions, 0);
  assert.equal(f.send('Save'), true);
  assert.equal(actions, 1);
});

test('disabled, broken and unknown checkpoint handlers leave a single safe cancellation', async () => {
  for (const mode of ['disabled', 'failed', 'unknown', 'invalid-action']) {
    const f = fixture(), answers = [];
    const old = f.window.SoduWorkCreatorRegistry.get('connector').pending;
    f.ctx._api = () => ({ answerUi: async (_, data) => { answers.push(data.action); return { ok: true }; } });
    f.ctx._snap.pendingUi = { method:'connector', requestId:'one', title:'Review', expiresAt:Date.now() + 10000 };
    if (mode === 'disabled') f.window.SoduWorkCreation.enabled = () => false;
    if (mode === 'failed') replaceConnector(f, { pending: { ...old, start: async () => { throw Error('private'); } } });
    if (mode === 'invalid-action') replaceConnector(f, { pending: { ...old,
      start: flow => flow.ask('Review', ''), cancel: () => 'approve', status: () => { throw Error('private'); } } });
    f.sync();
    await new Promise(resolve => setImmediate(resolve));
    f.sync();
    assert.equal(f.send('确认执行'), false);
    assert.equal(f.send('取消'), true);
    assert.equal(f.send('取消'), false);
    assert.deepEqual(answers, ['cancel']);
    assert.equal(f.callbacks.size, 0);
    assert.equal(f.receipts, 0);
  }
});

test('disabling an open checkpoint invalidates its approval before repaint', () => {
  const f = fixture(), answers = [];
  f.ctx._api = () => ({ answerUi: async (_, data) => { answers.push(data.action); return { ok: true }; } });
  f.ctx._snap.pendingUi = { method:'connector', requestId:'one', kind:'confirm', title:'Confirm', label:'Action', preview:'details' };
  f.sync();
  const approve = f.root.children.at(-1).children.at(-1).children[0];
  f.window.SoduWorkCreation.enabled = () => false;
  approve.click();
  f.sync();
  approve.click();
  assert.deepEqual(answers, []);
  assert.equal(f.send('取消'), true);
  assert.deepEqual(answers, ['cancel']);
});

test('a failing dependency hook still records the installation exactly once', () => {
  const f = fixture();
  replaceConnector(f, { afterInstall() { throw Error('private'); } });
  f.window.SoduWorkPackageChat = { start(flow) {
    flow.installed({});
    flow.finish('installed');
    flow.finish('duplicate');
  } };
  const card = { dataset:{ pluginDraftRevision:'revision', skillPackage:'false' }, style:{} };
  const button = { dataset:{ installPluginDraft:'version:package', pluginDraftRef:'local' },
    closest: selector => selector === '#nchatList' ? f.list : card };
  assert.equal(f.dialogue.open(f.ctx, button), true);
  assert.equal(f.receipts, 1);
  assert.equal(f.dialogue.active(f.ctx), false);
  assert.match(f.root.children.at(-1).children[0].textContent, /已安装/);
});

test('a failed cancellation cannot restore a stale approval, even after a handler reload and repaint', async () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry, answers = [];
  f.ctx._api = () => ({ answerUi: async (_, data) => { answers.push(data.action); return { ok:false }; } });
  f.ctx._render = () => f.sync();
  f.ctx._snap.pendingUi = { method:'connector', requestId:'one', kind:'confirm', title:'Confirm',
    label:'Action', preview:'details', expiresAt:Date.now() + 10000 };
  f.sync();
  const old = registry.get('connector');
  registry.remove(old);
  registry.register(old);
  assert.equal(f.send('取消'), true);
  await new Promise(resolve => setImmediate(resolve));
  f.root.remove();
  f.sync();
  const choices = () => f.root.children.at(-1).children.at(-1).children.map(item => item.dataset.creationChoice);
  assert.deepEqual(choices(), ['cancel']);
  assert.deepEqual(answers, ['cancel']);
  f.ctx._snap.pendingUi.requestId = 'new';
  f.sync();
  assert.deepEqual(choices(), ['approve', 'cancel']);
});

test('an expired checkpoint never replays its timer or IPC on repaint', async () => {
  const f = fixture(), answers = [];
  f.ctx._api = () => ({ answerUi: async (_, data) => { answers.push(data.action); return { ok:false }; } });
  f.ctx._render = () => f.sync();
  f.ctx._snap.pendingUi = { method:'connector', requestId:'one', kind:'confirm', title:'Confirm',
    label:'Action', preview:'details', expiresAt:Date.now() + 10000 };
  f.sync();
  const timer = f.timeout;
  f.ctx._snap.pendingUi.expiresAt = Date.now() - 1;
  timer();
  timer();
  for (let i = 0; i < 3; i++) {
    f.root.remove();
    f.sync();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.dialogue.active(f.ctx), false);
    assert.match(f.root.children.at(-1).children[0].textContent, /已失效/);
    assert.equal(f.callbacks.size, 0);
  }
  assert.deepEqual(answers, []);
  assert.deepEqual(f.notices, []);
});

test('a checkpoint without a prompt or with an unsolicited approval only allows cancellation', async () => {
  for (const start of [() => {}, flow => flow.answer('approve')]) {
    const f = fixture(), answers = [];
    const { pending } = f.window.SoduWorkCreatorRegistry.get('connector');
    replaceConnector(f, { pending:{ ...pending, start } });
    f.ctx._api = () => ({ answerUi: async (_, data) => { answers.push(data.action); return {ok:true}; } });
    f.ctx._snap.pendingUi = { method:'connector', requestId:'one', kind:'confirm', title:'Review',
      label:'Action', preview:'details', expiresAt:Date.now() + 10000 };
    f.sync();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(answers, []);
    assert.equal(f.send('取消'), true);
    assert.deepEqual(answers, ['cancel']);
  }
});

test('private cards cannot be filled via chat, never render answers and clear detached controls', () => {
  for (const action of ['submit', 'cancel', 'expire', 'switch', 'remove', 'reset']) {
    const f = fixture(), answers = [];
    const editor = { value: 'existing draft', placeholder: 'Type here', readOnly: false };
    f.ctx._mount = () => ({ querySelector: () => editor });
    f.sync();
    f.flow.compact();
    f.flow.form('Setup', '', {
      fields: [{ key: 'ACCOUNT', label: 'Account' }, { key: 'KEY', label: 'Secret', secret: true, required: true }],
      prefill: key => key === 'ACCOUNT' ? 'private-original' : undefined,
      check: data => data.KEY ? null : { key: 'KEY', message: 'Missing secret' },
      submit(data) {
        answers.push({ ...data });
        f.flow.ask('Test', '', [{ id: 'test', label: 'Test', run: () => f.flow.finish('Saved') }]);
      },
    });
    assert.equal(editor.readOnly, true);
    const item = f.root.children.at(-1);
    const [account, token] = item.children.at(-2).children.map(label => label.children[0]);
    const [next, cancel] = item.children.at(-1).children;
    assert.equal(account.autocomplete, 'off');
    assert.equal(account.value, 'private-original');
    assert.equal(token.type, 'password');
    assert.equal(token.autocomplete, 'new-password');
    assert.equal(f.send('private-chat-response'), false);
    account.value = 'private-account';
    next.click();
    assert.equal(token.focused, true);
    assert.equal(answers.length, 0);
    token.value = ' private-value ';
    if (action === 'submit') {
      next.click();
      assert.equal(f.send('Test'), true);
    } else if (action === 'cancel') cancel.click();
    else if (action === 'expire') f.timeout();
    else if (action === 'switch') f.changeOwner();
    else if (action === 'reset') f.dialogue.reset(f.ctx);
    else f.window.SoduWorkCreatorRegistry.remove(f.window.SoduWorkCreatorRegistry.get('connector'));
    assert.equal(token.value, '');
    assert.equal(account.value, '');
    assert.deepEqual(editor, { value: 'existing draft', placeholder: 'Type here', readOnly: false });
    next.click();
    assert.deepEqual(answers, action === 'submit' ? [{ ACCOUNT: 'private-account', KEY: ' private-value ' }] : []);
    assert.doesNotMatch(JSON.stringify([f.root, f.notices, f.ctx._snap]), /private-|nmsg user/);
  }
});
