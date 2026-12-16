'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const credentials = require('../core/creation-credentials');
const read = file => fs.readFileSync(path.join(__dirname, '..', 'components', 'panels', file + '.js'), 'utf8');

function fixture() {
  const cache = new Map(), opened = [], notices = [], listeners = {};
  let chip, owner = 'one', selected = [], skills = [];
  const input = { value: '', focus() {}, dispatchEvent() {} };
  const window = {
    document: { getElementById: id => id.endsWith('Input') ? input : null },
    localStorage: { getItem: key => cache.get(key), setItem: (key, value) => cache.set(key, value) },
    WorkspaceHost: { open: (view, options) => { opened.push({ view, options }); return true; } },
    petSay: text => notices.push(text), CreationCredentials: credentials, SoduWorkAPI: { taskStorageKey: () => owner },
    addEventListener: (event, listener) => { listeners[event] = listener; },
  };
  vm.runInNewContext(read('conversation-creation'), { window, Event });
  const ctx = {
    _sessionId: 'chat', _snap: {}, _sessionOptions: {},
    _pluginMention: {
      draft: () => selected, selected: () => selected, clear() { selected = []; },
      restore: value => { selected = value; }, setCreator: value => { chip = value; },
      resolveCreator: async (pluginId, inputValues) => ({ pluginId, inputValues }),
    },
    _skillPicker: { selected: () => skills, restore: value => { skills = value; } },
  };
  return { api: window.SoduWorkCreation, ctx, window, input, opened, notices, cache, chip: () => chip,
    switchOwner() { owner = 'two'; listeners['soduwork-data-scope-changed'](); } };
}

test('entry is local and deterministic, a feature switch cannot select another creator', async () => {
  const f = fixture();
  f.ctx.creationStarter = true;
  for (const [kind, id] of [['plugin', 'local:plugin-builder'], ['skill', 'local:skill-studio'], ['connector', 'local:mcp-studio']]) {
    f.api.open(kind, { brief: 'draft', pluginId: 'remote:other' });
    const { view, options } = f.opened.at(-1);
    assert.equal(view, 'create');
    assert.ok(options.newSession && !options.autoSend && !options.pluginId && !options.cwd);
    f.api.starter(f.ctx, options);
    assert.notEqual(f.api.draftKey(f.ctx), 'new');
    const state = f.api.prepare(f.ctx, 'first message', []);
    const result = await f.api.resolve(f.ctx, state, 'first message', []);
    assert.equal(result.pluginId, id);
    if (kind === 'skill') assert.equal(result.inputValues.target, 'soduwork');
  }
  f.window.SoduWorkCreationFlags = { skill: false };
  assert.equal(f.api.open('skill'), false);
  assert.equal(f.api.open('__proto__'), false);
  assert.equal(f.opened.length, 3);
});

test('restore per-asset drafts without treating a trial as a creation', () => {
  const f = fixture();
  f.ctx.creationStarter = true;
  const begin = assetId => {
    f.api.open('skill', { operation: 'improve', assetId });
    f.api.starter(f.ctx, f.opened.at(-1).options);
    return f.api.draftKey(f.ctx);
  };
  const key = begin('a');
  assert.notEqual(key, begin('b'));
  assert.equal(begin('a'), key);
  f.api.starter(f.ctx, { pluginTrial: true, pluginId: 'local:sample' });
  assert.notEqual(f.api.draftKey(f.ctx), 'new');
  assert.equal(f.chip(), null);
  const pluginKey = f.api.draftKey(f.ctx);
  f.api.starter(f.ctx, { skillTrial: 'sample' });
  const skillKey = f.api.draftKey(f.ctx);
  assert.notEqual(skillKey, pluginKey);
  assert.notEqual(skillKey, 'new');
  assert.equal(f.api.current(f.ctx).kind, undefined);
  assert.equal(f.chip(), null);
  f.api.starter(f.ctx, { skillTrial: 'other' });
  assert.notEqual(f.api.draftKey(f.ctx), skillKey);
  f.api.starter(f.ctx, {});
  assert.equal(f.api.current(f.ctx), undefined);
  assert.equal(f.api.draftKey(f.ctx), 'new');
});

test('account-scoped creation restores safe routing only, then clears host inheritance on exit', () => {
  const f = fixture();
  f.input.value = 'unsent material';
  f.api.start(f.ctx, 'skill', { operation: 'improve', brief: 'private sample' });
  assert.ok(f.input.value.startsWith('unsent material'));
  assert.doesNotMatch([...f.cache.values()].join(''), /private sample|unsent material/);
  f.api.reset(f.ctx); f.api.resume(f.ctx);
  assert.equal(f.chip().pluginId, 'local:skill-studio');
  assert.equal(f.api.current(f.ctx).operation, 'improve');
  f.ctx._snap.activePlugins = ['local:skill-studio'];
  f.chip().exit();
  f.api.reset(f.ctx); f.api.resume(f.ctx);
  const after = f.api.prepare(f.ctx, 'ordinary', []);
  assert.equal(after.exit, true);
  f.api.sent(f.ctx, after);
  f.api.resume(f.ctx);
  assert.equal(f.api.prepare(f.ctx, 'queued before the clear reaches the host', []).exit, true);
  f.ctx._snap.activePlugins = [];
  f.api.resume(f.ctx);
  assert.equal(f.api.current(f.ctx), undefined);
  f.api.start(f.ctx, 'plugin');
  f.switchOwner(); f.api.resume(f.ctx);
  assert.equal(f.api.current(f.ctx), undefined);
});

test('returning from a connector restores the parent and exits to the original selection', () => {
  const f = fixture();
  const prior = [{ pluginId: 'local:regular', inputValues: { note: 'original' } }];
  f.ctx._pluginMention.restore(prior);
  f.ctx._skillPicker.restore(['weekly']);
  f.api.start(f.ctx, 'plugin');
  assert.equal(f.ctx._pluginMention.selected().length, 0);
  f.api.start(f.ctx, 'connector');
  f.chip().exit();
  assert.equal(f.chip().pluginId, 'local:plugin-builder');
  f.chip().exit();
  assert.deepEqual(f.ctx._pluginMention.selected(), prior);
  assert.deepEqual(f.ctx._skillPicker.selected(), ['weekly']);
});

test('unavailable creators and superseded catalog reads cannot fall back to a plain send', async () => {
  const f = fixture();
  f.api.start(f.ctx, 'skill');
  f.ctx._pluginMention.resolveCreator = async () => null;
  await assert.rejects(f.api.resolve(f.ctx, f.api.current(f.ctx), '', []), /不可用/);
  let release;
  f.ctx._pluginMention.resolveCreator = () => new Promise(resolve => { release = resolve; });
  const pending = f.api.resolve(f.ctx, f.api.current(f.ctx), '', []);
  f.chip().exit();
  release({ pluginId: 'local:skill-studio' });
  assert.equal(await pending, null);
});

test('manual Studio continuation preserves the prior export target', async () => {
  const f = fixture();
  f.ctx._snap.activePlugins = ['local:skill-studio'];
  f.api.resume(f.ctx);
  const turn = await f.api.resolve(f.ctx, f.api.current(f.ctx), 'continue', []);
  assert.equal(turn.inputValues, null);
});

test('a controlled conversation opens an empty creator without inheriting quoted material', () => {
  const f = fixture();
  f.ctx._sessionOptions.taskRef = 'task';
  f.api.start(f.ctx, 'plugin', { brief: 'unshared text' });
  assert.equal(f.opened[0].options.prefill, '');
  assert.equal(f.api.current(f.ctx), undefined);
  assert.equal(f.api.prepare(f.ctx, '帮我做一个插件', []), undefined);
});

test('only explicit creation requests route, credentials stay out of creator inputs', () => {
  const f = fixture();
  f.window.SoduWorkConnectorTags = require('../core/connector-tags');
  for (const text of ['创建插件的步骤是什么？', '请总结这份插件说明', '“做一个技能”', '如何创建连接器？', '帮我整理周报',
    '制作一个不依赖任何插件、离线运行的网页', '给我做一个关于技能、职业发展的课件',
    '添加一个飞书日程', '帮我添加飞书联系人', '新增一个 Jira 工单', '新增 Notion 页面', '配置 Gmail 过滤规则'])
    assert.equal(f.api.intent(text), '');
  assert.equal(f.api.prepare(f.ctx, '帮我做个周报插件，使用销售表', []).kind, 'plugin');
  assert.equal(f.api.intent('把刚刚整理会议纪要的方法做成技能'), 'skill');
  assert.equal(f.api.intent('帮我连上公司的订单系统'), 'connector');
  for (const text of ['连接华东生产环境 MySQL 数据库', '添加另一个工作飞书账号', '连接 Slack #运营 #总部',
    '添加工作飞书', '新增「Gmail」', '配置 GitHub #个人', '新增 MySQL 连接'])
    assert.equal(f.api.intent(text), 'connector', text);
  for (const text of ['连接「Gmail」', '我想连接我的 Gmail 邮箱', '连接 Google Drive，查询周报', 'Connect to “Gmail”', '连接钉钉'])
    assert.equal(f.api.intent(text), 'connector', text);
  for (const text of ['怎么连接 Gmail？', '连接 Gmail 失败', '连接 Gmail 的步骤', '“连接 Gmail”'])
    assert.equal(f.api.intent(text), '', text);
  assert.equal(credentials.contains('ya29.' + 'z'.repeat(18)), true);
  const secret = ['api_key', 'sensitive-fixture-value'].join('=');
  assert.equal(f.api.prepare(f.ctx, secret, []), false);
  assert.equal(f.api.prepare(f.ctx, '查订单', [{ name: '.env.local' }]), false);
  assert.equal(f.notices.some(row => row.includes(secret)), false);
  assert.equal(credentials.contains('{"api_key":"<API_KEY>"}'), false);
  assert.equal(credentials.contains('Authorization: Bearer ' + 'fixture-token-here'), true);
});

test('install confirmation rejects a changed revision after the preview opens', async () => {
  let receipt, current = true;
  const window = { soduWorkAPI: { conversationSession: {
    async pluginDraft(ref, target, revision) {
      assert.deepEqual([ref, target, revision], ['ref', 'artifact', 'v1']);
      return current ? { ok: true, body: {} } : { ok: false };
    },
  } }, SoduWorkAPI: { preflightPluginDraft: async () => ({ ok: true }) },
  SoduWorkCapabilityPlugins: { openLocalImport(_draft, _preview, ctx) { receipt = ctx.receipt; } } };
  vm.runInNewContext(read('panels-plugin-maker-utils'), { window });
  const card = { dataset: { pluginDraftRevision: 'v1' }, querySelector: () => null };
  const button = { closest: () => card, textContent: 'review' };
  await window.SoduWorkPluginMakerUtils.openConversationDraft('ref', 'artifact', button, { say: assert.fail });
  await receipt.verify();
  current = false;
  await assert.rejects(receipt.verify(), /成果已变化/);
});
