'use strict';
/* Follow-up-turn semantics regression (second round in one session): after a successful send, consume
   keeps workflow plugins selected while plain plugins stay one-shot; the all-kept case must not
   replace a pending restored draft. */
const test = require('node:test');
const assert = require('node:assert/strict');

/* Minimal DOM stub: create() only needs the createElement/host/insertBefore/input skeleton. */
function makeElement() {
  const el = {
    className: '', hidden: false, textContent: '', innerHTML: '', title: '',
    dataset: {}, style: {}, children: [],
    ownerDocument: null,
    setAttribute() {}, getAttribute() { return ''; }, removeAttribute() {},
    addEventListener(name, fn) { this[name] = fn; }, removeEventListener() {},
    append(...nodes) { this.children.push(...nodes); }, appendChild(node) { this.children.push(node); },
    insertBefore(node) { this.children.unshift(node); }, removeChild() {},
    replaceChildren() { this.children = []; },
    contains() { return true; },
    remove() {}, focus() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
  return el;
}

global.window = {
  addEventListener() {}, removeEventListener() {},
};
global.document = {
  createElement() { return makeElement(); },
  addEventListener() {}, removeEventListener() {},
};
global.Event = class { constructor(type) { this.type = type; } };

const mention = require('../components/panels/chat-plugin-mention');

const input = makeElement();
input.ownerDocument = { defaultView: null };
const host = makeElement();

const catalogItems = () => ({ items: [
  {
    pluginId: 'local:wf-doc', name: '文档流水线', installed: true, personal: true,
    workflow: [{ key: 'collect', type: 'ai', name: '资料收集' },
      { key: 'draft', type: 'ai', name: '汇总撰写' }],
  },
  {
    pluginId: 'local:plain', name: '普通小工具', installed: true, personal: true,
  },
] });

async function pickTwo() {
  const api = mention.create({ input, host, actions: [], catalog: catalogItems });
  assert.ok(api, 'create returns an instance');
  assert.ok(await api.select('local:wf-doc', () => true, { keepText: true }), 'workflow plugin selected');
  assert.ok(await api.select('local:plain', () => true, { keepText: true }), 'plain plugin selected');
  return api;
}

test('creation uses the built-in catalog row for display and rechecks access before sending', async () => {
  const id = 'local:skill-studio';
  const entry = { pluginId: id, name: 'Catalog skill assistant', version: '7.0', icon: 'catalog-icon',
    builtIn: true, personal: true };
  let payload = { items: [{ ...entry, builtIn: false, name: 'Lookalike' }, entry] };
  const api = mention.create({ input, host, catalog: async () => payload });
  api.setCreator({ pluginId: id, exit() {} });
  await new Promise(resolve => setImmediate(resolve));
  const [item] = api.selected();
  assert.equal(item.name, entry.name);
  assert.equal(item.icon, entry.icon);
  assert.equal(item.builtIn, true);
  assert.deepEqual(api.draft(), []);
  const turn = await api.resolveCreator(id, {}, 'Create a skill', []);
  assert.equal(turn.name, entry.name);
  assert.equal(turn.version, entry.version);
  payload = { items: [{ ...entry, enabled: false }] };
  assert.equal(await api.resolveCreator(id, {}, 'Create a skill', []), null);
  payload = { items: [{ ...entry, builtIn: false }] };
  assert.equal(await api.resolveCreator(id, {}, 'Create a skill', []), null);
  api.destroy();
});

test('a picker-bound creator keeps explicit input values for this turn only', async () => {
  const pluginId = 'local:mcp-studio';
  const item = { pluginId, name: 'Setup', personal: true, builtIn: true,
    inputs: [{ key: 'brief', label: 'Brief', type: 'textarea' }] };
  const api = mention.create({ input, host, catalog: async () => ({ items: [item] }) });
  await api.select(pluginId, () => true, { keepText: true });
  api.restore([{ pluginId, inputValues: { brief: 'Read reports', obsolete: 'ignored' } }]);
  api.setCreator({ pluginId, exit() {} });
  const turn = await api.resolveCreator(pluginId, {}, 'Connect', []);
  assert.deepEqual(turn.inputValues, { brief: 'Read reports' });
  api.consume([turn]);
  const next = await api.resolveCreator(pluginId, {}, 'Connect', []);
  assert.equal(next.inputValues.brief, undefined);
  api.destroy();
});

test('a late catalog response cannot restore a creator after returning to ordinary chat', async () => {
  let finish;
  const api = mention.create({ input, host, catalog: () => new Promise(resolve => { finish = resolve; }) });
  const pluginId = 'local:mcp-studio';
  api.setCreator({ pluginId, exit() {} });
  await new Promise(resolve => setImmediate(resolve));
  api.setCreator(null);
  finish({ items: [{ pluginId, name: 'Connector', personal: true, builtIn: true }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.selected(), []);
  assert.deepEqual(api.draft(), []);
  api.destroy();
});

test('consume keeps workflow plugins selected for follow-up turns', async () => {
  const api = await pickTwo();
  assert.equal(api.selected().length, 2, 'both plugins selected before the send');
  api.consume([
    { pluginId: 'local:wf-doc', name: '文档流水线', version: '', scopeLabel: '仅自己' },
    { pluginId: 'local:plain', name: '普通小工具', version: '', scopeLabel: '仅自己' },
  ]);
  const rest = api.selected();
  assert.equal(rest.length, 1, 'plain plugin consumed');
  assert.equal(rest[0].pluginId, 'local:wf-doc', 'workflow plugin kept in the composer for a direct follow-up round');
  assert.equal(api.draft()[0].pluginId, 'local:wf-doc', 'parameter draft kept along with the retained selection');
});

test('consume keeps everything untouched when only workflow plugins were sent', async () => {
  const api = await pickTwo();
  // consume the plain plugin first, leaving only workflow; the next send hands consume workflow only.
  api.consume([{ pluginId: 'local:plain', name: '普通小工具', version: '', scopeLabel: '仅自己' }]);
  assert.equal(api.selected().length, 1);
  // Verify the all-kept branch by consuming workflow again and checking the selection survives.
  api.consume([{ pluginId: 'local:wf-doc', name: '文档流水线', version: '', scopeLabel: '仅自己' }]);
  assert.equal(api.selected().length, 1, 'all-workflow send does not clear the selection');
  assert.equal(api.selected()[0].pluginId, 'local:wf-doc');
});

test('restore of a failed draft still brings back consumed plain plugins', async () => {
  const api = await pickTwo();
  api.consume([
    { pluginId: 'local:wf-doc' }, { pluginId: 'local:plain' },
  ]);
  assert.equal(api.selected().length, 1, 'send succeeded: plain plugin consumed, workflow retained');
  // send failed, retrying: the failed draft carries all plugins back, restore must re-add the plain one.
  api.restore([
    { pluginId: 'local:wf-doc', inputValues: {} },
    { pluginId: 'local:plain', inputValues: {} },
  ]);
  const ids = api.selected().map((item) => item.pluginId).sort();
  assert.deepEqual(ids, ['local:plain', 'local:wf-doc'], 'both plugins back after failed-draft restore');
});

test('restore retains personal parameters when only the enterprise catalog is available', async () => {
  const api = mention.create({ input, host, actions: [], catalog: async () => ({
    personalComplete: false,
    items: [{ pluginId: 'enterprise-a', name: 'Enterprise A', installed: true, organizationWide: true }],
  }) });
  api.restore([{ pluginId: 'enterprise-a' }, { pluginId: 'local:offline', inputValues: { retained: 'value' } }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.draft().map(item => item.pluginId), ['enterprise-a', 'local:offline']);
  assert.deepEqual(api.draft()[1].inputValues, { retained: 'value' });
  assert.equal(api.selected()[0].name, 'Enterprise A');
  api.destroy();
});

test('restore removes missing personal plugins only after a complete catalog confirms their absence', async () => {
  const api = mention.create({ input, host, actions: [], catalog: async () => ({
    personalComplete: true,
    items: [{ pluginId: 'enterprise-a', name: 'Enterprise A', installed: true, organizationWide: true }],
  }) });
  api.restore([{ pluginId: 'enterprise-a' }, { pluginId: 'local:deleted', inputValues: { retained: 'value' } }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.draft().map(item => item.pluginId), ['enterprise-a']);
  api.destroy();
});

test('a pending restored catalog cannot resurrect a cleared draft', async () => {
  let finish;
  const api = mention.create({ input, host, actions: [], catalog: () => new Promise(resolve => { finish = resolve; }) });
  api.restore([{ pluginId: 'local:pending', inputValues: { retained: 'value' } }]);
  assert.equal(api.draft()[0].pluginId, 'local:pending');
  await new Promise(resolve => setImmediate(resolve));
  api.clear();
  finish({ personalComplete: true, items: [{ pluginId: 'local:pending', installed: true, personal: true }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.draft(), []);
  api.destroy();
});

test('a pending restored catalog reconciles the latest draft without reviving previous selections', async () => {
  let finish;
  const api = mention.create({ input, host, actions: [], catalog: () => new Promise(resolve => { finish = resolve; }) });
  api.restore([{ pluginId: 'local:previous' }]);
  await new Promise(resolve => setImmediate(resolve));
  api.restore([{ pluginId: 'local:current', inputValues: { retained: 'current value' } }]);
  finish({ personalComplete: true, items: [
    { pluginId: 'local:previous', installed: true, personal: true },
    { pluginId: 'local:current', name: 'Current plugin', installed: true, personal: true },
  ] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.draft().map(item => item.pluginId), ['local:current']);
  assert.equal(api.selected()[0].name, 'Current plugin');
  assert.deepEqual(api.draft()[0].inputValues, { retained: 'current value' });
  api.destroy();
});

function questionPicker(extra = {}) {
  const events = new Map(), prompts = [], sent = [];
  const editor = Object.assign(makeElement(), {
    value: '', dispatchEvent() {},
    ownerDocument: { defaultView: {
      addEventListener(name, listener) { events.set(name, listener); },
      removeEventListener(name) { events.delete(name); },
      SoduWorkQuestions: { askUserQuestion(options) {
        prompts.push(options);
        return { close: () => options.onCancel() };
      } },
    } },
  });
  const item = { pluginId: 'local:report', name: 'Report', personal: true, version: '1.0',
    inputs: [{ key: 'week', type: 'text', label: 'Week', required: true }] };
  const api = mention.create({ input: editor, host,
    catalog: async () => ({ items: [item, { ...item, builtIn: true, pluginId: 'local:creator' }] }),
    submitPlugin: () => sent.push(true), ...extra });
  const select = (id = item.pluginId) => api.select(id, () => true, { keepText: true });
  return { api, select, editor, events, item, prompts, sent };
}

test('the scoped DSH chip shows details in its own chat or the starter drawer without sending or clearing text', async () => {
  const choice = { pluginId: 'local:soduwork-dsh-scope-test', name: 'DSH · Notes', personal: true, builtIn: true };
  const myHost = makeElement();
  const { api, select, editor, sent } = questionPicker({ host: myHost, catalog: () => ({ items: [choice] }) });
  const target = editor.ownerDocument.defaultView;
  const calls = [];
  target.ChatWorkbench = { openDshExtension(item, anchor) {
    assert.equal(anchor, editor);
    calls.push(item.pluginId);
    return calls.length === 1;
  } };
  target.SoduWorkCapabilities = { openDshExtensions(id) { calls.push('drawer:' + id); } };
  editor.value = 'Keep draft';
  await select(choice.pluginId);
  const chip = myHost.children[0].children[0];
  const details = chip.children.find(node => node.className.includes('nplugin-extension'));
  assert.ok(details);
  details.click();
  details.click();
  assert.deepEqual(calls, [choice.pluginId, choice.pluginId, 'drawer:' + choice.pluginId]);
  assert.equal(editor.value, 'Keep draft');
  assert.equal(api.selected().length, 1);
  chip.children.at(-1).click({ stopPropagation() {} });
  assert.equal(api.selected().length, 0);
  assert.equal(calls.length, 3);
  assert.deepEqual(sent, []);
  api.destroy();
});

test('stopped and restored DSH scopes block delivery until explicitly reselected, even when general DSH is available', async () => {
  const old = { pluginId: 'local:soduwork-dsh-scope-first', name: 'DSH · Notes', personal: true, builtIn: true };
  const next = { ...old, pluginId: 'local:soduwork-dsh-scope-next' };
  const general = { ...old, pluginId: 'local:soduwork-dsh-tools', name: 'DSH' };
  for (const restored of [true, false]) {
    let items = [old, general];
    const myHost = makeElement();
    const { api, select, events, editor } = questionPicker({ host: myHost, catalog: () => ({ personalComplete: true, items }) });
    editor.value = 'Preserve this draft';
    if (!restored) await select(old.pluginId);
    items = [next, general];
    if (restored) api.restore([old]);
    else events.get('soduwork:plugins-changed')({ detail: { dshChanged: true } });
    await assert.rejects(api.resolve('conversation'), /所选 DSH 扩展已停止或重新运行/);
    assert.deepEqual(api.draft().map(row => row.pluginId), [old.pluginId]);
    const chip = myHost.children[0].children[0];
    assert.ok(!chip.children.some(node => node.className.includes('nplugin-extension')));
    assert.equal(editor.value, 'Preserve this draft');
    await select(next.pluginId);
    assert.deepEqual((await api.resolve('conversation')).items.map(row => row.pluginId), [next.pluginId]);
    events.get('soduwork-data-scope-changed')();
    assert.equal(api.selected().length, 0);
    assert.equal(myHost.children[0].children.length, 0);
    api.destroy();
  }
});

const nextTick = () => new Promise(resolve => setImmediate(resolve));

test('selection, reselection and draft restore never ask questions or send a turn', async () => {
  const { api, select, editor, prompts, sent } = questionPicker();
  assert.equal(api.pluginOnlyText(), '');
  await select('local:creator');
  assert.equal(api.pluginOnlyText(), '');
  api.clear();
  await select();
  assert.ok(api.pluginOnlyText());
  await select();
  const draft = api.draft();
  api.clear();
  api.restore(draft);
  await nextTick();
  assert.equal(prompts.length, 0);
  assert.equal(api.focusPendingQuestions(), false);
  assert.equal(editor.value, '');
  assert.deepEqual(sent, []);
  api.destroy();
});

test('inline installation leaves the composer ready for text without starting a question', async () => {
  const plugin = { pluginId: 'shared', name: 'Shared', installed: false, organizationWide: true,
    conversationUse: { available: false, code: 'install_required' },
    inputs: [{ key: 'week', type: 'text', required: true }] };
  const { api, select, editor, prompts, sent } = questionPicker({ catalog: () => ({ items: [plugin] }) });
  const target = editor.ownerDocument.defaultView;
  let install;
  target.PluginUIHost = { mount() {} };
  target.SoduWorkPluginInstallSetup = { openInline(_item, options) { install = options; return {}; } };
  editor.value = 'Draft in progress';
  await select(plugin.pluginId);
  plugin.installed = true;
  plugin.conversationUse = { available: true, code: 'ready' };
  await install.reload();
  await install.onInstalled(plugin);
  assert.equal(api.selected()[0].pluginId, plugin.pluginId);
  assert.equal(editor.value, 'Draft in progress');
  assert.deepEqual(prompts, []);
  assert.deepEqual(sent, []);
  api.destroy();
});

test('a pending catalog load cannot ask about a replacement draft', async () => {
  let finish;
  const { api, prompts, item } = questionPicker({ catalog: () => new Promise(resolve => { finish = resolve; }) });
  api.restore([{ pluginId: 'local:first' }]);
  const waiting = api.resolve('chat', '', 'Make a report');
  await nextTick();
  api.restore([item]);
  finish({ items: [item] });
  assert.equal(await waiting, null);
  assert.deepEqual(prompts, []);
  assert.equal(api.selected()[0].pluginId, item.pluginId);
  api.destroy();
});

test('a complete message, saved inputs and defaults skip questions, including optional fields', async () => {
  const { api, select, item, editor, prompts, sent } = questionPicker();
  item.inputs.push({ key: 'storyText', type: 'textarea', label: '故事文本', required: true },
    { key: 'format', type: 'text', label: 'Format', required: true, default: 'short' },
    { key: 'note', type: 'text', label: 'Note' });
  await select();
  api.restore([{ ...item, inputValues: { week: 'next week' } }]);
  editor.value = 'Two children discover a hidden library.';
  const turn = await api.resolve('chat');
  assert.equal(turn.text, editor.value);
  assert.deepEqual(turn.items[0].inputValues, { storyText: editor.value, format: 'short', week: 'next week' });
  assert.deepEqual(prompts, []);
  assert.deepEqual(sent, []);
  api.destroy();
});

test('only Send asks for missing required fields and accepts a single answer for the pending turn', async () => {
  const { api, select, item, editor, prompts, sent } = questionPicker();
  item.inputs.push({ key: 'storyText', type: 'textarea', label: '故事文本', required: true },
    { key: 'note', type: 'text', label: 'Note' });
  await select();
  editor.value = 'Two children discover a hidden library.';
  assert.equal(prompts.length, 0);
  const waiting = api.resolve('chat');
  await nextTick();
  assert.equal(api.focusPendingQuestions(), true);
  assert.equal(await api.resolve('chat'), null);
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].questions.map(field => field.key), ['week']);
  assert.equal(prompts[0].anchor, host);
  prompts[0].onAnswer({ week: 'last week', note: 'not asked', storyText: 'not asked' });
  prompts[0].onAnswer({ week: 'duplicate' });
  const turn = await waiting;
  assert.equal(turn.text, editor.value);
  assert.deepEqual(turn.items[0].inputValues, { week: 'last week', storyText: editor.value });
  assert.deepEqual(api.draft()[0].inputValues, { week: 'last week' });
  assert.equal(api.focusPendingQuestions(), false);
  assert.equal(sent.length, 0);
  api.destroy();
});

test('generated text cannot fill in for the story and cancelling leaves the draft editable', async () => {
  const { api, select, item, editor, prompts, sent } = questionPicker();
  item.inputs = [{ key: 'storyText', type: 'textarea', label: '故事文本', required: true }];
  await select();
  const prefix = '请使用「Report」完成下面的工作：\n\n';
  const skillTurn = api.resolve('chat', '', '#example', { inputText: '' });
  await nextTick();
  assert.equal(prompts[0].questions[0].key, 'storyText');
  prompts[0].onCancel();
  assert.equal(await skillTurn, null);
  editor.value = prefix;
  const oldTrial = api.resolve('chat');
  await nextTick();
  prompts[1].onCancel();
  assert.equal(await oldTrial, null);
  assert.equal(editor.value, prefix);
  editor.value += 'A fox in the forest.';
  const turn = await api.resolve('chat');
  assert.equal(turn.text, editor.value);
  assert.equal(turn.items[0].inputValues.storyText, 'A fox in the forest.');
  assert.equal(prompts.length, 2);
  assert.deepEqual(sent, []);
  api.destroy();
});

test('cancelling, changing scope or removing the plugin settles pending sends and ignores late submissions', async () => {
  for (const action of ['cancel', 'view', 'account', 'remove', 'destroy']) {
    let view = 0;
    const { api, editor, select, prompts, sent, item, events } = questionPicker({ questionScope: () => view });
    editor.value = 'Keep this draft';
    await select();
    const waiting = api.resolve('chat');
    await nextTick();
    if (action === 'cancel') prompts[0].onCancel();
    if (action === 'view') view++;
    if (action === 'account') events.get('soduwork-data-scope-changed')();
    if (action === 'remove') events.get('soduwork:plugins-changed')({ detail: { removed: true, pluginId: item.pluginId } });
    if (action === 'destroy') api.destroy();
    prompts[0].onAnswer({ week: 'stale value' });
    assert.equal(await waiting, null, action);
    assert.equal(sent.length, 0);
    assert.equal(editor.value, 'Keep this draft');
    assert.doesNotMatch(JSON.stringify(api.draft()), /stale value/);
    api.destroy();
  }
});
