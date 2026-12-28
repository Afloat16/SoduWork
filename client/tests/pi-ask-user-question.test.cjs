'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { create } = require('../e2e/fixtures/resumed-pi.cjs');
const policy = require('../main/access-control/policy');
const tool = require('../main/pi-session/ask-user-question.cjs');
const { answerHandler } = require('../main/access-control/ipc');
const question = { tool: 'AskUserQuestion', args: { questions: [
  { header: '格式', question: '使用哪种格式？', options: [{ label: 'HTML' },
    { label: '纯文本', value: 'text', description: '不包含样式' }], multiSelect: false },
  { key: 'note', type: 'textarea', label: '说明', required: false },
  { key: 'repeat', type: 'number', label: '次数' }, { key: 'share', type: 'boolean', label: '共享' },
] } };
const values = { q1: 'text', note: '简洁', repeat: 0, share: false };
const interactive = { interactiveQuestions: true };
async function fixture(t, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-question-'));
  const f = await create(root);
  t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const h = await f.open({ resumePath: '', ...(mode && { accessPolicy: policy.create(mode, f.cwd) }) });
  h.attachedWindow = { webContents: {} };
  const handler = answerHandler(new Map([[h.ref, h]]));
  const answer = value => handler({ sender: h.attachedWindow.webContents }, h.ref, value);
  const wait = async () => {
    for (let i = 0; i < 300; i++) {
      const snapshot = h.snapshot();
      if (snapshot.pendingUi) return snapshot.pendingUi;
      await delay(10);
    }
    throw Error('No question received. ' + JSON.stringify({ status: h.status(), requestCount: f.requests.length,
      tools: f.requests[0]?.tools?.map(row => row.function?.name), tool: h.snapshot().tools?.at(-1) }));
  };
  return { f, h, answer, wait };
}

for (const mode of ['standard', 'readonly', 'full', undefined]) {
  test('Pi sends typed answers back to the model without a permission grant in ' + (mode || 'legacy') + ' mode', async t => {
    const { f, h, wait, answer } = await fixture(t, mode);
    f.reply((body, count) => count === 1 ? question : { text: '处理完成。' });
    const turn = h.submit('询问输出偏好', [], interactive);
    const request = await wait();
    assert.equal(request.method, 'askUserQuestion');
    assert.equal(request.title, '格式');
    assert.equal(request.questions[0].options[1].description, '不包含样式');
    assert.equal(h.snapshot().status, 'waiting-user');
    assert.deepEqual(h.snapshot().pendingPermissions || [], []);
    const reply = { method: request.method, requestId: request.requestId, values };
    assert.equal((await answer({ ...reply, requestId: 'wrong' })).ok, false);
    assert.equal((await answer({ ...reply, values: { ...values, q1: '纯文本' } })).ok, false);
    assert.equal((await answer({ ...reply, values: { ...values, repeat: '0' } })).ok, false);
    assert.equal((await answer({ requestId: request.requestId, decision: 'once' })).ok, false);
    assert.equal(h.snapshot().pendingUi.requestId, request.requestId);
    assert.equal((await answer(reply)).ok, true);
    assert.equal((await answer(reply)).ok, false);
    const result = await turn.completion;
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(JSON.parse(f.requests[1].messages.at(-1).content), { values });
    assert.ok(!h.snapshot().pendingUi);
  });
}

test('Pi cancels only the current question and cannot use an answer as an approval', async t => {
  const { f, h, wait, answer } = await fixture(t, 'standard');
  f.reply((body, count) => count === 1 ? question : count === 2
    ? { tool: 'write', args: { path: path.join(f.cwd, '..', 'outside.txt'), content: 'fixture' } }
    : { text: '已取消。' });
  const turn = h.submit('请确认格式。', [], interactive);
  const request = await wait();
  const reply = { method: request.method, requestId: request.requestId, cancelled: true };
  assert.equal((await answer(reply)).ok, true);
  const permission = await wait();
  assert.equal(permission.method, 'permission');
  assert.deepEqual(JSON.parse(f.requests[1].messages.at(-1).content), { cancelled: true });
  assert.equal((await answer({ ...reply, requestId: permission.requestId, decision: 'once',
    policyRevision: permission.policyRevision })).ok, false);
  assert.equal(h.snapshot().pendingPermissions[0].requestId, permission.requestId);
  assert.equal((await answer({ requestId: permission.requestId, policyRevision: permission.policyRevision, decision: 'deny' })).ok, true);
  await turn.completion;
  assert.equal(fs.existsSync(path.join(f.cwd, '..', 'outside.txt')), false);
});

test('only an admitted interactive chat can expose the tool, including after a previous question', async t => {
  const { f, h, wait, answer } = await fixture(t, 'standard');
  f.reply((body, count) => count === 1 ? question : { text: '完成。' });
  const first = h.submit('显示问题', [], interactive);
  const request = await wait();
  await answer({ method: request.method, requestId: request.requestId, values });
  await first.completion;
  for (const options of [{}, { ...interactive, source: 'automation' }, { ...interactive, taskId: 'task' }]) {
    const result = await h.submit('检查可用工具', [], options).completion;
    assert.equal(result.ok, true, result.reason);
    assert.ok(!f.requests.at(-1).tools?.some(item => item.function.name === tool.name));
    assert.ok(!h.snapshot().pendingUi);
  }
});

test('changing access resets the live question and stale answers cannot resolve the next one', async t => {
  const { f, h, wait, answer } = await fixture(t, 'standard');
  f.reply((body, count) => count % 2 ? question : { text: '完成。' });
  const first = h.submit('询问格式', [], interactive);
  const current = await wait();
  const prior = h.snapshot().accessPolicy;
  const changed = await h.setAccessPolicy(policy.next('full', f.cwd, prior, prior.revision), prior.revision);
  assert.equal(changed.ok, true, changed.reason);
  await first.completion;
  assert.deepEqual(JSON.parse(f.requests[1].messages.at(-1).content), { cancelled: true });
  const next = h.submit('重新询问', [], interactive);
  const other = await wait();
  assert.notEqual(current.requestId, other.requestId);
  assert.equal((await answer({ method: current.method, requestId: current.requestId, values })).ok, false);
  assert.equal(h.snapshot().pendingUi.requestId, other.requestId);
  await h.cancel();
  await next.completion;
  assert.equal((await answer({ method: other.method, requestId: other.requestId, values })).ok, false);
  assert.ok(!h.snapshot().pendingUi);
});

function local(timeout) {
  const ctx = { inFlight: true, handle: {}, liveAccess: { changing: () => false }, accessChanges: { pending: () => false },
    acc: require('../main/pi-session/event-stream').create(), _emit() {} };
  const dialog = tool.create(ctx, timeout);
  const wrapper = { ...dialog.definition, execute: (...args) => dialog.definition.execute(...args) };
  const session = ctx.piSession = { agent: { state: { tools: [wrapper] }, beforeToolCall: async () => undefined },
    getActiveToolNames: () => [tool.name], setActiveToolsByName() {}, getToolDefinition: () => dialog.definition };
  dialog.prepare(true);
  return { ctx, dialog, wrapper, session };
}

test('a same-name extension or substituted executable still needs the normal Pi approval', async t => {
  const { wrapper, session, dialog } = local();
  const access = require('../main/access-control/pi').install(session, policy.create('standard', os.tmpdir()), os.tmpdir());
  t.after(() => { dialog.end(); access.broker.close(); });
  const call = toolWrapper => session.agent.beforeToolCall({ toolCall: { name: tool.name, id: 'q' },
    context: { tools: [toolWrapper] }, args: question.args });
  assert.equal(await call(wrapper), undefined);
  for (const replacement of [{ ...wrapper }, wrapper]) {
    if (replacement === wrapper) session.getToolDefinition = () => ({ ...dialog.definition });
    const check = call(replacement);
    await delay(0);
    const [pending] = access.broker.pending();
    assert.equal(pending.method, 'permission');
    access.broker.cancel();
    assert.equal((await check).block, true);
    access.broker.beginTurn();
  }
});

test('expiry, abort and end-of-turn release the waiting tool and invalidate its request', async () => {
  for (const source of ['timeout', 'abort', 'end']) {
    const { ctx, dialog } = local(source === 'timeout' ? 20 : 5000);
    const abort = new AbortController();
    const reply = dialog.definition.execute('q', question.args, abort.signal);
    const { method, requestId } = ctx.acc.state.pendingUi;
    if (source === 'abort') abort.abort();
    if (source === 'end') dialog.end();
    if (source === 'timeout') await delay(30);
    assert.deepEqual((await reply).details, { cancelled: true });
    assert.equal(ctx.acc.state.pendingUi, null);
    assert.equal(dialog.answer({ method, requestId, values }).ok, false);
    dialog.end();
  }
});

test('desktop IPC grants question eligibility and releasing the active view cancels only Pi questions', async t => {
  const { fixture: appFixture } = require('./fixture/conversation-send-auth.cjs');
  const f = await appFixture(t, require('../main/agent-runtime/runtime-catalog').runtime('pi'));
  const opened = await f.openInstalled({ adapterId: 'pi', cwd: f.root });
  assert.equal(opened.ok, true, opened.reason);
  const h = f.bridge.get(opened.ref);
  await f.send(h, '输出一份摘要', f.event);
  assert.equal(f.piSubmissions.at(-1).options.interactiveQuestions, true);
  await f.send(h, '普通消息', { ...f.event, senderFrame: {} }, interactive);
  assert.ok(!f.piSubmissions.at(-1).options.interactiveQuestions, 'the renderer cannot opt in an untrusted send');
  const requestId = 'ask-user:fixture', method = 'askUserQuestion', cancelled = [];
  const snapshot = h.snapshot.bind(h);
  h.snapshot = () => ({ ...snapshot(), pendingUi: { method, requestId } });
  h.status = () => 'waiting-user';
  h.answerUi = value => { cancelled.push(value); return { ok: true }; };
  const result = await f.handlers.get('pi-session-release')(f.event, h.ref);
  assert.equal(result.kept, true);
  assert.deepEqual(cancelled, [{ method, requestId, cancelled: true }]);
});

test('a late Pi question cannot suspend a detached view or cancel an unrelated permission', async t => {
  const { fixture: appFixture } = require('./fixture/conversation-send-auth.cjs');
  const f = await appFixture(t, require('../main/agent-runtime/runtime-catalog').runtime('pi'));
  const open = f.engine.open;
  let pendingUi;
  f.engine.open = async options => {
    const result = await open(options);
    const native = result.session, snapshot = native.snapshot;
    native.snapshot = () => ({ ...snapshot(), pendingUi });
    native.status = () => pendingUi ? 'waiting-user' : 'streaming';
    return result;
  };
  const opened = await f.openInstalled({ adapterId: 'pi', cwd: f.root });
  assert.equal(opened.ok, true, opened.reason);
  const h = f.bridge.get(opened.ref), cancelled = [];
  h.answerUi = value => { cancelled.push(value); return { ok: true }; };
  const released = await f.handlers.get('pi-session-release')(f.event, h.ref);
  assert.equal(released.active, true);
  assert.equal(h.detached, true);
  pendingUi = { method: 'permission', requestId: 'permission:fixture' };
  f.emit(h, 'ui');
  pendingUi = { method: 'askUserQuestion', requestId: 'ask-user:late' };
  f.emit(h, 'ui');
  f.emit(h, 'ui');
  assert.deepEqual(cancelled, [{ ...pendingUi, cancelled: true }]);
});

test('Pi preserves the original language and accepts a written reply only for an explicit allowCustom selection', async t => {
  const { f, h, wait, answer } = await fixture(t, 'standard');
  const item = { key: 'style', question: 'どの形式で書きますか？', type: 'select',
    options: [{ value: 'memo', label: 'メモ' }, { value: 'mail', label: 'メール' }], allowCustom: true };
  f.reply((body, count) => count === 1 ? { tool: tool.name, args: { questions: [item] } } : { text: '了解しました。' });
  const turn = h.submit('形式を選びたいです', [], interactive);
  const request = await wait();
  assert.equal(request.title, '');
  assert.equal(request.questions[0].label, item.question);
  assert.deepEqual(request.questions[0].options, item.options);
  assert.equal(request.questions[0].allowCustom, true);
  const submit = style => answer({ method: request.method, requestId: request.requestId, values: { style } });
  for (const invalid of [false, 42, {}, '  ', 'x'.repeat(5001), 'password=synthetic-only']) {
    assert.equal((await submit(invalid)).ok, false);
  }
  const custom = '短いスライドにしてください';
  assert.equal((await submit(custom)).ok, true);
  assert.equal((await turn.completion).ok, true);
  assert.deepEqual(JSON.parse(f.requests[1].messages.at(-1).content), { values: { style: custom } });
});
