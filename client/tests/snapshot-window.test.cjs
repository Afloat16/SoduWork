const test = require('node:test');
const assert = require('node:assert/strict');
const { limitSnapshot } = require('../main/pi-session/snapshot-window');

test('UI projection omits the full accounting archive while preserving runtime receipts', () => {
  const source = { messages: [], tools: [], usageReceipts: Array.from({ length: 10000 }, () => ({ usage: { input: 1 } })) };
  const view = limitSnapshot(source);
  assert.equal(Object.hasOwn(view, 'usageReceipts'), false);
  assert.equal(source.usageReceipts.length, 10000);
});

test('limitSnapshot keeps the tail and remaps tool positions', () => {
  const source = {
    status: 'idle',
    messages: Array.from({ length: 120 }, (_, index) => ({ role: 'user', text: String(index) })),
    tools: Array.from({ length: 120 }, (_, index) => ({ id: 't' + index, after: index, state: 'done' })),
  };
  const result = limitSnapshot(source, { messageLimit: 20, toolLimit: 40 });
  assert.equal(result.messages.length, 20);
  assert.equal(result.messages[0].text, '100');
  assert.equal(result.tools.length, 20);
  assert.equal(result.tools[0].after, 0);
  assert.equal(result.tools.at(-1).after, 19);
  assert.deepEqual(result.history, {
    truncated: true,
    totalMessages: 120,
    totalTools: 120,
    loadedMessages: 20,
    loadedTools: 20,
    messageStart: 100, messageEnd: 120,
    messageLimit: 20, messageIndices: Array.from({ length: 20 }, (_, index) => 100 + index),
  });
});

test('Runner pages use the existing turn ranges to resolve the preceding user', () => {
  const source = { messages: [{ role: 'user', submissionId: 'early', sentAt: 100, plugins: [{ pluginId: 'local:app-developer' }] }, { role: 'assistant' },
    { role: 'user' }, { role: 'assistant' }, { role: 'user', submissionId: 'latest' }, { role: 'assistant' }],
    turnMetrics: [{fromMessage:0, toMessage:1}, {fromMessage:2, toMessage:3}, {fromMessage:4, toMessage:5}] };
  const owner = end => limitSnapshot(source, { messageLimit: 1, messageEnd: end }).history.leadingUserSubmissionId;
  assert.equal(owner(2), 'early');
  assert.equal(owner(4), undefined);
  assert.equal(owner(6), 'latest');
  const first = limitSnapshot(source, { messageLimit: 1, messageEnd: 2 }).history;
  assert.equal(first.leadingInstallOnly, true);
  assert.equal(first.leadingUserSentAt, 100);
  assert.equal(limitSnapshot(source, { messageLimit: 1, messageEnd: 4 }).history.leadingInstallOnly, undefined);
});
test('limitSnapshot preserves running tools even when they are older than the message window', () => {
  const result = limitSnapshot({
    messages: Array.from({ length: 100 }, () => ({ role: 'assistant', blocks: [] })),
    tools: [{ id: 'running', after: 2, state: 'running' }, { id: 'done', after: 99, state: 'done' }],
  }, { messageLimit: 10, toolLimit: 10 });
  assert.deepEqual(result.tools.map((tool) => [tool.id, tool.after]), [['running', 0], ['done', 9]]);
});

test('event stream UI snapshots project only the recent tail while full state stays intact', () => {
  const stream = require('../main/pi-session/event-stream');
  const acc = stream.create();
  for (let index = 0; index < 1000; index += 1) {
    acc.push({ type: 'message_end', message: {
      role: 'user', content: [{ type: 'text', text: 'message-' + index }],
    }});
  }
  const ui = acc.uiSnapshot({ messageLimit: 40, toolLimit: 80 });
  assert.equal(ui.messages.length, 40);
  assert.match(JSON.stringify(ui), /message-999/);
  assert.doesNotMatch(JSON.stringify(ui), /message-0/);
  assert.equal(ui.history.totalMessages, 1000);
  assert.equal(acc.snapshot().messages.length, 1000);
});

const stream = require('../main/pi-session/event-stream');
const projectors = {
  native: (state, options) => stream.snapshot(state, options),
  external: (state, options) => limitSnapshot(state, options),
};

function windowState() {
  const state = stream._blank();
  state.messages = Array.from({ length: 100 }, (_, index) => ({ role: 'user',
    text: 'message-' + index, blocks: [], done: true }));
  return state;
}

for (const [name, project] of Object.entries(projectors)) {
  test(name + ' serves an absolute historical page without live tools or newer messages', () => {
    const state = windowState();
    state.tools = [{ id: 'older', after: 5, state: 'running' }, { id: 'page', after: 12, state: 'done' },
      { id: 'newer', after: 95, state: 'running' }];
    const result = project(state, { messageLimit: 10, messageEnd: 20 });
    assert.deepEqual(result.history.messageIndices, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    assert.equal(result.history.messageEnd, 20);
    assert.deepEqual(result.tools.map(tool => [tool.id, tool.after]), [['page', 2]]);
    assert.equal(result.history.totalMessages, 100);
    assert.equal(project(state, { messageLimit: 10, messageEnd: 0 }).messages.length, 0);
    assert.equal(project(state, { messageLimit: 10 }).history.messageEnd, 100);
  });

  test(name + ' does not duplicate old running tools or overflow a saturated running budget', () => {
    const state = windowState();
    state.tools = [{ id: 'old', after: 2, state: 'running' },
      { id: 'done', after: 99, state: 'done' }];
    assert.deepEqual(project(state, { messageLimit: 10, toolLimit: 4 }).tools.map(tool => tool.id), ['old', 'done']);
    assert.deepEqual(project(state, { messageLimit: 10, toolLimit: 1 }).tools.map(tool => tool.id), ['old']);
  });

  test(name + ' tool window retains running calls once, prioritizes them, and obeys a full budget', () => {
    const state = windowState();
    state.tools = [
      { id: 'old-running', after: 2, state: 'running' },
      { id: 'current-running', after: 98, state: 'running' },
      { id: 'done-a', after: 99, state: 'done' },
      { id: 'done-b', after: 99, state: 'done' },
      { id: 'done-c', after: 99, state: 'done' },
    ];
    const result = project(state, { messageLimit: 10, toolLimit: 3 });
    assert.deepEqual(result.tools.map(tool => tool.id), ['old-running', 'current-running', 'done-c']);
    assert.equal(result.tools[0].after, 0, 'old running call stays before the visible history');
    assert.equal(result.tools[1].after, 8);
    assert.equal(state.tools.length, 5, 'the native transcript remains complete');
    assert.deepEqual(project(state, { messageLimit: 10, toolLimit: 1 }).tools.map(tool => tool.id),
      ['current-running'], 'a saturated running budget cannot append the whole completed tail');
  });

  test(name + ' projects only the retained tool receipts in a long single turn', () => {
    const state = windowState();
    let receiptReads = 0;
    state.tools = Array.from({ length: 2000 }, (_, index) => ({ id: 'call-' + index,
      after: 99, state: 'done', get args() { receiptReads++; return { path: 'file-' + index }; } }));
    const result = project(state, { messageLimit: 10, toolLimit: 8 });
    assert.deepEqual(result.tools.map(tool => tool.id),
      ['call-1992', 'call-1993', 'call-1994', 'call-1995', 'call-1996', 'call-1997', 'call-1998', 'call-1999']);
    assert.ok(receiptReads < 100, 'off-window receipts must not be projected: ' + receiptReads);
  });
}

test('native UI projection never visits messages outside its requested tail', () => {
  const state = windowState();
  let reads = 0;
  state.messages = new Proxy(state.messages, { get(target, key, receiver) {
    if (/^\d+$/.test(String(key))) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const result = stream.snapshot(state, { messageLimit: 10, toolLimit: 8 });
  assert.equal(result.messages.length, 10);
  assert.deepEqual(result.history.messageIndices, [90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
  assert.ok(reads <= 25, 'history traversal should be bounded by the requested tail: ' + reads);
});

test('bound requirement windows page tool IDs independently of message positions in Pi and Runner', () => {
  const { window } = require('../main/conversation/requirement-history-preview.cjs');
  const stream = require('../main/pi-session/event-stream').create();
  stream.push({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'Build' }], sentAt: 100 } });
  const receipts = Array.from({ length: 4300 }, (_, i) => ({ id: 'task-tool-' + i, name: 'read', toolKind: 'read',
    after: 0, state: 'done', result: 'result ' + i, args: { path: 'file-' + i } }));
  stream.state.tools.push(...receipts);
  const source = { messages: stream.state.messages, tools: receipts, taskIds: ['req'] };
  for (const read of [
    options => limitSnapshot(source, options),
    options => stream.uiSnapshot({ ...options, requirementTools: true }),
    options => {
      const page = window({ digest: 'body', coverage: { complete: true }, snapshot: source }, 80, options.messageEnd, options.toolBefore);
      return { tools: page.items.flatMap(item => item.historyTools), history: { messageIndices: [0], toolPageBefore: page.toolPageBefore } };
    },
  ]) {
    const first = read({ messageLimit: 80, toolLimit: 160 });
    assert.equal(first.tools.length, 4000);
    const previous = read({ messageEnd: 1, messageLimit: 80, toolLimit: 160, toolBefore: first.history.toolPageBefore });
    assert.deepEqual(previous.history.messageIndices, first.history.messageIndices);
    assert.ok(!previous.history.toolPageBefore);
    assert.deepEqual([...previous.tools, ...first.tools].map(tool => tool.id), receipts.map(tool => tool.id));
  }
  assert.equal(limitSnapshot({ ...source, taskIds: [] }).tools.length, 160);
});

test('large results remain on demand and later text tokens reuse encoded terminal tool summaries', t => {
  const receipts = Array.from({ length: 400 }, (_, i) => ({ id: 'encode-' + i, name: 'write', after: 0,
    endedAt: 200 + i, state: 'done', result: i === 0 ? 'data'.repeat(20000) : 'ok', args: { path: 'f' + i } }));
  const source = { messages: [{ role: 'assistant', text: 'token' }], tools: receipts, taskId: 'req' };
  let serializations = 0;
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (item, ...args) => {
    if (item?.id?.startsWith('encode-')) serializations++;
    return stringify(item, ...args);
  });
  const first = limitSnapshot(source);
  assert.equal(first.tools.length, 400);
  assert.equal(first.tools[0].detailsDeferred, true);
  assert.equal(first.tools[0].result, undefined);
  assert.equal(serializations, 400);
  source.messages[0].text += ' token';
  limitSnapshot({ ...source, tools: receipts.map(tool => ({ ...tool })) });
  assert.equal(serializations, 400);
  receipts[1].args.path = 'updated';
  receipts[2].result = 'changed';
  const update = limitSnapshot(source);
  assert.equal(update.tools[1].args.path, 'updated');
  assert.equal(update.tools[2].result, 'changed');
  assert.equal(serializations, 402);
});

test('tool payload byte budget advances the cursor before the count ceiling', () => {
  const pages = require('../main/pi-session/requirement-tool-page.cjs');
  const tools = Array.from({ length: 1500 }, (_, i) => ({ id: 'budget-' + i, name: 'read', after: 0, state: 'done',
    result: 'r'.repeat(2500), args: { path: 'file' + i } }));
  const all = [];
  let before, n = 0;
  do {
    const page = pages.page(tools, 0, 1, before);
    assert.ok(Buffer.byteLength(JSON.stringify(page.tools)) <= pages.MAX_BYTES);
    all.unshift(...page.tools.map(tool => tool.id)); n++; before = page.before;
  } while (before);
  assert.ok(n > 1);
  assert.deepEqual(all, tools.map(tool => tool.id));
});

test('a requirement tool cursor crosses the native segment boundary while preserving public message positions', async () => {
  const rows = (segment, n) => Array.from({ length: n }, (_, i) => ({
    id: segment + i, after: 0, name: 'read', state: 'done', args: { path: segment + i },
  }));
  const prefix = { messages: [{ role: 'user', text: 'prefix' }], tools: rows('p', 2300) };
  const active = { taskId: 'requirement', messages: [{ role: 'user', text: 'current' }], tools: rows('n', 4300) };
  const raw = { adapterId: 'pi', sessionId: 'active', ref: 'active', status: () => 'idle', inFlight: () => false,
    snapshot: () => ({ ...active, archiveWindow: {} }), uiSnapshot: options => limitSnapshot(active, options),
    readHistoryPage: options => limitSnapshot(active, options) };
  const handle = require('../main/agent-runtime/switchable-conversation').create({ raw, options: {},
    restored: { id: 'initial', originAdapter: 'qwen', segments: [{ adapterId: 'qwen' }], prefix } });
  let result = handle.uiSnapshot({ messageLimit: 80 });
  const all = [...result.tools];
  let pages = 1;
  while (result.history.toolPageBefore) {
    assert.ok(++pages < 10);
    result = await handle.readHistoryPage({ messageLimit: 2, messageEnd: 2, toolBefore: result.history.toolPageBefore });
    assert.deepEqual(result.history.messageIndices, [0, 1]);
    all.unshift(...result.tools);
  }
  assert.deepEqual(all.map(tool => [tool.id, tool.after]), [
    ...prefix.tools.map(tool => [tool.id, 0]), ...active.tools.map(tool => [tool.id, 1]),
  ]);
});
