'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const vm = require('node:vm');
const { DOMParser } = require('@xmldom/xmldom');
const { readFileSync } = require('./renderer-source.cjs');

const source = file => readFileSync(path.join(__dirname, '..', file), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

// Keep the actual rendered markup (including the footer's absolute message
// index). Supply just the browser methods missing from xmldom.
function dom() {
  const parse = html => new DOMParser({ errorHandler: { warning() {} } })
    .parseFromString('<body>' + html + '</body>', 'text/html').documentElement;
  const body = parse(''), doc = body.ownerDocument;
  function element(node) {
    Object.defineProperties(node, {
      children: { get: () => Array.from(node.childNodes).filter(c => c.nodeType === 1) },
      childElementCount: { get: () => node.children.length },
      parentElement: { get: () => node.parentNode },
      isConnected: { get: () => node === body || !!node.parentNode?.isConnected },
    });
    return Object.assign(node, {
      style: {}, dataset: {}, scrollTop: 0, scrollHeight: 100,
      classList: { contains: name => node.getAttribute('class').split(' ').includes(name) },
      append(...items) { for (const item of items) node.appendChild(item); },
      prepend(item) { node.insertBefore(item, node.firstChild); },
      before(item) { node.parentNode.insertBefore(item, node); },
      after(item) { node.parentNode.insertBefore(item, node.nextSibling); },
      remove() { node.parentNode.removeChild(node); },
      addEventListener(type, listener) { node['on' + type] = listener; },
      getBoundingClientRect: () => ({ top: 0, height: 20, bottom: 20, left: 0 }),
      showPopover() {}, hidePopover() { node.ontoggle({ newState: 'closed' }); }, focus() {},
      querySelector: selector => doc.getElementById(selector.slice(1)),
    });
  }
  const document = {
    body: element(body), getElementById: id => doc.getElementById(id), addEventListener() {},
    createElement: tag => element(doc.createElement(tag)),
    createDocumentFragment: () => element(doc.createDocumentFragment()),
  };
  const scroll = document.createElement('div'), list = document.createElement('div');
  scroll.setAttribute('id', 'nchatScroll');
  list.setAttribute('id', 'nchatList');
  body.append(scroll);
  scroll.append(list);
  function htmlFragment(html) {
    const fragment = document.createDocumentFragment();
    for (const child of Array.from(parse(html).childNodes)) fragment.append(element(child));
    return fragment;
  }
  return { document, scroll, list, htmlFragment };
}

function setup(enabled, respond) {
  const { document, scroll, list, htmlFragment } = dom();
  const calls = [], opened = [], ipcRenderer = new EventEmitter();
  const window = {
    document, AbortController, addEventListener() {}, innerWidth: 800, innerHeight: 600,
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(target) { target.intersect = () => this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    },
    ChatDomPatch: { htmlFragment },
    ChatTools: { appendTimeline() {}, toggleGroup: () => false },
    NativeChat: { sessionInfo: () => ({ sessionId: ctx._sessionId }) },
    WorkspaceHost: { open: (...args) => opened.push(structuredClone(args)) },
  };
  window.window = window;
  ipcRenderer.invoke = async (...args) => {
    calls.push(structuredClone(args));
    return respond(...args);
  };
  vm.runInNewContext(source('preload.js'), {
    process: { env: enabled ? { SODUWORK_LOCAL_FORK: '1' } : {} },
    require(name) {
      assert.equal(name, 'electron');
      return { ipcRenderer, contextBridge: { exposeInMainWorld(key, value) { window[key] = value; } } };
    },
  });
  for (const name of ['workspace/local-chat-fork', 'panels/chat-reading-position',
    'panels/chat-context-meter', 'panels/chat-scroll-follow', 'panels/chat-markdown', 'panels/chat-message-renderer']) {
    vm.runInNewContext(source('components/' + name + '.js'), window);
  }
  const ctx = {
    _ref: 'live-ref', _sessionId: enabled ? 'parent' : 'child',
    _mount: () => document.body, _api: () => window.soduWorkAPI.conversationSession,
    _snap: { history: { messageIndices: [100] }, messages: [{ role: 'assistant', text: 'live tail' }] },
    esc: String, _collabEntries: () => [], _openThink: new Set(),
  };
  Object.assign(ctx, window.ChatMessageRenderer.create(ctx));
  return { window, scroll, list, ctx, calls, opened, body: document.body };
}

test('forking a paginated reply uses the page anchor and its absolute index across hidden messages', async () => {
  const snapshot = {
    history: { messageStart: 75, messageEnd: 100, messageIndices: [76, 81], nextIsUser: true },
    messages: [{ role: 'user', text: 'earlier question' }, { role: 'assistant', done: true,
      blocks: [{ kind: 'text', text: 'first' }, { kind: 'text', text: 'second' }] }],
    tools: [],
  };
  const { window, scroll, ctx, calls, opened, body } = setup(true, channel =>
    channel === 'pi-session-snapshot' ? { ok: true, snapshot } : { ok: true, value: { id: 'child', title: 'Fork' } });
  const reading = window.ChatReadingPosition.create(ctx);
  await reading.openEarlier(100, () => true);
  const page = scroll.firstChild.firstChild;
  const button = Array.from(page.getElementsByTagName('button')).find(b => b.hasAttribute('data-local-fork'));
  assert.ok(button);
  button.dataset = { localFork: button.getAttribute('data-local-fork') };
  button.isConnected = true;
  button.getBoundingClientRect = page.getBoundingClientRect;
  const click = () => page.onclick({
    target: { closest: selector => selector === '[data-local-fork]' ? button : null }, stopPropagation() {},
  });
  ctx._snap.busy = true;
  click();
  assert.equal(body.childElementCount, 1);
  ctx._snap.busy = false;
  click();
  body.lastChild.firstChild.onclick();
  await tick();
  assert.deepEqual(calls, [
    ['pi-session-snapshot', 'live-ref', { messageEnd: 100, messageLimit: 80, toolLimit: 160 }],
    ['pi-local-fork', 'create', { id: 'parent', through: 81, anchor: 'first\nsecond' }],
  ]);
  assert.deepEqual(opened, [['create', { tab: 'chat', chatId: 'child', chatTitle: 'Fork' }]]);
});

test('disabled fork bridge reopens only saved plain text and paginates it in chronological order', async () => {
  const turns = Array.from({ length: 27 }, (_, i) => ['question ' + i, '<button>answer ' + i + '</button>']);
  turns[5] = ['关闭', 'first line\n  indented'];
  const { window, scroll, list, ctx, calls } = setup(false, () =>
    ({ ok: true, value: { id: 'fork', child: 'child', turns } }));
  assert.equal(ctx._api().localFork, undefined);
  assert.equal(window.LocalChatFork.replyButton(ctx, {}, 100), '');
  window.LocalChatFork.reopen('child', ctx);
  await tick();
  const header = scroll.firstChild;
  assert.equal(header.nextSibling, list);
  const text = () => Array.from(header.getElementsByTagName('div'))
    .filter(item => item.hasAttribute('data-user-content')).map(item => item.textContent);
  assert.deepEqual(text(), turns.slice(-25).flat());
  header.firstChild.intersect();
  assert.deepEqual(text(), turns.flat());
  assert.equal(header.getElementsByTagName('button').length, 0);
  window.LocalChatFork.closeHistory();
  assert.equal(scroll.firstChild, list);
  assert.deepEqual(calls, [['pi-local-fork', 'child', { id: 'child' }]]);
});

test('a late child response cannot expose saved text after switching chats or clearing the account', async () => {
  for (const resetAccount of [false, true]) {
    const { window, scroll, list, ctx } = setup(false, () =>
      ({ ok: true, value: { id: 'fork', child: 'child', turns: [['q', 'a']] } }));
    window.LocalChatFork.reopen('child', ctx);
    if (resetAccount) window.LocalChatFork.clear();
    else ctx._sessionId = 'other';
    await tick();
    assert.equal(scroll.firstChild, list);
  }
});
