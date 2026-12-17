'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { create } = require('../e2e/fixtures/resumed-pi.cjs');
const stream = require('../main/pi-session/event-stream');
const { seed } = require('../main/pi-session/history-seed');

function archived(entries, options) {
  const acc = stream.create();
  seed(acc, { state: {}, sessionManager: { getEntries: () => entries } }, options);
  return acc;
}
const user = content => ({ type: 'message', message: { role: 'user', content, timestamp: 1000 } });
const answer = text => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }],
  completedAt: 2000, usage: { output: 7 }, stopReason: 'stop' } });

test('late Pi activity keeps the matched terminal receipt and its recorded time', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tool-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'receipt-chat', file = path.join(root, 'pi-agent', 'sessions', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { id, path: file, adapterId: 'pi', cwd: root };
  const app = { getPath: () => root }, session = { historyEntry: async () => ({ ok: true, entry: row }) };
  const endedAt = 1741000000000;
  const entries = [{ type: 'session', id }, user('Read the existing file')];
  for (const state of ['done', 'error', 'cancelled']) {
    entries.push({ type: 'message', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: state, name: 'read', arguments: { path: state } }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: state, toolName: 'read',
      timestamp: endedAt, isError: state === 'error', content: [{ type: 'text', text: state }],
      ...(state === 'cancelled' ? { details: { soduWorkAccessChange: { state, cancelReason: 'access-change' } } } : {}) } });
    for (const type of ['tool_execution_update', 'tool_execution_start']) {
      entries.push({ type: 'custom', customType: 'soduwork.task.tool', timestamp: endedAt + 1000,
        data: { event: { type, toolName: 'read', toolCallId: state } } });
    }
  }
  fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const native = await require('../main/conversation/device-history-native.cjs').read({ row, app, session, guard() {} });
  assert.deepEqual(native.coverage.unresolvedTools, []);
  assert.deepEqual(native.snapshot.tools.map(tool => [tool.state, tool.result, tool.endedAt]),
    ['done', 'error', 'cancelled'].map(state => [state, state, endedAt]));
});

test('archived task activity accepts a new start when the provider declares the same ID again', () => {
  const call = { type: 'message', message: { role: 'assistant', stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'reused', name: 'read', arguments: {} }] } };
  const activity = type => ({ type: 'custom', customType: 'soduwork.task.tool',
    data: { event: { type, toolCallId: 'reused', toolName: 'read' } } });
  const completed = [call, activity('tool_execution_end'), activity('tool_execution_start')];
  assert.equal(archived(completed).state.tools.at(-1).state, 'done');
  const next = archived([...completed, call, activity('tool_execution_start')]);
  assert.equal(next.state.tools.at(-1).state, 'running');
});

test('trusted task cancellations retain their native receipt after reopening Pi history', () => {
  const acc = stream.create(), entries = [user('Continue the task')], messages = [];
  const ctx = { shared: { stream }, ref: 'receipt-test',
    piSession: { sessionId: 'receipt-test', agent: { state: { messages } },
      sessionManager: { appendMessage: message => entries.push({ type: 'message', message }) } },
    taskBinding: { taskIds: [], taskBindings: [] }, goal: { intent: 'chat' },
    prep: { model: {} }, acc, _emit() {} };
  const handle = require('../main/pi-session/session-handle').create(ctx);
  const reasons = ['access-change', 'output-limit', 'model-error'];
  const rows = reasons.map(cancelReason => ({ state: 'cancelled', cancelReason, isError: false }));
  rows.push({ state: 'cancelled', cancelReason: 'model-error', isError: true });
  require('../main/conversation/task-live-output').create(handle, 't').consume('dsh', rows.flatMap((fields, i) => [
    { seq: i * 2 + 1, kind: 'do', tool: 'write', callId: String(i), arguments: { path: 'example.txt' } },
    { seq: i * 2 + 2, kind: 'out', tool: 'write', callId: String(i), ...fields },
  ]));
  const receipts = messages.filter(message => message.role === 'toolResult');
  assert.deepEqual(receipts.slice(0, 3).map(message => message.details.soduWorkAccessChange.cancelReason), reasons);
  assert.equal(receipts[3].isError, true);
  assert.equal(receipts[3].details, undefined);
  const reopened = archived(entries, { completeHistory: true }).snapshot().tools;
  assert.deepEqual(reopened.map(tool => tool.state), ['cancelled', 'cancelled', 'cancelled', 'error']);
  assert.deepEqual(reopened.slice(0, 3).map(tool => tool.cancelReason), reasons);
  assert.equal(reopened[3].cancelReason, undefined);
});

test('legacy permission cancellations reopen while new preview outcomes require a false error flag', () => {
  const rows = [
    { cancelReason: 'access-change', state: 'cancelled' },
    { cancelReason: 'access-change', state: 'cancelled', isError: true },
    { cancelReason: 'output-limit', state: 'cancelled' },
    { cancelReason: 'model-error', state: 'cancelled' },
    { cancelReason: 'model-error', state: 'cancelled', isError: true },
    { cancelReason: 'untrusted', state: 'cancelled', isError: false },
  ];
  const entries = [user('Continue'), ...rows.flatMap(({ isError, ...cancellation }, i) => [
    { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: String(i), name: 'write', arguments: {} }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: String(i), toolName: 'write', content: [],
      ...(isError === undefined ? {} : { isError }), details: { soduWorkAccessChange: cancellation } } },
  ])];
  const tools = archived(entries, { completeHistory: true }).snapshot().tools;
  assert.deepEqual(tools.map(tool => tool.state), ['cancelled', 'cancelled', 'done', 'done', 'error', 'done']);
  assert.deepEqual(tools.slice(0, 2).map(tool => tool.cancelReason), ['access-change', 'access-change']);
  assert.ok(tools.slice(2).every(tool => !tool.cancelReason));
});

test('a late task failure corrects model-error cancellation without duplicating provider tool results', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-task-receipt-correction-'));
  const fixture = await create(root);
  t.after(async () => { await fixture.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const handle = await fixture.open(), id = 'task:t:late-error';
  handle.appendTaskTool({ type: 'tool_execution_start', toolCallId: id, toolName: 'write', args: { path: 'example.txt' } }, 't');
  handle.appendTaskTool({ type: 'tool_execution_end', toolCallId: id, toolName: 'write',
    state: 'cancelled', cancelReason: 'model-error', isError: false, result: { content: [] } }, 't');
  assert.equal(handle.snapshot().tools.at(-1).state, 'cancelled');
  const failed = { type: 'tool_execution_end', toolCallId: id, toolName: 'write', isError: true,
    result: { content: [{ type: 'text', text: 'Actual recorded write failure' }] } };
  handle.appendTaskTool(failed, 't');
  handle.appendTaskTool(failed, 't');
  assert.equal(handle.snapshot().tools.at(-1).state, 'error');
  assert.equal(handle.snapshot().tools.at(-1).cancelReason, undefined);
  assert.equal(fixture.requests.length, 0, 'Receipt correction must never prompt the model');
  handle.close();
  const archive = fixture.sdk.SessionManager.open(fixture.resumePath);
  const context = archive.buildSessionContext().messages;
  assert.equal(context.filter(message => message.role === 'toolResult' && message.toolCallId === id).length, 1);
  const corrections = context.filter(message => message.role === 'custom' && message.customType === 'soduwork.task.tool-correction');
  assert.equal(corrections.length, 1);
  assert.equal(corrections[0].display, false);
  const reopened = await fixture.open();
  assert.equal(reopened.snapshot().tools.at(-1).state, 'error');
  assert.equal(reopened.snapshot().tools.at(-1).result, 'Actual recorded write failure');
  assert.equal(reopened.snapshot().tools.at(-1).cancelReason, undefined);
  assert.equal(fixture.requests.length, 0);
  assert.equal((await reopened.submit('Continue after the recorded task failure', []).completion).ok, true);
  const wire = fixture.requests[0].messages;
  assert.equal(wire.filter(message => message.role === 'tool' && message.tool_call_id === id).length, 1);
  assert.match(JSON.stringify(wire), /Historical task receipt correction.*Actual recorded write failure/);
  assert.equal(fixture.requests.length, 1, 'Only the explicit follow-up may prompt the model');
  assert.equal(fs.existsSync(fixture.executed), false);
});

test('task receipt correction blocks continuation when either durable append fails', () => {
  for (const failMethod of ['appendCustomMessageEntry', 'appendCustomEntry']) {
    const acc = stream.create(), messages = [];
    const manager = { appendMessage() {}, appendCustomMessageEntry() {}, appendCustomEntry() {} };
    manager[failMethod] = () => { throw Error('Synthetic receipt storage failure'); };
    const ctx = { shared: { stream }, ref: 'receipt-test',
      piSession: { sessionId: 'receipt-test', agent: { state: { messages } }, sessionManager: manager },
      taskBinding: { taskIds: [], taskBindings: [] }, goal: { intent: 'chat' }, prep: { model: {} }, acc, _emit() {} };
    const handle = require('../main/pi-session/session-handle').create(ctx), toolCallId = 'task:t:failed';
    handle.appendTaskTool({ type: 'tool_execution_end', toolCallId, toolName: 'write',
      state: 'cancelled', cancelReason: 'model-error', isError: false, result: { content: [] } }, 't');
    assert.throws(() => handle.appendTaskTool({ type: 'tool_execution_end', toolCallId, toolName: 'write',
      isError: true, result: { content: [] } }, 't'), /receipt storage failure/);
    assert.equal(acc.snapshot().tools.at(-1).state, 'cancelled');
    assert.equal(messages.filter(message => message.role === 'toolResult').length, 1);
    assert.equal(messages.filter(message => message.role === 'custom').length, 0);
  }
});

test('hidden control prompts and merged continuations keep their raw owners across the restart boundary', () => {
  const entries = [user('First'), answer('A'), user('<soduwork-internal-output-continue>'), answer('B'), user('Next'), answer('C')];
  const expected = archived(entries, { completeHistory: true }).uiSnapshot({ messageLimit: 10, messageEnd: 5 });
  const view = archived(entries, { maxMessages: 3, archivePages: true }).uiSnapshot({ messageLimit: 10, messageEnd: 5 });
  assert.deepEqual(view.history.messageIndices, [0, 1, 3, 4]);
  assert.deepEqual(view.messages, expected.messages);
  assert.deepEqual(view.turnMetrics, expected.turnMetrics);
});

test('a joined Pi history page reports the final continuation only when it reaches the live tail', () => {
  const { continuationPrompt } = require('../main/pi-session/output-continuation');
  const cutoff = () => ({ type: 'message', message: { role: 'assistant', stopReason: 'length',
    content: [{ type: 'thinking', thinking: 'Unfinished reasoning' }] } });
  const prefix = [user('Create a report'), cutoff(), user(continuationPrompt(1, 'reasoning-limit')),
    cutoff(), user(continuationPrompt(2, 'start-file')),
    { type: 'message', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'report', name: 'write', arguments: { path: 'report.txt' } }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'report', toolName: 'write',
      content: [{ type: 'text', text: 'Saved' }] } }];
  for (const [ending, maxMessages, status] of [[answer('Report saved.'), 2, 'idle'], [cutoff(), 1, 'incomplete']]) {
    const acc = archived([...prefix, ending], { maxMessages, archivePages: true });
    const tail = acc.uiSnapshot();
    const messageEnd = tail.history.totalMessages;
    const joined = acc.uiSnapshot({ messageLimit: 10, messageEnd });
    assert.equal(joined.status, status);
    assert.equal(joined.statusText, tail.statusText);
    assert.deepEqual(joined.completion, tail.completion);
    assert.equal(joined.tools[0].state, 'done');
    assert.equal(joined.messages.at(-1).stopReason, ending.message.stopReason);
    if (status === 'idle') {
      // The earlier page includes the tool call but stops before its answer.
      const older = acc.uiSnapshot({ messageLimit: 10, messageEnd: messageEnd - 1 });
      assert.equal(older.completion.incompleteReason, 'reasoning-limit');
    }
  }
});

test('an intermediate archive page preserves legacy internal goal visibility before any scope checkpoints', () => {
  const entries = [user('Visible goal'), ...Array.from({ length: 12 }, () => answer('Internal execution details'))];
  const acc = archived(entries, { archivePages: true, maxMessages: 3, internalGoal: true });
  for (const end of [5, 10, 13]) {
    const page = acc.uiSnapshot({ messageLimit: 2, messageEnd: end });
    assert.doesNotMatch(JSON.stringify(page.messages), /Internal execution details/);
  }
});

test('resuming a long native Pi archive keeps all turns available to bounded history pages', { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-long-pi-resume-'));
  const fixture = await create(root);
  t.after(async () => { await fixture.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const archive = fixture.sdk.SessionManager.open(fixture.resumePath);
  const base = Date.UTC(2026, 0, 1);
  const assistant = archive.getEntries().find(row => row.message?.role === 'assistant').message;
  archive.appendMessage({ role: 'user', content: 'Long tool turn', timestamp: base });
  for (let i = 0; i < 260; i++) {
    const id = 'archived-' + i, timestamp = base + i * 5;
    archive.appendMessage({ ...assistant, content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'file-' + i } }],
      stopReason: 'toolUse', timestamp, completedAt: timestamp + 1 });
    archive.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false,
      content: [{ type: 'text', text: 'Result ' + i }], timestamp: timestamp + 2 });
  }
  archive.appendMessage({ ...assistant, content: [{ type: 'text', text: 'Finished long tool turn' }],
    timestamp: base + 2000, completedAt: base + 2500 });
  for (let i = 0; i < 879; i++) {
    const timestamp = base + (i + 1) * 10000;
    archive.appendMessage({ role: 'user', content: 'Question ' + i, timestamp });
    archive.appendMessage({ ...assistant, content: [{ type: 'text', text: 'Answer ' + i }],
      timestamp, completedAt: timestamp + 2500 });
  }
  const saved = fs.readFileSync(fixture.resumePath, 'utf8');
  const handle = await fixture.open();
  const tail = handle.uiSnapshot();
  assert.equal(handle.snapshot().messages.length, 240);
  assert.equal(tail.history.totalMessages, 2022);
  assert.equal(tail.history.totalTools, 260);
  assert.equal(tail.messages.length, 80);
  assert.equal(tail.history.messageEnd, 2022);
  const first = handle.uiSnapshot({ messageLimit: 80, messageEnd: 80 });
  assert.match(first.messages[0].text, /Create an isolated report/);
  assert.equal(first.tools[0].id, 'archived-0');
  assert.equal(first.tools.at(-1).id, 'archived-76');
  const metric = first.turnMetrics.find(row => row.fromMessage === 2);
  assert.equal(metric.elapsedMs, 2500);
  assert.equal(metric.tokens, 261 * 8);
  assert.equal(fixture.requests.length, 0);
  const sent = await handle.submit('Follow up after restart', []).completion;
  assert.equal(sent.ok, true, sent.reason);
  assert.equal(handle.uiSnapshot().history.totalMessages, 2024);
  const crossing = handle.uiSnapshot({ messageLimit: 260, messageEnd: 2024 });
  assert.deepEqual(crossing.history.messageIndices, Array.from({ length: 260 }, (_, index) => 1764 + index));
  assert.match(JSON.stringify(crossing.messages.at(-1)), /Fixture complete/);
  const previous = handle.uiSnapshot({ messageLimit: 80, messageEnd: 80 });
  assert.deepEqual(previous.messages, first.messages);
  const handover = handle.snapshot({ completeHistory: true });
  assert.equal(handover.archiveWindow, undefined);
  assert.match(handover.messages[0].text, /Create an isolated report/);
  assert.match(JSON.stringify(handover.messages.at(-1)), /Fixture complete/);
  assert.equal(handover.tools.length, 260);
  assert.deepEqual(handover.tools[0].args, { path: 'file-0' });
  assert.match(handover.tools[0].result, /Result 0/);
  assert.ok(handle.snapshot().archiveWindow, 'reading the handover leaves the live mirror bounded');
  assert.equal(fixture.requests.length, 1);
  assert.match(JSON.stringify(fixture.requests[0].messages), /Long tool turn/);
  assert.ok(fs.readFileSync(fixture.resumePath, 'utf8').startsWith(saved));
});
