'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function fixture(decision = 'full') {
  const window = { screenX: 10, screenY: 20, setTimeout, clearTimeout }, context = { window };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/access-controls.js'), 'utf8'), context);
  const error = { hidden: true, classList: { toggle() {} } };
  const card = { dataset: { permissionRef: 'chat-a' }, isConnected: true, hidden: false,
    setAttribute() {}, querySelector: () => error, querySelectorAll: () => [button] };
  const button = { dataset: { uiValue: decision, permissionRequest: 'request-a', permissionRevision: '2', accessRevision: '3' },
    disabled: false, closest: () => card, getBoundingClientRect: () => ({ left: 5, top: 8, width: 60, height: 30 }) };
  return { window, controls: window.AccessControls, button, card, error };
}
test('tool approval offers only scopes supported by the pending request', () => {
  const f = fixture(), request = { requestId: 'command-a', policyRevision: 2,
    action: 'command.execute', tool: 'bash', arguments: { command: 'echo sample' } };
  const choices = extra => [...f.controls.render({ ...request, ...extra }, String, { ref: 'chat-a', fullRevision: 3 })
    .matchAll(/data-ui-value="([^"]+)"/g)].map(row => row[1]);
  assert.deepEqual(choices({ allowSession: true }), ['deny', 'once', 'session']);
  const pi = { ...request, agent: 'pi', allowSession: true };
  assert.match(f.controls.render(pi, String), /完整命令/);
  assert.doesNotMatch(f.controls.render({ ...pi, allowSession: false }, String), /完整命令/);
  for (const detail of [{}, { allowSession: false }, { allowSession: true, sessionScope: { kind: 'unknown' } },
    { allowSession: true, arguments: { inputIncomplete: true } }]) assert.deepEqual(choices(detail), ['deny', 'once']);
});
test('file approval shows the source once and keeps the grant fingerprint inside details', () => {
  const f = fixture(), request = { requestId: 'read-a', policyRevision: 2, action: 'native.tool', kind: 'read',
    agent: 'qwen', tool: 'qwen', arguments: { file_path: 'docs/intro.md', apiKey: 'not-public' },
    allowSession: true, grantDigest: 'd1295ae1' + '0'.repeat(56) };
  const html = f.controls.render(request, String);
  assert.equal(html.match(/qwen/g)?.length, 1);
  assert.match(html, /class="access-target"[^>]*>docs\/intro\.md<\/code>/);
  assert.match(html, /<details>[\s\S]*授权指纹[\s\S]*d1295ae1[\s\S]*<\/details>/);
  assert.doesNotMatch(html.replace(/<details>[\s\S]*?<\/details>/, ''), /d1295ae1|授权指纹/);
  assert.doesNotMatch(html, /not-public|#d1295ae1|本会话允许仅记住/);
  for (const extra of [{ grantDigest: 'd1295ae1' }, { allowSession: false }, { reviewable: false }]) {
    assert.doesNotMatch(f.controls.render({ ...request, ...extra }, String), /授权指纹|d1295ae1/);
  }
});
test('session approval answers the pending request without changing session mode', async () => {
  const f = fixture('session'), replies = [];
  const api = { answerUi: async (ref, reply) => { replies.push({ ref, ...reply }); return { ok: true }; } };
  assert.equal((await f.controls.answer(f.button, api, 'chat-b')).ok, false);
  assert.equal((await f.controls.answer(f.button, api, 'chat-a')).ok, true);
  assert.deepEqual(replies, [{ ref: 'chat-a', requestId: 'request-a', policyRevision: 2, decision: 'session' }]);
  assert.equal(f.card.hidden, true);
});
test('obsolete full-mode action cannot escalate or settle a pending request', async () => {
  const f = fixture('full');
  assert.equal((await f.controls.answer(f.button, {}, 'chat-a')).ok, false);
  assert.equal(f.card.hidden, false); assert.equal(f.button.disabled, false);
});
test('approval calls that never settle time out and restore all choices', async () => {
  for (const decision of ['deny', 'once', 'session']) {
    const api = { answerUi: () => new Promise(() => {}) };
    const f = fixture(decision);
    const result = await f.controls.answer(f.button, api, 'chat-a', { timeoutMs: 10 });
    assert.equal(result.ok, false);
    assert.equal(f.card.hidden, false);
    assert.equal(f.button.disabled, false);
    assert.equal(f.card.dataset.answerPending, 'false');
    assert.equal(f.error.hidden, false);
    assert.equal(f.error.textContent, '权限确认超时，请重试');
  }
});
test('allow once still sends the exact pending request and does not change session permissions', async () => {
  const f = fixture('once'); let received;
  await f.controls.answer(f.button, { answerUi: async (ref, reply) => { received = { ref, ...reply }; return { ok: true }; },
    setAccessMode() { assert.fail('ordinary reply must not escalate'); } }, 'chat-a');
  assert.equal(received.ref, 'chat-a'); assert.equal(received.decision, 'once');
  assert.equal(received.requestId, 'request-a'); assert.equal(received.policyRevision, 2);
});

test('questions present each opaque choice and cancellation without permission grants', () => {
  const { controls } = fixture();
  const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const request = { requestId: 'question-a', policyRevision: 2, action: 'native.question', title: 'Pick <one>',
    options: [{ optionId: 'q0_first', name: 'First', kind: 'allow_once' },
      { optionId: 'q0_"second', name: '<Second>', kind: 'allow_once' }, { optionId: 'skip', name: 'Skip', kind: 'reject_once' }] };
  const html = controls.render(request, escape, { ref: 'chat-a', fullRevision: 3 });
  assert.match(html, /class="access-request access-question ask-panel"/);
  assert.deepEqual([...html.matchAll(/class="ask-option-key" aria-hidden="true">(\d+)/g)].map(row => row[1]), ['1', '2', '3']);
  assert.equal(html.match(/class="ask-option-arrow" aria-hidden="true"/g)?.length, 3);
  assert.match(html, /class="ask-option-label" data-user-content>&lt;Second>/);
  assert.doesNotMatch(html, /<input|<textarea|data-ask-action|data-ask-option/);
  assert.match(html, /Pick &lt;one>/); assert.match(html, /&lt;Second>/);
  assert.match(html, /data-permission-option="q0_&quot;second"/);
  assert.deepEqual([...html.matchAll(/data-ui-value="([^"]+)"/g)].map(row => row[1]), ['answer', 'answer', 'answer', 'deny']);
  assert.doesNotMatch(html, /data-ui-value="(?:once|session|full)"|始终允许|允许一次/);
  for (const options of [[], [request.options[0], request.options[0]], Array(65).fill(request.options[0]), [{ optionId: 'x', name: 'Bad', kind: 'allow_always' }]]) {
    assert.doesNotMatch(controls.render({ ...request, options }, escape), /data-ui-value="answer"/);
  }
});

test('question selection preserves the chosen ID and cancellation sends no choice', async () => {
  for (const decision of ['answer', 'deny']) {
    const f = fixture(decision), replies = [];
    f.button.dataset.permissionOption = 'q0_"second';
    const api = { answerUi: async (ref, reply) => { replies.push({ ref, ...reply }); return { ok: true }; },
      setAccessMode() { assert.fail('answering a question cannot change access mode'); } };
    await f.controls.answer(f.button, api, 'chat-a');
    assert.deepEqual(replies, [{ ref: 'chat-a', requestId: 'request-a', policyRevision: 2, decision,
      ...(decision === 'answer' ? { optionId: 'q0_"second' } : {}) }]);
    assert.equal(f.card.hidden, true);
  }
  const f = fixture('answer'); f.button.dataset.permissionOption = 'second';
  await f.controls.answer(f.button, { answerUi: async () => ({ ok: false, reason: 'stale choice' }) }, 'chat-a');
  assert.equal(f.card.hidden, false); assert.equal(f.button.disabled, false); assert.equal(f.error.textContent, 'stale choice');
});

test('localized question attributes remain plain text so chat ownership survives HTML translation wrappers', () => {
  const f = fixture(), escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  f.window.SoduWorkI18n = { t: source => source === '请选择' ? 'Choose "one"' : source,
    html: source => '<span data-i18n="' + escape(source) + '">' + escape(source) + '</span>' };
  const html = f.controls.render({ requestId: 'question-a', policyRevision: 2, action: 'native.question', title: 'Pick one',
    options: [{ optionId: 'second', name: 'Second', kind: 'allow_once' }] }, escape, { ref: 'chat-a' });
  const opening = html.slice(0, html.indexOf('>') + 1);
  assert.match(opening, /aria-label="Choose &quot;one&quot;" data-permission-ref="chat-a">$/);
  assert.match(html, /role="group" aria-label="Choose &quot;one&quot;">/);
  assert.match(html, /<span data-user-content>Pick one<\/span>/);
  assert.match(html, /<span data-i18n="取消">/);
  assert.doesNotMatch(html, /<span data-i18n="请选择">/);
  assert.doesNotMatch(opening, /<span/);
});

test('native questions show localized answer errors and keep choices available for retry', async () => {
  const f = fixture('answer');
  f.card.classList = { contains: cls => cls === 'access-question' };
  f.window.SoduWorkI18n = { t: key => ({ '提交回答失败，请重试': 'Answer failed', '提交回答超时，请重试': 'Answer timed out' })[key] };
  for (const [answerUi, expected] of [[async () => ({ ok: false }), 'Answer failed'],
    [() => new Promise(() => {}), 'Answer timed out']]) {
    await f.controls.answer(f.button, { answerUi }, 'chat-a', { timeoutMs: 10 });
    assert.equal(f.error.textContent, expected);
    assert.equal(f.error.hidden, false);
    assert.equal(f.button.disabled, false);
  }
});

test('native keyboard navigation marks exactly one choice until the pointer moves', () => {
  const events = {}, group = { dataset: {} };
  const count = { dataset: {}, setAttribute() {} };
  const layer = { addEventListener(key, fn) { events[key] = fn; }, querySelector: () => count, remove() {} };
  const dock = { dataset: {}, appendChild() {}, setAttribute() {}, removeAttribute() {} };
  const root = { querySelector: selector => selector === '.nchat' ? null : dock,
    querySelectorAll: () => [], addEventListener() {} };
  const window = { addEventListener() {} };
  const document = { createElement: () => layer };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/access-controls.js'), 'utf8'),
    { window, document, AbortController, queueMicrotask() {} });
  const options = ['first', 'second', 'third'].map(name => ({ name, optionId: name, kind: 'allow_once' }));
  const panel = { dataset: {}, querySelectorAll: () => buttons };
  const buttons = options.map(() => ({ parentNode: group, focus() { document.activeElement = this; },
    closest: selector => selector === '.access-question-options' ? group : panel }));
  window.AccessControls.sync(root, 'chat-a', { pendingPermissions: [
    { requestId: 'acp', action: 'native.question', title: 'Pick one', policyRevision: 1, options },
  ] }, String);
  events.keydown({ key: 'ArrowDown', target: buttons[0], preventDefault() {} });
  assert.equal(document.activeElement, buttons[1]);
  assert.deepEqual(buttons.map(button => button.tabIndex), [-1, 0, -1]);
  assert.equal(group.dataset.keyboard, '');
  events.pointermove({ target: buttons[2] });
  assert.equal(group.dataset.keyboard, undefined);
  window.AccessControls.destroy(root);
});
