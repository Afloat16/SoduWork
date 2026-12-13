'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness(enter, draftText) {
  const calls = { opened: [], toasts: [], drafts: [] };
  const panel = { classList: { add() {} }, dataset: {}, querySelector: () => null };
  const context = { window: null, document: { getElementById: () => null }, setTimeout: fn => fn(),
    ComposeSurface: { create: () => ({ _panel: () => panel, _rememberComposeDraft() {} }) },
    petSay: message => calls.toasts.push(message),
    ComposeModelPicker: { value: () => ({ modelName: 'unsent-draft-model' }) },
    NativeChat: { refreshHistory() {}, enter: (...args) => { calls.opened.push(args); return enter(...args); },
      openTask: async () => true },
  };
  context.window = context;
  vm.createContext(context);
  if (draftText !== undefined) {
    const input = { value: draftText };
    context.document.getElementById = id => id === 'cpInput' ? input : id === 'composePanel' ? panel : null;
    context.NativeChat.rememberComposerDraft = (key, controls) => calls.drafts.push({ key, text: controls.input.value });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels/compose-surface.js'), 'utf8'), context);
    const surface = context.ComposeSurface.create;
    context.ComposeSurface.create = ctx => ({ ...surface(ctx), _panel: () => panel });
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels/panels-compose.js'), 'utf8'), context);
  return { context, calls };
}

test('history resumes without the unsent composer model, Skills, attachments or workspace', async () => {
  const { context, calls } = harness(async () => true);
  assert.equal(await context.openComposePanel({ chatId: 'old-chat', chatTitle: '已保存的会话' }), true);
  assert.equal(calls.opened[0][0], '');
  assert.equal(calls.opened[0][1], 'old-chat');
  assert.equal(calls.opened[0][2].chatTitle, '已保存的会话');
  for (const key of ['modelName', 'skills', 'capabilities', 'attachments', 'cwd', 'contextPrompts']) {
    assert.equal(key in calls.opened[0][2], false, key + ' must not leak across conversations');
  }
});

for (const review of [false, true]) test(`opening existing ${review ? 'acceptance' : 'history'} saves the real starter draft before navigation`, async () => {
  const text = 'Unsent starter draft with its original contents';
  const f = harness(async () => {
    assert.deepEqual(f.calls.drafts, [{key:'new',text}]);
    return true;
  }, text);
  f.context.NativeChat.openTask = async () => {
    assert.deepEqual(f.calls.drafts, [{key:'new',text}]);
    return true;
  };
  assert.equal(await f.context.openComposePanel({chatId:'saved-chat', ...(review ? {
    taskId:'requirement', taskSession:true, acceptanceExecutionSession:true, acceptanceMode:'auto',
  } : {})}), true);
  assert.deepEqual(f.calls.drafts, [{key:'new',text}], 'the draft is saved once before the surface becomes a chat');
  assert.equal(f.calls.opened.length, review ? 0 : 1);
});

test('file opens respect device readonly before preferences arrive and keep their standard ceiling', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-file-access-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, file = path.join(root, 'access-preferences.json');
  const preferences = require('../main/access-control/preferences');
  const persist = mode => fs.writeFileSync(file, JSON.stringify({ schema: 2, mode, revision: 1, fullConsentVersion: mode === 'full' ? 1 : 0 }));
  const { context } = harness((_text, _chat, options) => preferences.forNewChat(app, options, true));
  let publish;
  const loading = new Promise(resolve => { publish = resolve; });
  context.soduWorkAPI = { accessPreferences: { get: () => loading } };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/settings/access-preferences.js'), 'utf8'), context);
  async function open(source, expected) {
    const result = await context.openComposePanel({ source, fileOpen: { file: { name: 'report.txt' } } });
    assert.equal(result.accessMode, expected);
    assert.equal(result.mode, expected === 'readonly' ? 'readonly' : 'full');
  }

  persist('readonly');
  assert.equal(context.AccessPreferences.snapshot().mode, 'standard');
  await open('file-open', 'readonly');
  await open('cloud-result', 'readonly');
  persist('full');
  await open('file-open', 'standard');
  fs.writeFileSync(file, '{invalid');
  await open('file-open', 'readonly');
  fs.unlinkSync(file);
  await open('file-open', 'standard');
  publish({ ok: true, mode: 'readonly', revision: 1 });
  await context.AccessPreferences.ready();
  persist('full');
  await open('file-open', 'readonly');
});

test('task dispatch can prepare its host without navigation or session initialization', () => {
  const { context, calls } = harness(() => { throw Error('preparing must not start a session'); });
  const panel = context.prepareComposePanel();
  assert.ok(panel);
  assert.equal(panel.dataset.stage, undefined);
  assert.deepEqual(calls.opened, []);
});

test('failed ordinary history does not show a task collaboration toast', async () => {
  const { context, calls } = harness(async () => false);
  assert.equal(await context.openComposePanel({ chatId: 'old-chat' }), false);
  assert.deepEqual(calls.toasts, []);
});

test('thrown history errors identify conversation, not task', async () => {
  const { context, calls } = harness(async () => { throw Error('fixture failure'); });
  assert.equal(await context.openComposePanel({ chatId: 'old-chat' }), false);
  assert.match(calls.toasts[0], /打开对话失败/);
  assert.doesNotMatch(calls.toasts[0], /任务/);
});

test('explicit task navigation retains task-specific failure handling', async () => {
  const { context, calls } = harness(async () => false);
  assert.equal(await context.openComposePanel({ chatId: 'task-chat', taskSession: true, taskId: 'task-1' }), false);
  assert.match(calls.toasts[0], /协作会话暂时不可用/);
});

for (const mode of ['manual', 'auto']) {
  for (const existing of [true, false]) test(`${mode} acceptance reaches its controller before ordinary history (${existing})`, async () => {
    const { context, calls } = harness(async () => false);
    const reviews = [];
    context.NativeChat.openTask = async (...args) => { reviews.push(args); return true; };
    const payload = { taskId: 'requirement', taskSession: true, taskTitle: 'Delivery', source: 'acceptance',
      acceptanceSession: !existing, acceptanceExecutionSession: existing, reuseExecutionSession: existing,
      acceptanceMode: mode, approvalId: 'review', acceptanceInstruction: 'Check the attached revised totals.',
      acceptanceAttachmentIds: ['reference'], ...(existing ? { chatId: 'execution' } : {}) };
    assert.equal(await context.openComposePanel(payload), true);
    assert.equal(calls.opened.length, 0, 'the task controller owns archive recovery and review preparation');
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0][2].chatId, existing ? 'execution' : '');
    assert.equal(reviews[0][2].approvalId, 'review');
    assert.equal(reviews[0][2].acceptanceMode, mode);
    assert.equal(reviews[0][2].acceptanceInstruction, payload.acceptanceInstruction);
    assert.deepEqual(Array.from(reviews[0][2].acceptanceAttachmentIds), ['reference']);
  });
}

test('failed history can be retried with one navigation call', async () => {
  let attempts = 0;
  const { context, calls } = harness(async () => ++attempts > 1);
  assert.equal(await context.openComposePanel({ chatId: 'retry-chat' }), false);
  assert.equal(await context.openComposePanel({ chatId: 'retry-chat' }), true);
  assert.equal(calls.opened.length, 2);
  assert.deepEqual(calls.toasts, []);
});

test('a late history open cannot finish work for a newer clicked conversation', async () => {
  const pending = new Map();
  const { context, calls } = harness((...args) => new Promise(resolve => {
    pending.set(args[1], resolve);
  }));
  const first = context.openComposePanel({ chatId: 'first-chat' });
  const second = context.openComposePanel({ chatId: 'second-chat' });
  pending.get('second-chat')(true);
  assert.equal(await second, true);
  pending.get('first-chat')(true);
  assert.equal(await first, false);
  assert.deepEqual(calls.toasts, []);
});
