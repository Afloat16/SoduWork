'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs');
const path = require('node:path');
const vm = require('node:vm');

const toolsWindow = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/panels-chat-tools.js'), 'utf8'),
  { window: toolsWindow });

function harness(kind) {
  const nodes = new Map();
  function node(selector) {
    if (!nodes.has(selector)) {
      const listeners = new Map();
      nodes.set(selector, {
        value: '', style: {}, dataset: {},
        addEventListener(type, listener) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(listener);
        },
        dispatch(event) { for (const listener of listeners.get(event.type) || []) listener(event); },
        querySelector: node,
      });
    }
    return nodes.get(selector);
  }
  const calls = [];
  let warmups = 0;
  const ctx = {
    _send: () => calls.push('send'), _cancel: () => calls.push('cancel'), makeDraft: () => calls.push('draft'),
    _paintBar() {}, _rememberComposeDraft() {}, _loadModels() {},
    _loadCapabilities() {}, _loadSetup() {}, _bindSetup() {},
    _loadMorePlugins: async () => { warmups++; },
  };
  const runtime = { window: null,
    document: { getElementById: id => node('#' + id), addEventListener() {} },
    WorkComposer: { bindMoreKeyboard() {}, bindScreenshot() {} },
    ChatTools: toolsWindow.ChatTools,
    /* compose-surface's recommendation slot retries with delay after a failed load; the sandbox
       has no timer, so stub it as a no-op to keep the pending promise from firing
       unhandledRejection after the test ends. */
    setTimeout() {}, clearTimeout() {},
  };
  runtime.window = runtime;
  const file = kind === 'chat' ? 'chat-composer-bindings.js' : 'compose-surface.js';
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels', file), 'utf8'), runtime);
  const api = kind === 'chat' ? runtime.ChatComposerBindings : runtime.ComposeSurface;
  api.create(ctx)._bind(node('root'));
  assert.equal(warmups, kind === 'compose' ? 1 : 0, 'compose binding warms the menu without submitting');
  return { calls, ctx, sendButton: node('#nchatSend'), input: node(kind === 'chat' ? '#nchatInput' : '#cpInput') };
}

test('stop button cancels a host-preparing turn while its send has yet to return', () => {
  const { ctx, calls, sendButton } = harness('chat');
  ctx._sendState = 'sending';
  ctx._snap = { status: 'idle', execution: { waitingForStart: true, running: false } };
  sendButton.dispatch({ type: 'click' });
  assert.deepEqual(calls, ['cancel']);
  ctx._snap.execution.waitingForStart = false;
  sendButton.dispatch({ type: 'click' });
  assert.deepEqual(calls, ['cancel']);
});

function enter(overrides = {}) {
  return { type: 'keydown', key: 'Enter', ctrlKey: false, metaKey: false, altKey: false,
    shiftKey: false, isComposing: false, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, ...overrides };
}

test('chat: empty or repeated Enter never stops or submits an active turn', () => {
  const { ctx, calls, input } = harness('chat');
  for (const snap of [{ status: 'streaming' }, { status: 'queued' }, { execution: { waitingForStart: true } }]) {
    ctx._snap = snap;
    for (const value of ['', '  \n']) {
      input.value = value;
      for (const event of [enter(), enter({ repeat: true })]) {
        input.dispatch(event);
        assert.equal(event.defaultPrevented, true);
      }
      assert.deepEqual(calls, []);
    }
  }
});

test('chat: Enter still submits text and attachment-only follow-ups during generation', () => {
  const { ctx, calls, input } = harness('chat');
  ctx._snap = { status: 'streaming' };
  input.value = '继续处理';
  input.dispatch(enter());
  input.value = '';
  ctx._messageAttachments = { names: () => ['note.txt'] };
  input.dispatch(enter());
  assert.deepEqual(calls, ['send', 'send']);
});

test('chat: Enter never retries a stop, even after a timeout', () => {
  const { ctx, calls, input, sendButton } = harness('chat');
  ctx._snap = { status: 'streaming' };
  ctx._stopState = 'requested';
  input.value = '下一条';
  input.dispatch(enter());
  assert.deepEqual(calls, []);
  ctx._stopState = 'timeout';
  input.value = '';
  input.dispatch(enter());
  assert.deepEqual(calls, []);
  input.value = '下一条';
  input.dispatch(enter());
  sendButton.dispatch({ type: 'click' });
  assert.deepEqual(calls, ['send', 'cancel']);
});

for (const kind of ['chat', 'compose']) {
  test(kind + ': plain Enter keeps the existing composer submit path', () => {
    const { calls, input } = harness(kind), event = enter();
    input.value = '你好';
    input.dispatch(event);
    assert.deepEqual(calls, [kind === 'chat' ? 'send' : 'draft']);
    assert.equal(event.defaultPrevented, true);
  });

  test(kind + ': modifier Enter combinations do not retain a second send binding', () => {
    const { calls, input } = harness(kind);
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) {
      const event = enter({ [modifier]: true });
      input.dispatch(event);
      assert.equal(calls.length, 0, modifier + ' must be left to the configured shortcut or text input');
      assert.equal(event.defaultPrevented, false);
    }
  });

  test(kind + ': composition, picker-consumed Enter and unrelated keys never submit', () => {
    const { calls, input } = harness(kind);
    for (const event of [enter({ isComposing: true }), enter({ defaultPrevented: true }), enter({ key: 'a' })]) {
      input.dispatch(event);
    }
    assert.deepEqual(calls, []);
  });
}
