'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = path.resolve(__dirname, '../shared-conversation');
function fixture(access, result = true) {
  const notices = [], sent = [];
  const ctx = {_ref: 'original-view', _snap: {mobileAccess: access}, draft: 'unsent text'};
  const window = {petSay: text => notices.push(text), ChatSessionController: {create: () => ({
    _send: (...args) => {sent.push(args); return Promise.resolve(result);},
    _sendCore: (...args) => {sent.push(args); return Promise.resolve(result);},
  })}};
  vm.runInNewContext(fs.readFileSync(path.join(source, 'access-adapter.js'), 'utf8'), {window});
  return {ctx, window, notices, sent, controller: window.ChatSessionController.create(ctx)};
}
const disconnected = {personal: true, canSend: false,
  reason: '来源电脑未在线或尚未加载接力版本，请打开并登录同一账号'};

test('known read-only sends stop before draft mutation or desktop failure bookkeeping', async () => {
  const f = fixture(disconnected);
  for (const name of ['_send', '_sendCore']) assert.equal(await f.controller[name]('unsent text'), false);
  assert.equal(f.sent.length, 0);
  assert.equal(f.ctx.draft, 'unsent text');
  assert.equal(f.ctx._snap.mobileAccess, disconnected);
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[0], /连接恢复后可继续发送/);
  assert.doesNotMatch(f.notices[0], /这一轮|接力版本/);
});

test('a fresh authorization allows the same view to send; real failures stay failures', async () => {
  const f = fixture(disconnected, false);
  await f.controller._send();
  f.ctx._snap = {mobileAccess: {personal: true, canSend: true}};
  const options = {submissionId: 'one'};
  assert.equal(await f.controller._send('retry', options), false);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0][1], options);
  assert.equal(f.notices.length, 1);
});

test('unbound drafts retain the original send path and remote validation', async () => {
  const f = fixture(disconnected);
  f.ctx._ref = null;
  assert.equal(await f.controller._send('new'), true);
  assert.equal(f.sent.length, 1);
});

test('automatic review locks the report without suggesting a device permission failure', async () => {
  const f = fixture({canSend: false});
  f.ctx._snap.mobileAcceptance = {binding: {taskId: 'requirement'}};
  assert.equal(await f.controller._send('extra instruction'), false);
  assert.equal(f.sent.length, 0);
  assert.match(f.notices[0], /保留本轮验收记录/);
  assert.doesNotMatch(f.notices[0], /设备|权限|重新检查/);
});

test('connection notices distinguish offline, permissions and actual relay receipts', () => {
  const {window} = fixture(disconnected), notice = window.SoduWorkMobileAccess.notice;
  assert.equal(notice(disconnected).title, '电脑暂不可连接');
  assert.equal(notice({...disconnected, reason: '没有访问权限'}).text, '没有访问权限');
  for (const [phase, title] of [['prepared', '等待电脑接收'], ['claimed', '正在确认发送'],
    ['uncertain', '发送结果待确认'], ['rejected', '消息未发送'], ['closed', '发送请求已关闭']]) {
    const result = notice({...disconnected, reason: '真实回执', relay: {phase}});
    assert.equal(result.title, title);
    assert.equal(result.text, '真实回执');
  }
});

test('the connection panel stays single, preserves drafts and keeps uncertain-request recovery', async () => {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; }
    append(...nodes) { for (const node of nodes) { this.children.push(node); node.parent = this; } }
    before(node) { this.parent.append(node); }
    remove() { this.parent.children = this.parent.children.filter(node => node !== this); }
    setAttribute(key, value) { this.attrs[key] = value; }
    getAttribute(key) { return this.attrs[key]; }
    hasAttribute(key) { return key in this.attrs; }
    removeAttribute(key) { delete this.attrs[key]; }
    addEventListener(_type, fn) { this.click = fn; }
    dispatchEvent() { this.events = (this.events || 0) + 1; }
    querySelectorAll(selector) {
      const match = node => selector === '.work-composer' ? node.tag === 'composer' :
        selector.startsWith('#') ? node.id === selector.slice(1) : selector.startsWith('[') ?
          node.hasAttribute(selector.slice(1, -1)) || (selector === '[data-mobile-readonly]' && 'mobileReadonly' in node.dataset) ||
          (selector === '[data-personal-recover]' && 'personalRecover' in node.dataset) : node.tag === selector;
      return this.children.flatMap(node => [...(match(node) ? [node] : []), ...node.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  }
  const root = new Node('main'), composer = new Node('composer'), input = new Node('textarea'), send = new Node('button');
  input.id = 'nchatInput'; input.value = 'keep this draft'; send.id = 'nchatSend';
  root.append(composer); composer.append(input, send);
  const {window} = fixture(disconnected); let subscriber; const calls = [];
  const document = {getElementById: () => root, createElement: tag => new Node(tag)};
  Object.assign(window, {NativeChat: {sessionInfo: () => ({ref: 'view'})}, addEventListener() {},
    soduWorkAPI: {conversationSession: {onEvent(fn) { subscriber = fn; return () => {}; },
      async reconnect(ref) { calls.push(ref); return {ok: true}; }}}});
  vm.runInNewContext(fs.readFileSync(path.join(source, 'read-only-adapter.js'), 'utf8'),
    {window, document, Event: class {}, MutationObserver: class {observe() {} disconnect() {}}});
  const update = async (access, mobileAcceptance) => {subscriber({ref: 'view', snapshot: {mobileAccess: access, mobileAcceptance}}); await Promise.resolve();};
  await update(disconnected); await update(disconnected);
  assert.equal(root.querySelectorAll('[data-mobile-readonly]').length, 1);
  let panel = root.querySelector('[data-mobile-readonly]');
  assert.equal(panel.querySelector('strong').textContent, '电脑暂不可连接');
  assert.equal(panel.querySelector('[data-personal-recover]').hidden, true);
  assert.equal(send.disabled, true); assert.equal(input.value, 'keep this draft');
  await panel.querySelector('button').click(); assert.deepEqual(calls, ['view']);
  await update({...disconnected, reason: '请核对原请求', relay: {phase: 'uncertain', resolve: true}});
  assert.equal(panel.querySelector('strong').textContent, '发送结果待确认');
  assert.equal(panel.querySelector('[data-personal-recover]').hidden, false);
  await update({canSend: false}, {binding: {taskId: 'requirement'}});
  assert.equal(panel.querySelector('strong').textContent, '本轮验收报告');
  assert.equal(panel.querySelector('button').hidden, true);
  assert.equal(panel.querySelector('[data-personal-recover]').hidden, true);
  assert.equal(input.value, 'keep this draft');
  await update({canSend: false, reason: '没有访问权限'});
  assert.equal(panel.querySelector('button').hidden, false);
  assert.equal(panel.querySelector('strong').textContent, '当前设备仅可查看');
  await update({personal: true, localHistoryReadOnly: true, canSend: false});
  assert.equal(panel.querySelector('strong').textContent, '本地记录（只读）');
  assert.equal(panel.querySelector('button').hidden, true);
  assert.equal(input.value, 'keep this draft');
  await update({personal: true, canSend: true});
  assert.equal(root.querySelector('[data-mobile-readonly]'), undefined);
  assert.equal(input.value, 'keep this draft'); assert.equal(input.events, 1);
});

test('the mobile package installs the guard before NativeChat captures its send methods', async () => {
  const {buildSharedConversation} = require('./build-shared-conversation.cjs');
  const target = path.resolve(__dirname, '../build/access-adapter-test');
  await buildSharedConversation(target);
  const html = fs.readFileSync(path.join(target, 'index.html'), 'utf8');
  const guard = html.indexOf('<script src="access-adapter.js');
  assert.ok(guard > html.indexOf('<script src="pc/components/panels/chat-session-controller.js'));
  assert.ok(guard < html.indexOf('<script src="pc/components/panels/panels-chat.js'));
  assert.equal(fs.readFileSync(path.join(target, 'access-adapter.js'), 'utf8'),
    fs.readFileSync(path.join(source, 'access-adapter.js'), 'utf8').replace(/\r\n/g, '\n'));
});


test('read-only local copies are labelled as history rather than a transient connection failure', () => {
  const {window} = fixture(disconnected);
  const result = window.SoduWorkMobileAccess.notice({...disconnected, localHistoryReadOnly: true,
    reason: 'Stored transcript', relay: {phase: 'accepted'}});
  assert.equal(result.title, '本地记录（只读）');
  assert.equal(result.text, 'Stored transcript');
});
