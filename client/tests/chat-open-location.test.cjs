const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../components/panels/panels-chat-chrome.js'), 'utf8');

function header(api, context = {}) {
  const notices = [];
  const window = { soduWorkAPI: { conversationSession: api }, petSay: message => notices.push(message) };
  const document = { addEventListener() {}, removeEventListener() {} };
  vm.runInNewContext(source, { window, document });
  const listeners = {};
  const root = {
    dataset: {}, querySelector: () => null, classList: { toggle() {} },
    addEventListener(type, listener) { listeners[type] = listener; },
  };
  window.ChatChrome.bind(root, () => context);
  const button = { hasAttribute: key => key === 'data-chat-open-location' };
  function click() {
    listeners.click({ target: { closest: () => button } });
    return new Promise(resolve => setImmediate(resolve));
  }
  return { click, context, notices, chrome: window.ChatChrome };
}

test('Open Location uses the default folder only for a new chat', async () => {
  const opened = [];
  const { click, context, notices } = header({
    openWorkdir() { opened.push('default'); return { ok: true }; },
    openSessionWorkdir(ref) { opened.push(ref); return { ok: true }; },
  });
  await click();
  assert.deepEqual(opened, ['default']);

  context.sessionId = 'archive';
  await click();
  assert.deepEqual(opened, ['default'], 'a history whose handle has not loaded cannot open the default folder');
  assert.deepEqual(notices, ['会话工作目录尚未就绪，请稍后重试']);

  context.ref = 'preview-handle';
  await click();
  assert.deepEqual(opened, ['default', 'preview-handle']);
  assert.equal(notices.length, 1);
});

test('Open Location reports native refusal and unavailable IPC without falling back', async () => {
  const api = {
    openWorkdir: () => assert.fail('a history cannot use the default workspace'),
    openSessionWorkdir: async () => ({ ok: false, reason: 'The workspace has moved' }),
  };
  const { click, notices } = header(api, { sessionId: 'archive', ref: 'preview' });
  await click();
  assert.deepEqual(notices, ['The workspace has moved']);
  delete api.openSessionWorkdir;
  await click();
  assert.equal(notices[1], '打开文件位置失败');
  api.openSessionWorkdir = async () => { throw new Error('IPC unavailable'); };
  await click();
  assert.equal(notices[2], '打开文件位置失败');
});

test('an Open Location refusal from a previous chat never notifies the current chat', async () => {
  let resolve;
  const { click, context, notices } = header({
    openSessionWorkdir: () => new Promise(done => { resolve = done; }),
  }, { sessionId: 'archive-a', ref: 'preview-a' });
  const settled = click();
  context.sessionId = 'archive-b';
  context.ref = 'preview-b';
  resolve({ ok: false, reason: 'Old workspace has moved' });
  await settled;
  assert.deepEqual(notices, []);
});

test('a later visit to the same chat ignores stale feedback and a detached header cannot act', async () => {
  const delayed = Promise.withResolvers();
  let opens = 0;
  const { click, context, notices, chrome } = header({
    openWorkdir: () => assert.fail('a detached header must not open the default folder'),
    openSessionWorkdir() { opens++; return delayed.promise; },
  }, { sessionId: 'archive-a', ref: 'existing-handle', viewEpoch: 1 });
  const settled = click();
  context.viewEpoch++;
  delayed.resolve({ ok: false, reason: 'Old failure' });
  await settled;
  assert.deepEqual(notices, []);
  chrome.reset();
  await click();
  assert.equal(opens, 1);
  assert.deepEqual(notices, []);
});
