'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../components/client-auth/email-auth.js'), 'utf8');
const uiContext = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/client-auth/account-ui.js'), 'utf8'), uiContext);

function element(dataset = {}) {
  const listeners = new Map(), classes = new Set(), attributes = new Map();
  const node = { dataset, value: '', textContent: '', className: '', hidden: false, disabled: false, checked: false,
    focus() { node.focused = true; },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    removeAttribute(name) { attributes.delete(name); },
    appendChild() {}, addEventListener(name, callback) { listeners.set(name, [...(listeners.get(name) || []), callback]); },
    fire(name) { return (listeners.get(name) || []).map(callback => callback({ preventDefault() {} })).at(-1); },
    classList: { add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name) || node.className.split(' ').includes(name); } } };
  return node;
}
function view() {
  let now = 1000, timerId = 0, hub = 'http://fixture.invalid', clientId = 'device-a', user = null;
  const timers = new Map();
  const addTimer = (callback, delay, interval = false) => {
    const id = ++timerId; timers.set(id, { callback, at: now + delay, delay, interval }); return id;
  };
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  async function advance(milliseconds) {
    const end = now + milliseconds;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next; now = timer.at;
      if (timer.interval) timer.at += timer.delay; else timers.delete(id);
      timer.callback(); await flush();
    }
    now = end; await flush();
  }
  const nodes = new Map(), modes = ['password', 'register', 'resetPassword'].map(authMode => element({ authMode }));
  const gate = element();
  gate.querySelector = selector => {
    const mode = /^\[data-auth-mode="(.*)"\]$/.exec(selector);
    if (selector === '.ac-auth-back') return modes[0];
    if (mode) return modes.find(row => row.dataset.authMode === mode[1]);
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector);
  };
  gate.querySelectorAll = selector => selector === '[data-auth-mode]' ? modes : [];
  const form = gate.querySelector('form'), submit = gate.querySelector('[type="submit"]');
  form.querySelectorAll = () => [...nodes.values()]; submit.querySelector = () => gate.querySelector('submit-label');
  const localeListeners = new Map();
  const calls = [], successes = [], window = { AccountUI: { ...uiContext.window.AccountUI, bindPassword() {}, legal() {} } };
  window.addEventListener = (type, listener) => {
    if (!localeListeners.has(type)) localeListeners.set(type, new Set());
    localeListeners.get(type).add(listener);
  };
  window.removeEventListener = (type, listener) => localeListeners.get(type)?.delete(listener);
  window.dispatchEvent = event => { for (const listener of localeListeners.get(event.type) || []) listener(event); };
  const localeContext = { window, globalThis: window, console, localStorage: { getItem: () => 'zh-CN' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } } };
  const localeDir = path.join(__dirname, '../core/locales');
  for (const file of JSON.parse(fs.readFileSync(path.join(localeDir, 'manifest.json'), 'utf8')))
    vm.runInNewContext(fs.readFileSync(path.join(localeDir, file), 'utf8'), localeContext);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../core/i18n.js'), 'utf8'), localeContext);
  window.SoduWorkI18n.setLocale('zh-CN', { persist: false, broadcast: false });
  const api = { hubBase: () => hub, clientAuthSnapshot: () => ({ clientId, user }),
    async clientLogin(payload) { calls.push({ kind: 'legacy', payload }); return { ok: true, user: { id: 'test' } }; },
    async clientAccountAction(action, payload) { calls.push({ kind: action, payload }); return { ok: true, user: { id: 'test' } }; } };
  let retries = 0;
  const context = { window, document: { createElement: () => element() },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, delay) => addTimer(fn, delay), clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => addTimer(fn, delay, true), clearInterval: id => timers.delete(id) };
  vm.runInNewContext(source, context);
  const mounted = window.EmailAuth.mount(gate, { api: () => api, retry() { retries++; }, success(result) { successes.push(result); } });
  return { gate, mounted, calls, successes, api, window, context, advance, flush, timers, retries: () => retries,
    setLocale(locale) { window.SoduWorkI18n.setLocale(locale, { persist: false, broadcast: false }); },
    switchHub() { hub = 'http://second.invalid'; }, switchDevice() { clientId = 'device-b'; }, switchUser() { user = { id: 'second-user' }; },
    mode: name => modes.find(row => row.dataset.authMode === name).fire('click') };
}

test('login labels stay in one locale and repaint after a language change', () => {
  const f = view();
  f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true });
  f.setLocale('en-US');
  assert.equal(f.gate.querySelector('.ac-account-label').textContent, 'Account');
  assert.equal(f.gate.querySelector('.ac-password-label').textContent, 'Password');
  assert.equal(f.gate.querySelector('[data-password-toggle]').textContent, 'Show');
  assert.equal(f.gate.querySelector('.soduwork-auth-submit span').textContent, 'Sign in');
  f.setLocale('zh-CN');
  assert.equal(f.gate.querySelector('.ac-account-label').textContent, '账号');
  assert.equal(f.gate.querySelector('.ac-password-label').textContent, '密码');
  assert.equal(f.gate.querySelector('[data-password-toggle]').textContent, '显示');
});

test('registration and recovery explain password limits before and after invalid input', async () => {
  const f = view();
  f.mounted.setPolicy({ mailReady: true, passwordMinLength: 12 });
  for (const mode of ['register', 'resetPassword']) {
    f.mode(mode);
    for (const locale of ['zh-CN', 'en-US', 'ja-JP', 'ko-KR']) {
      f.setLocale(locale);
      const hint = f.gate.querySelector('#acPasswordRequirements');
      assert.equal(hint.hidden, false);
      assert.equal(f.mounted.passwordInput.getAttribute('aria-describedby'), 'acPasswordRequirements');
      assert.match(hint.textContent, /12.*128/);
      assert.doesNotMatch(hint.textContent, /\{min\}|\{max\}/);
    }
    f.mounted.accountInput.value = 'person@example.test';
    f.api.clientAccountAction = async () => ({ ok: true, challengeId: 'test', expiresIn: 300, retryAfter: 0 });
    await f.gate.querySelector('[data-send-code]').fire('click');
    f.gate.querySelector('#acEmailCode').value = '123456';
    f.mounted.passwordInput.value = 'short';
    await f.mounted.form.fire('submit');
    const error = f.gate.querySelector('#acPasswordError');
    assert.equal(error.hidden, false);
    assert.equal(f.mounted.passwordInput.getAttribute('aria-invalid'), 'true');
    assert.equal(error.textContent, f.gate.querySelector('#acPasswordRequirements').textContent);
    assert.equal(f.gate.querySelector('#acPasswordRequirements').hidden, true);
    assert.equal(f.mounted.passwordInput.getAttribute('aria-describedby'), 'acPasswordError');
    f.setLocale('en-US');
    assert.equal(error.textContent, 'Use 12 to 128 characters for your password.');
    await f.mounted.passwordInput.fire('input');
    assert.equal(f.gate.querySelector('#acPasswordRequirements').hidden, false);
    assert.equal(f.mounted.passwordInput.getAttribute('aria-describedby'), 'acPasswordRequirements');
    assert.equal(f.mounted.statusNode.textContent, '');
  }
  f.mode('password');
  assert.equal(f.gate.querySelector('#acPasswordRequirements').hidden, true);
  assert.equal(f.mounted.passwordInput.getAttribute('aria-describedby'), 'acPasswordError');
});

test('login starts with a generic account field while registration uses email verification', () => {
  const f = view();
  f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true });
  assert.equal(f.gate.querySelector('[data-auth-password]').hidden, false);
  assert.equal(f.gate.querySelector('[data-auth-code]').hidden, true);
  assert.equal(f.gate.querySelector('.ac-account-label').textContent, '账号');
  assert.equal(f.mounted.accountInput.type, 'text');
  f.mode('register');
  assert.equal(f.gate.querySelector('[data-auth-code]').hidden, false);
  assert.equal(f.gate.querySelector('.ac-account-label').textContent, '邮箱');
  assert.equal(f.mounted.accountInput.type, 'email');
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
});

test('sign-in validation points to the empty field and clears on edit', async () => {
  const f = view();
  const { form, accountInput, passwordInput, statusNode } = f.mounted;
  f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true });
  for (const [input, selector, message, value] of [
    [accountInput, '#acAccountError', '请输入有效的邮箱或账号。', 'employee'],
    [passwordInput, '#acPasswordError', '请输入密码。', 'test-only'],
  ]) {
    await form.fire('submit');
    const error = f.gate.querySelector(selector);
    assert.equal(error.textContent, message);
    assert.equal(error.hidden, false);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(input.focused, true);
    assert.equal(f.gate.querySelector('#acAccountErrorHint').hidden, true);
    assert.equal(statusNode.textContent, '');
    input.value = value;
    await input.fire('input');
    assert.equal(error.hidden, true);
    assert.equal(input.getAttribute('aria-invalid'), null);
  }
  f.mounted.dispose();
});

for (const account of ['person@example.test', 'legacy.employee']) {
  for (const [code, field, message] of [
    ['ACCOUNT_NOT_FOUND', 'account', '未找到该账号，请检查输入是否正确。'],
    ['PASSWORD_INCORRECT', 'password', '密码不正确，请重新输入。'],
  ]) test(`${account} sign-in shows ${code} at the matching field`, async () => {
    const f = view();
    f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true });
    f.mounted.accountInput.value = account;
    f.mounted.passwordInput.value = 'Wrong-password';
    f.mounted.passwordInput.type = 'text';
    const fail = async () => ({ ok: false, status: 401, code, error: 'Unlocalized server message' });
    f.api.clientAccountAction = fail; f.api.clientLogin = fail;
    await f.mounted.form.fire('submit');
    const input = field === 'account' ? f.mounted.accountInput : f.mounted.passwordInput;
    const error = f.gate.querySelector(field === 'account' ? '#acAccountError' : '#acPasswordError');
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, message);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(input.focused, true);
    assert.equal(input.disabled, false);
    assert.equal(f.mounted.accountInput.value, account);
    assert.equal(f.mounted.passwordInput.type, 'password');
    assert.equal(f.gate.querySelector('[data-password-toggle]').textContent, '显示');
    assert.equal(f.gate.querySelector('[data-password-toggle]').getAttribute('aria-pressed'), 'false');
    assert.equal(f.gate.querySelector('.soduwork-auth-status').textContent, '');
    assert.equal(f.gate.querySelector('#acAccountErrorHint').hidden, field !== 'account');
    assert.equal(f.gate.querySelector('.ac-auth-links').hidden, false);
    const translatedErrors = field === 'account' ? [
      'Account not found. Check that you entered it correctly.',
      'アカウントが見つかりません。入力内容を確認してください。',
      '계정을 찾을 수 없습니다. 입력한 계정이 올바른지 확인하세요.',
    ] : [
      'Incorrect password. Please try again.',
      'パスワードが正しくありません。もう一度入力してください。',
      '비밀번호가 올바르지 않습니다. 다시 입력하세요.',
    ];
    const translatedHints = [
      'If you already have an account, check that the server address is correct.',
      '登録済みの場合は、サーバーのアドレスが正しいか確認してください。',
      '이미 가입했다면 서버 주소가 올바른지 확인하세요.',
    ];
    for (const [index, locale] of ['en-US', 'ja-JP', 'ko-KR'].entries()) {
      f.setLocale(locale);
      assert.equal(error.textContent, translatedErrors[index]);
      if (field === 'account') assert.equal(f.gate.querySelector('#acAccountErrorHint').textContent, translatedHints[index]);
      assert.equal(f.mounted.accountInput.value, account);
    }
    f.setLocale('zh-CN');
    assert.equal(error.textContent, message);
    if (field === 'account') assert.equal(f.gate.querySelector('#acAccountErrorHint').textContent, '如果你已注册，请确认服务地址是否正确。');
    // Editing a password does not dismiss an error about the account itself.
    f.mounted.passwordInput.fire('input');
    assert.equal(error.hidden, field === 'password');
    input.fire('input');
    assert.equal(error.hidden, true);
    assert.equal(input.getAttribute('aria-invalid'), null);
    assert.equal(f.gate.querySelector('#acAccountErrorHint').hidden, true);
    f.mounted.dispose();
  });
}

test('missing account stays on sign-in and respects closed registration', async () => {
  const f = view(); f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: false });
  f.mounted.accountInput.value = 'missing@example.test'; f.mounted.passwordInput.value = 'Wrong-password';
  f.api.clientAccountAction = async () => ({ ok: false, code: 'ACCOUNT_NOT_FOUND' });
  await f.mounted.form.fire('submit');
  assert.equal(f.gate.querySelector('#acAccountError').hidden, false);
  assert.equal(f.gate.querySelector('[data-auth-mode="register"]').hidden, true);
  assert.equal(f.gate.querySelector('[data-auth-password]').hidden, false);
  f.mode('resetPassword');
  assert.equal(f.gate.querySelector('#acAccountError').hidden, true);
  assert.equal(f.mounted.accountInput.getAttribute('aria-invalid'), null);
});

test('non-credential sign-in failures keep form feedback and do not mark either field', async () => {
  for (const code of ['AUTH_RATE_LIMITED', 'ACCOUNT_DISABLED', 'ACCOUNT_OR_PASSWORD_INVALID', 'HUB_UNREACHABLE']) {
    const f = view(); f.mounted.setPolicy({ mailReady: true });
    f.mounted.accountInput.value = 'person@example.test'; f.mounted.passwordInput.value = 'Wrong-password';
    f.api.clientAccountAction = async () => ({ ok: false, code, error: 'Existing failure message' });
    await f.mounted.form.fire('submit');
    assert.equal(f.gate.querySelector('.soduwork-auth-status').textContent, 'Existing failure message');
    assert.equal(f.mounted.accountInput.getAttribute('aria-invalid'), null);
    assert.equal(f.mounted.passwordInput.getAttribute('aria-invalid'), null);
    assert.equal(f.gate.querySelector('#acAccountError').hidden, true);
    assert.equal(f.gate.querySelector('#acPasswordError').hidden, true);
  }
});

for (const change of ['switchHub', 'switchDevice', 'switchUser']) {
  test(`a failed login in an abandoned ${change} scope clears only its own form lock`, async () => {
    const f = view();
    let reject;
    f.api.clientLogin = () => new Promise((_, done) => { reject = done; });
    f.mounted.accountInput.value = 'fixture-user';
    f.mounted.passwordInput.value = 'fixture-only';
    f.mounted.passwordInput.type = 'text';
    const pending = f.mounted.form.fire('submit');
    assert.equal(f.mounted.submitButton.disabled, true);
    f[change]();
    reject(Object.assign(Error('Late private response'), { code: 'STALE_TASK_SCOPE' }));
    await pending;
    assert.equal(f.mounted.submitButton.disabled, false);
    assert.equal(f.mounted.submitButton.classList.contains('is-busy'), false);
    assert.equal(f.mounted.passwordInput.value, '');
    assert.equal(f.mounted.passwordInput.type, 'password');
    assert.equal(f.mounted.statusNode.textContent, '');
    assert.equal(f.successes.length, 0);
  });
}

for (const outcome of ['success', 'failure']) {
  test(`superseded login ${outcome} cannot clear, unlock or complete a replacement form`, async () => {
    const f = view(), replies = [];
    f.api.clientLogin = () => new Promise(resolve => replies.push(resolve));
    f.mounted.accountInput.value = 'fixture-user';
    f.mounted.passwordInput.value = 'fixture-only-first';
    f.mounted.passwordInput.type = 'text';
    const old = f.mounted.form.fire('submit');
    f.mounted.invalidate();
    assert.equal(f.mounted.submitButton.disabled, false);
    assert.equal(f.mounted.passwordInput.value, '');
    assert.equal(f.mounted.passwordInput.type, 'password');
    f.mounted.passwordInput.value = 'fixture-only-next';
    f.mounted.passwordInput.type = 'text';
    const next = f.mounted.form.fire('submit');
    replies[0](outcome === 'success' ? { ok: true, user: { id: 'superseded' } } : { ok: false, error: 'Stale reply' });
    await old;
    assert.equal(f.mounted.submitButton.disabled, true);
    assert.equal(f.mounted.passwordInput.value, 'fixture-only-next');
    assert.equal(f.mounted.passwordInput.type, 'text');
    assert.equal(f.mounted.statusNode.textContent, '');
    assert.equal(f.successes.length, 0);
    replies[1]({ ok: false, code: 'PASSWORD_INCORRECT' });
    await next;
    assert.equal(f.mounted.submitButton.disabled, false);
    assert.equal(f.mounted.passwordInput.value, '');
    assert.equal(f.mounted.passwordInput.type, 'password');
    assert.equal(f.mounted.passwordInput.getAttribute('aria-invalid'), 'true');
  });
}

test('login transition failures have actionable feedback and leave credentials ready for re-entry', async () => {
  const f = view();
  f.mounted.accountInput.value = 'fixture-user';
  for (const [error, message] of [
    [{ code: 'AUTH_TRANSITION_PENDING', error: 'Internal state' }, '正在完成账号切换，请稍后重试登录。'],
    [{ code: 'STALE_AUTH_OPERATION', error: 'Internal state' }, '账号或服务已变化，请重新登录。'],
    [{ error: '账号或服务已变化，请重新打开这条对话' }, '账号或服务已变化，请重新登录。'],
  ]) {
    f.api.clientLogin = async () => ({ ok: false, ...error });
    f.mounted.passwordInput.value = 'fixture-only';
    await f.mounted.form.fire('submit');
    assert.equal(f.mounted.submitButton.disabled, false);
    assert.equal(f.mounted.accountInput.value, 'fixture-user');
    assert.equal(f.mounted.passwordInput.value, '');
    assert.equal(f.mounted.statusNode.textContent, message);
  }
});

test('old Hub policy explains version incompatibility and retains a password path', async () => {
  const f = view(); f.mounted.setBusy(true);
  f.mounted.setPolicy({ allowSelfRegistration: true, tokenLimit: 1000, passwordMinLength: 8 });
  f.mounted.setBusy(false);
  assert.equal(f.gate.querySelector('[data-auth-password]').hidden, false);
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, true);
  assert.match(f.gate.querySelector('[data-mail-message]').textContent, /服务版本不支持邮箱验证.*更新服务.*密码登录/);
  assert.doesNotMatch(f.gate.querySelector('[data-mail-message]').textContent, /管理员尚未/);
  f.mounted.accountInput.value = 'person@example.test'; f.mounted.passwordInput.value = 'fixture-only';
  await f.mounted.form.fire('submit');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].kind, 'legacy');
  assert.equal(f.calls[0].payload.account, 'person@example.test');
  assert.equal(f.mounted.passwordInput.value, '');
});

function bootView() {
  const f = view(); f.policyRequests = [];
  f.mounted.dispose();
  const query = f.gate.querySelector;
  f.gate.querySelector = selector => ['.soduwork-auth-connection', '.soduwork-auth-first summary'].includes(selector) ? null : query(selector);
  f.api.registerClient = () => new Promise((resolve, reject) => { f.finishEnrollment = resolve; f.failEnrollment = reject; });
  f.api.clientAuthMe = async () => ({});
  f.api.clientAuthPolicy = () => new Promise((resolve, reject) => f.policyRequests.push({ resolve, reject }));
  f.window.SoduWorkAPI = f.api;
  const body = element(); body.appendChild = () => {};
  const listeners = new Map();
  let created = 0;
  const document = { readyState: 'loading', documentElement: element(), body,
    createElement: () => { created++; const next = created === 1 ? f.gate : element(); if (created === 2) f.restoringNode = next; if (created === 4) f.restoringMessage = next; return next; },
    querySelectorAll: () => [], addEventListener(name, listener) { listeners.set(name, listener); },
    getElementById() { return null; } };
  const authSource = fs.readFileSync(path.join(__dirname, '../components/client-auth/client-auth.js'), 'utf8')
    .replace('global.ClientAuth = {', 'global.ClientAuth = { bootForTest: boot, loadPolicyForTest: loadPolicy, connectForTest: switchConnection,');
  vm.runInNewContext(authSource, { ...f.context, document, Intl });
  f.document = document;
  f.init = () => listeners.get('DOMContentLoaded')();
  return f;
}

test('idle workspace leaves the avatar alone and repaints immediately on profile updates and remount', async () => {
  const f = bootView(), paints = [];
  const avatar = { set textContent(value) { paints.push(value); } };
  f.document.querySelectorAll = selector => selector === '[data-soduwork-user-initial]' ? [avatar] : [];
  f.init();
  f.finishEnrollment({ ok: true, user: { id: 'fixture', displayName: 'Alice' } });
  await f.flush();
  assert.deepEqual(paints, ['A']);
  await f.advance(16000);
  assert.deepEqual(paints, ['A']);
  f.window.dispatchEvent({ type: 'soduwork-profile-updated', detail: { id: 'fixture', displayName: 'Bob' } });
  assert.deepEqual(paints, ['A', 'B']);
  f.window.ClientAuth.renderIdentity();
  assert.deepEqual(paints, ['A', 'B', 'B']);
});

test('initial restoration keeps the authentication boundary until a verified active result', async () => {
  const f = bootView(), startup = f.window.ClientAuth.bootForTest();
  assert.equal(f.gate.getAttribute('aria-labelledby'), 'soduWorkAuthRestoringTitle');
  assert.equal(f.restoringNode.hidden, false);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), true);
  assert.equal(f.mounted.submitButton.disabled, true);
  f.finishEnrollment({ ok: true, user: { id: 'restored-user' } }); await startup;
  assert.equal(f.gate.hidden, true);
  assert.equal(f.restoringNode.hidden, true);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), false);
  assert.equal(f.window.ClientAuth.snapshot().user.id, 'restored-user');
});

test('pending enrollment reveals sign-in without exposing private content', async () => {
  const f = bootView(), startup = f.window.ClientAuth.bootForTest();
  f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
  assert.equal(f.gate.hidden, false);
  assert.equal(f.restoringNode.hidden, true);
  assert.equal(f.gate.getAttribute('aria-labelledby'), 'soduWorkAuthTitle');
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), true);
  assert.equal(f.mounted.submitButton.disabled, false);
});

test('login keeps the service tools but does not render extra sign-in options', async () => {
  const f = bootView();
  f.init(); f.finishEnrollment({ ok: true, activationRequired: true }); await f.flush();
  assert.doesNotMatch(f.gate.innerHTML, /soduWorkAutoLogin|soduWorkRememberAccount|ac-auth-language|ac-auth-story/);
  assert.match(f.gate.innerHTML, /popovertarget="acAuthService"/);
  assert.match(f.gate.innerHTML, /id="acAuthService" class="ac-service-menu" popover/);
  assert.match(f.gate.innerHTML, /data-edit-hub/);
  assert.match(f.gate.innerHTML, /class="soduwork-auth-retry"/);
  assert.doesNotMatch(f.gate.innerHTML, /data-copy-device-pairing/);
  for (const field of ['terms', 'privacy']) assert.ok(f.gate.innerHTML.includes('data-legal="' + field + '"'));
});

test('password sign-in leaves previous device preferences untouched on both account routes', async () => {
  for (const [account, method] of [['employee', 'legacy'], ['person@example.test', 'password']]) {
    const f = view();
    f.mounted.setPolicy({ mailReady: true });
    f.mode('resetPassword');
    f.mode('password');
    f.mounted.accountInput.value = account;
    f.mounted.passwordInput.value = 'fixture-password';
    await f.mounted.form.fire('submit');
    assert.equal(f.calls[0].kind, method);
    assert.equal(f.calls[0].payload.rememberAccount, undefined);
    assert.equal(f.calls[0].payload.autoLogin, undefined);
    f.mounted.dispose();
  }
});

test('an active event may complete restoration before its bootstrap response', async () => {
  const f = bootView(); f.init();
  assert.equal(f.restoringNode.hidden, false);
  f.switchUser();
  f.window.dispatchEvent({ type: 'soduwork-device-auth', detail: { state: 'active', user: { id: 'second-user' } } });
  assert.equal(f.gate.hidden, true);
  assert.equal(f.restoringNode.hidden, true);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), false);
  f.finishEnrollment({ ok: true, user: { id: 'second-user' } }); await f.flush();
  assert.equal(f.gate.hidden, true);
  assert.equal(f.window.ClientAuth.snapshot().user.id, 'second-user');
});

test('neutral restoration uses the current locale without revealing the login form', () => {
  const f = bootView(); f.init();
  assert.equal(f.restoringMessage.textContent, '正在加载…');
  f.setLocale('en-US');
  assert.equal(f.restoringMessage.textContent, 'Loading…');
  assert.equal(f.restoringNode.hidden, false);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), true);
});

test('failed restoration reveals actionable login and retry still requires a verified identity', async () => {
  const f = bootView(), startup = f.window.ClientAuth.bootForTest();
  f.failEnrollment(Error('Connection refused')); await startup;
  assert.equal(f.restoringNode.hidden, true);
  assert.equal(f.gate.hidden, false);
  assert.equal(f.mounted.submitButton.disabled, false);
  assert.match(f.mounted.statusNode.textContent, /检查网络后重试/);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), true);
  const retry = f.window.ClientAuth.bootForTest();
  assert.equal(f.mounted.submitButton.disabled, true);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), true);
  f.finishEnrollment({ ok: true, user: { id: 'retry-user' } }); await retry;
  assert.equal(f.gate.hidden, true);
  assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), false);
});

test('remembered account is filled only after restored service enrollment completes', async () => {
  const f = bootView(), read = [];
  f.api.rememberedLoginAccount = () => { const hub = f.api.hubBase(); read.push(hub); return hub.includes('second') ? 'second-account' : 'first-account'; };
  const startup = f.window.ClientAuth.bootForTest();
  assert.deepEqual(read, []);
  f.switchHub(); f.finishEnrollment({ ok: true, activationRequired: true });
  await startup;
  assert.deepEqual(read, ['http://second.invalid']);
  assert.equal(f.mounted.accountInput.value, 'second-account');
  assert.equal(f.mounted.passwordInput.value, '');
});

test('the same service preserves account edits until sign-out, while changing services uses its own remembered account', async () => {
  const f = bootView();
  f.api.rememberedLoginAccount = () => f.api.hubBase().includes('second') ? 'second-account' : 'first-account';
  f.init(); f.finishEnrollment({ ok: true, activationRequired: true }); await f.flush();
  assert.equal(f.mounted.accountInput.value, 'first-account');
  f.mounted.accountInput.value = ''; f.mounted.accountInput.fire('input');
  f.window.dispatchEvent({ type: 'soduwork-client-auth-required', detail: { state: 'pending' } });
  assert.equal(f.mounted.accountInput.value, '', 'Empty is an intentional edit');
  f.mounted.accountInput.value = 'user-edit'; f.mounted.accountInput.fire('input');
  f.mounted.passwordInput.value = 'fixture-only';
  f.window.dispatchEvent({ type: 'soduwork-client-auth-required', detail: { state: 'pending', code: 'LOGOUT' } });
  assert.equal(f.mounted.accountInput.value, 'first-account');
  assert.equal(f.mounted.passwordInput.value, '');
  f.mounted.accountInput.value = 'old-hub-draft'; f.mounted.accountInput.fire('input');
  f.switchHub(); f.window.dispatchEvent({ type: 'soduwork-data-scope-changed' });
  assert.equal(f.mounted.accountInput.value, 'second-account');
  assert.equal(f.mounted.passwordInput.value, '');
});

test('scope invalidation does not unlock ongoing enrollment or service selection', async () => {
  const f = bootView();
  f.api.rememberedLoginAccount = () => f.api.hubBase().includes('second') ? 'second-account' : 'first-account';
  f.init();
  f.mounted.passwordInput.value = 'fixture-only';
  f.window.dispatchEvent({ type: 'soduwork-data-scope-changed' });
  assert.equal(f.mounted.submitButton.disabled, true);
  assert.equal(f.mounted.passwordInput.value, '');
  f.finishEnrollment({ ok: true, activationRequired: true }); await f.flush();
  assert.equal(f.mounted.submitButton.disabled, false);
  let fail;
  f.api.connectHub = () => new Promise((_, reject) => { fail = reject; });
  const connection = f.window.ClientAuth.connectForTest('development', 'http://second.invalid');
  f.switchHub(); f.window.dispatchEvent({ type: 'soduwork-data-scope-changed' });
  assert.equal(f.mounted.submitButton.disabled, true);
  assert.equal(f.mounted.accountInput.value, '', 'A pending service switch cannot display the old account');
  fail(Error('Connection did not finish')); await connection;
  assert.equal(f.mounted.submitButton.disabled, false);
  assert.equal(f.mounted.accountInput.value, 'second-account');
});

test('first device enrollment cannot strand the registration code button when mail policy returns later', async () => {
  const f = bootView();
  const startup = f.window.ClientAuth.bootForTest();
  f.switchDevice(); f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
  assert.equal(f.policyRequests.length, 1);
  f.policyRequests[0].resolve({ mailReady: true, allowSelfRegistration: true }); await f.flush();
  f.mode('register'); f.mounted.accountInput.value = 'new-user@example.test'; f.mounted.accountInput.fire('input');
  assert.equal(f.window.ClientAuth.snapshot().policy?.mailReady, true, 'current-device mail policy reaches the outer gate');
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false, 'registration remains actionable after bootstrap changes the device ID');
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
});

test('policy HTTP failure exposes recheck, repeated failure remains visible, and success restores the same draft', async () => {
  const f = bootView(), startup = f.window.ClientAuth.bootForTest();
  f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
  f.mode('register'); f.mounted.accountInput.value = 'draft@example.test';
  f.policyRequests[0].reject(Error('private HTTP response')); await f.flush();
  assert.equal(f.window.ClientAuth.snapshot().policy, null, 'a transport failure must not invent unsupported or disabled mail policy');
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, false);
  assert.match(f.gate.querySelector('[data-mail-message]').textContent, /无法读取邮件服务状态.*重新检查/);
  assert.doesNotMatch(f.gate.querySelector('[data-mail-message]').textContent, /private|管理员尚未|不支持邮箱/);
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, true);
  for (const success of [false, true]) {
    f.gate.querySelector('[data-recheck-policy]').fire('click');
    f.finishEnrollment({ ok: true, activationRequired: true }); await f.flush();
    const request = f.policyRequests.at(-1);
    if (success) request.resolve({ mailReady: true, allowSelfRegistration: true }); else request.reject(Error('still unavailable'));
    await f.flush();
    assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, success);
    assert.equal(f.gate.querySelector('[data-send-code]').disabled, !success);
    assert.equal(f.mounted.accountInput.value, 'draft@example.test');
    assert.doesNotMatch(f.mounted.statusNode.textContent, /正在安全恢复/);
  }
  assert.equal(f.policyRequests.length, 3);
  assert.equal(f.gate.querySelector('[data-mail-message]').textContent, '');
});

test('a transient public policy failure recovers the draft without user input or sending a code', async () => {
  const f = bootView();
  f.gate.contains = node => node === f.mounted.accountInput;
  const startup = f.window.ClientAuth.bootForTest();
  f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
  f.mode('register'); f.mounted.accountInput.value = 'draft@example.test';
  f.policyRequests[0].reject(new TypeError('network error')); await f.flush();
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, true);
  await f.advance(2000);
  assert.equal(f.policyRequests.length, 2);
  f.policyRequests[1].resolve({ mailReady: true, allowSelfRegistration: true }); await f.flush();
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
  assert.equal(f.mounted.accountInput.value, 'draft@example.test');
  assert.equal(f.calls.length, 0);
  await f.advance(60000);
  assert.equal(f.policyRequests.length, 2);
});

test('automatic retry stops after a permanent policy failure or a Hub change', async () => {
  for (const status of [403, 503]) {
    const f = bootView();
    f.gate.contains = () => true;
    const startup = f.window.ClientAuth.bootForTest();
    f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
    f.policyRequests[0].reject(Object.assign(new Error('unavailable'), { status })); await f.flush();
    if (status === 503) f.switchHub();
    await f.advance(60000);
    assert.equal(f.policyRequests.length, 1);
    assert.equal(f.calls.length, 0);
  }
});

test('failed policy recheck disables stale availability without losing the email draft', () => {
  const f = view(); f.mounted.setPolicy({ mailReady: true }); f.mode('resetPassword');
  f.mounted.accountInput.value = 'draft@example.test';
  f.mounted.setPolicyError();
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, true);
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, false);
  f.mounted.setPolicy({ mailReady: true });
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
  assert.equal(f.mounted.accountInput.value, 'draft@example.test');
});

for (const change of ['switchHub', 'switchDevice', 'switchUser']) test('late policy failure cannot mark a new identity unavailable after ' + change, async () => {
  const f = bootView(), startup = f.window.ClientAuth.bootForTest();
  f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
  f[change](); f.policyRequests[0].reject(Error('old failure')); await f.flush();
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
});

test('older failed policy request cannot replace a successful newer recheck', async () => {
  const f = bootView(), startup = f.window.ClientAuth.bootForTest();
  f.finishEnrollment({ ok: true, activationRequired: true }); await startup;
  f.mode('resetPassword');
  const newer = f.window.ClientAuth.loadPolicyForTest();
  f.policyRequests[1].resolve({ mailReady: true }); await newer;
  f.policyRequests[0].reject(Error('old failure')); await f.flush();
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
});

test('new Hub disabled mail names administrator configuration and preserves modern password endpoint', async () => {
  const f = view(); f.mounted.setPolicy({ allowSelfRegistration: true, mailReady: false });
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
  f.mode('resetPassword');
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, false);
  assert.match(f.gate.querySelector('[data-mail-message]').textContent, /管理员尚未配置或启用邮件服务/);
  f.mode('password');
  assert.doesNotMatch(f.gate.querySelector('[data-mail-message]').textContent, /服务版本/);
  f.mounted.accountInput.value = 'person@example.test'; f.mounted.passwordInput.value = 'fixture-only';
  await f.mounted.form.fire('submit');
  assert.equal(f.calls[0].kind, 'password');
});

test('explicit recheck uses the existing retry hook and an updated policy enables email without changing input', () => {
  const f = view(); f.mounted.setPolicy({ mailReady: false }); f.mode('resetPassword');
  f.mounted.accountInput.value = 'draft@example.test';
  f.gate.querySelector('[data-recheck-policy]').fire('click');
  assert.equal(f.retries(), 1);
  f.mounted.setBusy(true); f.gate.querySelector('[data-recheck-policy]').fire('click'); assert.equal(f.retries(), 1);
  f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true }); f.mounted.setBusy(false);
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
  assert.equal(f.mounted.accountInput.value, 'draft@example.test');
  f.mode('resetPassword'); assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
  assert.equal(f.gate.querySelector('[data-auth-code]').hidden, false);
});

test('available email policy does not manufacture an unavailable-service warning', () => {
  const f = view(); f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: false });
  assert.equal(f.gate.querySelector('[data-mail-availability]').hidden, true);
  assert.equal(f.gate.querySelector('[data-auth-mode="register"]').hidden, true);
});

test('registration consent survives identical policy refresh but never applies to changed required versions', () => {
  const f = view();
  const policy = { mailReady: true, requiredConsentVersions: { terms: 'v1', privacy: 'v1' } };
  f.mounted.setPolicy(policy); f.mode('register');
  const consent = f.gate.querySelector('#acConsent'); consent.checked = true;
  f.mounted.setPolicy({ ...policy }); assert.equal(consent.checked, true);
  f.mounted.setPolicy({ ...policy, requiredConsentVersions: { privacy: 'v1', terms: 'v1' } });
  assert.equal(consent.checked, true);
  f.mounted.setPolicy({ ...policy, requiredConsentVersions: { terms: 'v2', privacy: 'v1' } });
  assert.equal(consent.checked, false);
});

function deliveryView(statusReply, sentReply = {}) {
  const f = view(); f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true });
  f.mode('resetPassword');
  f.mounted.accountInput.value = 'person@example.test';
  f.api.clientAccountAction = async (action, payload) => {
    f.calls.push({ kind: action, payload });
    if (action === 'emailChallenge') return { ok: true, challengeId: 'challenge-1', expiresIn: 300,
      retryAfter: 60, queued: true, deliveryState: 'queued', ...sentReply };
    return typeof statusReply === 'function' ? statusReply() : statusReply;
  };
  f.send = () => f.gate.querySelector('[data-send-code]').fire('click');
  f.status = () => f.mounted.statusNode.textContent;
  f.polls = () => f.calls.filter(call => call.kind === 'emailChallengeStatus').length;
  return f;
}

test('registration and recovery leave the device sign-in preference unchanged', async () => {
  for (const mode of ['register', 'resetPassword']) {
    const f = deliveryView({ ok: true, user: { id: 'test' } });
    f.mounted.setPolicy({ mailReady: true, requiredConsentVersions: { terms: 'v1', privacy: 'v1' } });
    f.mode(mode);
    await f.send();
    assert.equal(f.calls[0].payload.autoLogin, undefined);
    f.gate.querySelector('#acEmailCode').value = '123456';
    f.mounted.passwordInput.value = f.gate.querySelector('#acConfirmPassword').value = 'fixture-password';
    f.gate.querySelector('#acConsent').checked = true;
    await f.mounted.form.fire('submit');
    const request = f.calls.at(-1);
    assert.equal(request.kind, mode);
    assert.equal(request.payload.rememberAccount, undefined);
    assert.equal(request.payload.autoLogin, undefined);
    f.mounted.dispose();
  }
});

for (const mode of ['register', 'resetPassword']) {
  test(mode + ' shows validation at the matching field and clears it on edit', async () => {
    const f = deliveryView(null, { deliveryState: 'sent' });
    f.mode(mode);
    const { accountInput, passwordInput, form } = f.mounted;
    const code = f.gate.querySelector('#acEmailCode');
    const confirm = f.gate.querySelector('#acConfirmPassword');
    const check = async (input, errorId, message, fixed) => {
      await form.fire('submit');
      const error = f.gate.querySelector(errorId);
      assert.equal(input.getAttribute('aria-invalid'), 'true');
      assert.equal(input.focused, true);
      assert.equal(error.hidden, false);
      assert.match(error.textContent, message);
      assert.equal(f.status(), '');
      input.value = fixed;
      await input.fire('input');
      assert.equal(error.hidden, true);
      assert.equal(input.getAttribute('aria-invalid'), null);
    };
    accountInput.value = '';
    await check(accountInput, '#acAccountError', /有效的邮箱地址/, 'person@example.test');
    await f.send();
    await check(code, '#acCodeError', /6 位验证码/, '123456');
    await check(passwordInput, '#acPasswordError', /请输入密码/, 'short');
    await check(passwordInput, '#acPasswordError', /8 至 128/, 'fixture-password');
    await check(confirm, '#acConfirmError', /不一致/, 'fixture-password');
    assert.deepEqual(f.calls.map(call => call.kind), ['emailChallenge']);
    f.mounted.dispose();
  });
}

test('invalid email never requests a code or changes to registration', async () => {
  const f = deliveryView(null);
  for (const value of ['', 'person', 'person@', 'person@example', 'person @example.test']) {
    f.mounted.accountInput.value = value;
    await f.send();
    assert.match(f.gate.querySelector('#acAccountError').textContent, /请输入有效的邮箱地址/);
    assert.equal(f.mounted.accountInput.getAttribute('aria-invalid'), 'true');
    assert.equal(f.gate.querySelector('[data-auth-consent]').hidden, true);
  }
  assert.equal(f.calls.length, 0);
  f.mounted.dispose();
});

test('password sign-in cannot send a verification code and registration starts with fresh proof', async () => {
  const f = deliveryView(null);
  f.mode('password');
  f.mounted.accountInput.value = ' New.Person@example.test ';
  f.gate.querySelector('#acEmailCode').value = '123456';
  f.gate.querySelector('#soduWorkAuthPassword').value = 'Previous-password';
  f.gate.querySelector('#acConsent').checked = true;
  assert.doesNotMatch(f.gate.innerHTML, /data-auth-mode="emailCode"/);
  assert.equal(f.gate.querySelector('[data-auth-code]').hidden, true);
  await f.send();
  assert.equal(f.calls.length, 0);
  f.mode('register');
  assert.equal(f.mounted.accountInput.value.trim(), 'New.Person@example.test');
  assert.equal(f.gate.querySelector('[data-auth-consent]').hidden, false);
  assert.equal(f.gate.querySelector('[data-auth-confirm]').hidden, false);
  assert.equal(f.gate.querySelector('#acConsent').checked, false);
  assert.equal(f.gate.querySelector('#acEmailCode').value, '');
  assert.equal(f.gate.querySelector('#soduWorkAuthPassword').value, '');
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
  await f.advance(120000);
  assert.equal(f.calls.length, 0, 'navigation must not automatically send a registration code');
  await f.mounted.form.fire('submit');
  assert.match(f.gate.querySelector('#acCodeError').textContent, /请先获取有效/);
  f.api.clientAccountAction = async (kind, payload) => {
    f.calls.push({kind, payload});
    return {ok: true, challengeId: 'registration-proof', expiresIn: 300, retryAfter: 60};
  };
  await f.send();
  assert.equal(f.calls[0].payload.purpose, 'register');
  assert.equal(f.calls[0].payload.email, 'New.Person@example.test');
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, true);
  f.mounted.dispose();
});

for (const reply of [
  {ok: false, status: 422, code: 'EMAIL_INVALID', error: 'Invalid email'},
  {ok: false, status: 429, code: 'AUTH_RATE_LIMITED', error: 'Try later'},
  {ok: false, status: 503, code: 'MAIL_NOT_READY', error: 'Mail unavailable'},
  {ok: false, status: 404, error: 'Unknown endpoint'},
  {ok: false, status: 409, code: 'LEGACY_EMAIL_BINDING_REQUIRED', error: 'Use your password'},
  {ok: false, status: 403, code: 'SELF_REGISTRATION_DISABLED', error: 'Registration disabled'},
]) test('code request stays on password recovery for ' + (reply.code || 'an untyped HTTP failure'), async () => {
  const f = deliveryView(null);
  f.api.clientAccountAction = async () => reply;
  await f.send();
  assert.equal(f.gate.querySelector('[data-auth-consent]').hidden, true);
  assert.equal(f.status(), reply.error);
  assert.equal(f.gate.querySelector('[data-send-code]').disabled, false);
  f.mounted.dispose();
});

test('an unregistered result cannot bypass a disabled registration policy', async () => {
  const f = deliveryView(null);
  f.mounted.setPolicy({mailReady: true, allowSelfRegistration: false});
  f.api.clientAccountAction = async () => ({ok: false, code: 'ACCOUNT_NOT_REGISTERED', error: 'Account not registered'});
  await f.send();
  assert.equal(f.gate.querySelector('[data-auth-consent]').hidden, true);
  assert.equal(f.gate.querySelector('[data-auth-mode="register"]').hidden, true);
  assert.equal(f.status(), 'Account not registered');
  f.mounted.dispose();
});

for (const change of ['email', 'tab', 'invalidate', 'dispose', 'hidden', 'switchHub', 'switchDevice', 'switchUser']) {
  test('late recovery response cannot replace the current form after ' + change, async () => {
    let resolve;
    const f = deliveryView(null);
    f.api.clientAccountAction = () => new Promise(done => { resolve = done; });
    const pending = f.send();
    if (change === 'email') { f.mounted.accountInput.value = 'changed@example.test'; f.mounted.accountInput.fire('input'); }
    else if (change === 'tab') f.mode('password');
    else if (change === 'hidden') f.gate.hidden = true;
    else if (['invalidate', 'dispose'].includes(change)) f.mounted[change]();
    else f[change]();
    const before = f.status();
    resolve({ok: false, code: 'ACCOUNT_NOT_REGISTERED'});
    await pending;
    assert.equal(f.status(), before);
    assert.equal(f.gate.querySelector('[data-auth-consent]').hidden, true);
    f.mounted.dispose();
  });
}

test('queued mail waits for delivery status and sent means SMTP sending, not inbox receipt', async () => {
  const f = deliveryView({ ok: true, challengeId: 'challenge-1', deliveryState: 'sent' });
  await f.send(); assert.match(f.status(), /请求已受理.*确认发送结果/); assert.equal(f.polls(), 0);
  await f.advance(1000); assert.equal(f.polls(), 1);
  assert.match(f.status(), /邮件服务已发送验证码.*查看邮箱.*垃圾邮件/);
  assert.doesNotMatch(f.status(), /已送达|已收到|已入收件箱/);
  await f.advance(120000); assert.equal(f.polls(), 1);
  f.mounted.dispose();
});

for (const [errorCode, copy] of [
  ['SMTP_AUTH_FAILED', /联系管理员.*配置/], ['MAIL_NOT_READY', /联系管理员.*配置/],
  ['SMTP_TLS_FAILED', /联系管理员.*配置/], ['SMTP_CONNECTION_FAILED', /发送失败.*稍后重试/],
  ['SMTP_RECIPIENT_REJECTED', /收件邮箱拒收.*核对邮箱/], ['SMTP_REJECTED', /发送失败.*稍后重试/]
]) test('mail failure shows safe actionable feedback for ' + errorCode, async () => {
  const f = deliveryView({ ok: true, challengeId: 'challenge-1', deliveryState: 'failed', errorCode,
    error: 'private SMTP password 123456' });
  await f.send(); await f.advance(1000); assert.match(f.status(), copy);
  assert.doesNotMatch(f.status(), /private|123456|SMTP/);
  f.gate.querySelector('#acEmailCode').value = '123456'; await f.mounted.form.fire('submit');
  assert.match(f.gate.querySelector('#acCodeError').textContent, /请先获取有效/);
  await f.advance(120000); assert.equal(f.polls(), 1);
  f.mounted.dispose();
});

test('old Hub without delivery metadata retains an honest receipt and does not poll', async () => {
  const f = deliveryView(null, { deliveryState: '', queued: false });
  await f.send(); await f.advance(120000); assert.equal(f.polls(), 0);
  assert.match(f.status(), /请求已受理/); assert.doesNotMatch(f.status(), /服务已发送/); f.mounted.dispose();
});

test('old Hub status endpoint 404 ends polling without exposing HTTP errors', async () => {
  const f = deliveryView({ ok: false, status: 404, error: 'private response' });
  await f.send(); await f.advance(120000); assert.equal(f.polls(), 1);
  assert.match(f.status(), /暂未确认.*查看邮箱/); assert.doesNotMatch(f.status(), /404|private/); f.mounted.dispose();
});

for (const statusReply of [
  { ok: true, challengeId: 'challenge-1', deliveryState: 'retry' },
  { ok: false, status: 503, error: 'private server response' },
  () => { throw Error('private network error'); }
]) test('pending mail and transient lookup failures are bounded to sixty seconds', async () => {
  const f = deliveryView(statusReply); await f.send(); await f.advance(60000);
  assert.ok(f.polls() > 1 && f.polls() <= 20); assert.match(f.status(), /暂未确认.*未收到可稍后重试/);
  const calls = f.polls(); await f.advance(300000); assert.equal(f.polls(), calls); f.mounted.dispose();
});

for (const change of ['email', 'tab', 'invalidate', 'dispose', 'hidden', 'switchHub', 'switchDevice', 'switchUser']) {
  test('delivery polling discards an in-flight response after ' + change, async () => {
    let resolve; const f = deliveryView(() => new Promise(done => { resolve = done; }));
    await f.send(); await f.advance(1000); assert.equal(f.polls(), 1);
    if (change === 'email') { f.mounted.accountInput.value = 'changed@example.test'; f.mounted.accountInput.fire('input'); }
    else if (change === 'tab') f.mode('password');
    else if (change === 'hidden') f.gate.hidden = true;
    else if (['invalidate', 'dispose'].includes(change)) f.mounted[change]();
    else f[change]();
    const before = f.status(); resolve({ ok: true, challengeId: 'challenge-1', deliveryState: 'sent' });
    await f.flush(); await f.advance(120000); assert.equal(f.status(), before); assert.equal(f.polls(), 1);
    f.mounted.dispose();
  });
}

test('submitting verification stops delivery feedback from overwriting the verification result', async () => {
  let resolve;
  const f = deliveryView(() => new Promise(done => { resolve = done; }));
  await f.send(); await f.advance(1000);
  f.api.clientAccountAction = async () => { f.switchUser(); f.switchDevice(); return { ok: true, user: { id: 'signed-in' } }; };
  f.mounted.passwordInput.value = f.gate.querySelector('#acConfirmPassword').value = 'fixture-password';
  f.gate.querySelector('#acEmailCode').value = '123456'; await f.mounted.form.fire('submit');
  assert.match(f.status(), /密码已重置/);
  resolve({ ok: true, challengeId: 'challenge-1', deliveryState: 'failed', errorCode: 'SMTP_AUTH_FAILED' });
  await f.flush(); await f.advance(120000); assert.match(f.status(), /密码已重置/); assert.equal(f.polls(), 1);
  f.mounted.dispose();
});

function policyRuntime() {
  let hub = 'http://first.invalid', client = 'device-a', user = '', resolvers = [];
  const window = { SoduWorkAPI: { hubBase: () => hub,
    clientAuthSnapshot: () => ({ clientId: client, user: user ? { id: user } : null }),
    clientAuthPolicy: () => new Promise(resolve => resolvers.push(resolve)) } };
  const authSource = fs.readFileSync(path.join(__dirname, '../components/client-auth/client-auth.js'), 'utf8')
    .replace('global.ClientAuth = {', 'global.ClientAuth = { loadPolicyForTest: loadPolicy,');
  vm.runInNewContext(authSource, { window, document: { readyState: 'loading', addEventListener() {},
    documentElement: { classList: { add() {} } } }, setTimeout, clearTimeout, Intl });
  return { auth: window.ClientAuth, resolvers,
    switchHub() { hub = 'http://second.invalid'; }, switchDevice() { client = 'device-b'; }, switchUser() { user = 'other-user'; } };
}
for (const action of ['switchHub', 'switchDevice', 'switchUser']) test('late policy is discarded after ' + action, async () => {
  const f = policyRuntime(), pending = f.auth.loadPolicyForTest();
  f[action](); f.resolvers[0]({ mailReady: true }); await pending;
  assert.equal(f.auth.snapshot().policy, null);
});
test('older policy response cannot overwrite a newer explicit recheck', async () => {
  const f = policyRuntime(), first = f.auth.loadPolicyForTest(), second = f.auth.loadPolicyForTest();
  f.resolvers[1]({ mailReady: true }); await second;
  f.resolvers[0]({ mailReady: false }); await first;
  assert.equal(f.auth.snapshot().policy.mailReady, true);
});

for (const [locale, welcome, register, recover, script] of [
  ['ja-JP', 'SoduWork にサインイン', 'アカウントを作成', 'パスワードを再設定', /[\u3040-\u30ff]/],
  ['ko-KR', 'SoduWork 로그인', '계정 만들기', '비밀번호 재설정', /[\uac00-\ud7af]/],
]) {
  test(locale + ' localizes login, registration, recovery and mail errors without changing input', () => {
    const f = view();
    f.mounted.setPolicy({ mailReady: true, allowSelfRegistration: true });
    f.mounted.accountInput.value = 'person@example.test';
    f.mounted.passwordInput.value = 'User-entered-value';
    f.setLocale(locale);
    assert.equal(f.gate.querySelector('h1').textContent, welcome);
    assert.equal(f.mounted.accountInput.value, 'person@example.test');
    assert.equal(f.mounted.passwordInput.value, 'User-entered-value');
    for (const selector of ['.ac-service-toggle', '.ac-account-label', '.ac-password-label',
      '[data-auth-mode="password"]', '[data-auth-mode="register"]', '[data-auth-mode="resetPassword"]'])
      assert.match(f.gate.querySelector(selector).textContent, script, selector);
    assert.match(f.mounted.passwordInput.placeholder, script);
    assert.equal(f.gate.querySelector('.ac-auth-intro').hidden, true);
    assert.equal(f.gate.querySelector('[data-auth-mode="resetPassword"]').hidden, false);
    f.mode('register'); assert.equal(f.gate.querySelector('h1').textContent, register);
    assert.equal(f.gate.querySelector('.ac-auth-intro').hidden, false);
    assert.equal(f.gate.querySelector('[data-auth-mode="resetPassword"]').hidden, true);
    f.mode('resetPassword'); assert.equal(f.gate.querySelector('h1').textContent, recover);
    f.mounted.setPolicy({ mailReady: false });
    assert.match(f.gate.querySelector('[data-mail-message]').textContent, script);
    f.mounted.setPolicyError();
    assert.match(f.gate.querySelector('[data-mail-message]').textContent, script);
    f.setLocale('en-US'); assert.equal(f.gate.querySelector('h1').textContent, 'Reset password');
    f.setLocale(locale); assert.equal(f.gate.querySelector('h1').textContent, recover);
  });
}

test('preloaded local history cannot dismiss the modal login gate while restoring or offline', async () => {
  const f = bootView();
  f.window.__deskPanel = 'workspace';
  f.window.soduWorkAPI = { conversationSession: { readLocalHistory() {} } };
  f.window.WorkspaceNavigation = { deviceHistoryId: 'local' };
  f.window.NativeChat = { sessionInfo: () => ({ sessionId: 'local', devicePage: true }) };
  const checkGate = () => {
    assert.equal(f.document.documentElement.classList.contains('soduwork-auth-pending'), true);
    assert.equal(f.gate.getAttribute('aria-modal'), 'true');
    assert.equal(f.gate.hidden, false);
  };
  const startup = f.window.ClientAuth.bootForTest();
  checkGate();
  f.failEnrollment(Error('offline')); await startup;
  checkGate();
});
