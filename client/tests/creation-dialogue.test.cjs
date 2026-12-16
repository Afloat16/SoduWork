'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function fixture() {
  const requests = [], notices = [], listeners = new Map(), callbacks = new Set();
  let root, timer, flow, scope = 'a', receipts = 0, disposed = 0;
  const el = () => ({
    dataset: {}, children: [], isConnected: true, style: {}, setAttribute() {}, scrollIntoView() {},
    remove() { this.isConnected = false; }, closest() { return null; },
    append(child) { this.children.push(child); }, insertBefore(child) { this.children.push(child); },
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
  const sandbox = { window, Event, setTimeout(fn) { callbacks.add(fn); return timer = fn; }, clearTimeout: fn => callbacks.delete(fn) };
  for (const file of ['connector-chat-guide', 'creation-dialogue'])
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
    ctx, list, user, requests, notices, dialogue, callbacks,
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

test('a custom connection is taken from the host card, and cancellation returns its action', () => {
  const f = fixture();
  f.user.text = 'Use the contract?';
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
