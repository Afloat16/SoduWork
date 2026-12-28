'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const journal = require('../main/conversation/task-output-journal');
const replay = require('../main/conversation/requirement-runner-history.cjs');
const { window, create } = require('../main/conversation/requirement-history-preview.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-requirement-receipt-')), ref = 'native-runner';
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = journal.journalPath({ getPath: () => root }, ref);
  fs.mkdirSync(path.dirname(file));
  const events = [
    { seq: 1, kind: 'user', text: 'first' }, { seq: 2, kind: 'thinking', streamId: 'reason:first', text: 'thought' },
    { seq: 3, kind: 'do', tool: 'read' }, { seq: 4, kind: 'do', tool: 'write' },
    { seq: 5, kind: 'text', streamId: 'answer:first', text: 'answer' },
    { seq: 6, kind: 'user', text: 'next' },
  ];
  const sources = [{ id: ref, adapterId: 'qwen', revision: '6', journalDigest: crypto.createHash('sha256')
    .update(events.map(item => JSON.stringify(item, Object.keys(item).sort()) + '\n').join('')).digest('hex') }];
  const snapshot = { messages: [
    { id: ref + ':1', role: 'user', text: 'first', sentAt: 100 },
    { id: ref + ':1:1:thinking:reason:first', role: 'assistant', blocks: [{ kind: 'thinking', text: 'thought' }], done: true },
    { id: ref + ':1:1:text:answer:first', role: 'assistant', blocks: [{ kind: 'text', text: 'answer' }], done: true, completedAt: 500 },
    { id: ref + ':6', role: 'user', text: 'next', sentAt: 600 },
  ], tools: [3, 4].map(seq => ({ id: ref + ':' + ref + ':' + seq, after: 1, name: 'native', args: {}, result: 'receipt', state: 'done' })) };
  return { root, ref, file, events, body: { snapshot, coverage: { complete: true, sources } },
    append(...rows) { fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join('')); },
    project() { return replay.project(this.body, root, replay.generation(root, [ref])); } };
}

const card = (after, key) => ({ kind: 'message', role: 'assistant', taskId: 'req', after,
  text: 'Accepted', completedAt: 800, taskOutputKey: key });

test('only an empty requirement preview waiting for a busy Runner requests an automatic retry', async t => {
  const f = fixture(t), app = { getPath: () => f.root };
  const user = require('./helpers/platform-session-fixture.cjs').identity();
  const captured = require('../main/conversation/history-access').actor(app, user);
  const store = require('../main/conversation/replica-store.cjs').create(':memory:');
  const cache = require('../main/conversation/history-preview-cache.cjs').create();
  t.after(() => { cache.clear(); store.close(); });
  const [row] = store.register([{ id: f.ref, adapterId: 'qwen', taskId: 'req', nativeSessionStarted: true,
    creator: { account: 'one', hub: user.hub }, workOwner: captured.owner, workOnly: true, historyProtection: 'account' }]);
  const open = materialize => create({ app, row, captured, currentActor: () => captured, store, cache, materialize });
  for (const code of ['NATIVE_HISTORY_MISSING', 'NATIVE_HISTORY_UNAVAILABLE', 'RUNNER_HISTORY_BUSY']) {
    const view = await open(async () => { throw Object.assign(Error('unavailable'), { code }); });
    const snapshot = view.uiSnapshot();
    assert.equal(snapshot.messages.length, 0);
    assert.equal(snapshot.execution.canContinueOnDevice, false);
    assert.equal(snapshot.historyRecovery.retryable, code === 'RUNNER_HISTORY_BUSY' ? true : undefined);
    assert.deepEqual(view.snapshot().historyRecovery, snapshot.historyRecovery);
    await view.close();
  }
  const busy = Object.assign(Error('busy'), { code: 'RUNNER_HISTORY_BUSY' });
  await assert.rejects(open(async () => { throw Object.assign(Error('denied'), { code: busy.code, historyAccessFailure: true }); }),
    { historyAccessFailure: true });
  const recovered = await open(async () => {
    // A concurrent writer can publish a readable snapshot before the generation recheck.
    assert.equal(store.saveDeviceHistory(row.id, f.body, { expectedRevision: row.replicaRevision }).ok, true);
    throw busy;
  });
  assert.equal(recovered.uiSnapshot().messages[0].text, 'first');
  assert.equal(recovered.uiSnapshot().historyRecovery?.retryable, undefined);
  await recovered.close();
});

test('terminal requirement cards reopen and page in the same turn even after the Runner archive is removed', t => {
  const f = fixture(t);
  f.append(card(6, 'acceptance-analysis:v1:real'), card(6, 'acceptance-analysis:v1:real'));
  const saved = f.project(), last = window(saved, 1);
  assert.equal(last.total, 5);
  assert.equal(last.items[0].taskOutputKey, 'acceptance-analysis:v1:real');
  assert.deepEqual(last.items[0].blocks, [{ kind: 'text', text: 'Accepted' }]);
  assert.deepEqual(last.turnMetrics, [{ fromMessage: 3, toMessage: 4, elapsedMs: 200, tokens: null }]);
  assert.equal(window(saved, 2, last.start).items.at(-1).text, 'next');
  const old = replay.generation(f.root, [f.ref]);
  f.append(card(6, 'acceptance-result:second'));
  assert.throws(() => replay.project(f.body, f.root, old), /已更新/);
  assert.equal(f.project().snapshot.messages.at(-1).taskOutputKey, 'acceptance-result:second');
});

test('legacy native digest places a sidecar card and tool between native calls sharing the same message index', t => {
  const f = fixture(t);
  const directory = path.join(f.root, 'runner/data/local-runs', f.ref);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'events.jsonl');
  fs.writeFileSync(file, f.events.map(row => JSON.stringify(row) + '\n').join(''));
  const result = 'r'.repeat(20000);
  f.append(card(3, 'acceptance-result:mid'), { kind: 'tool', after: 3,
    event: { type: 'tool_execution_start', toolName: 'write', toolCallId: 't', args: { path: 'output' } } },
  { kind: 'tool', after: 5, event: { type: 'tool_execution_end', toolName: 'write', toolCallId: 't',
    result: { content: [{ type: 'text', text: result }] } } });
  const saved = f.project(), full = saved.snapshot, page = window(saved, 4);
  assert.deepEqual(full.messages.map(x => x.taskOutputKey || x.text || x.blocks[0].text),
    ['first', 'thought', 'acceptance-result:mid', 'answer', 'next']);
  assert.deepEqual(full.tools.map(t => t.after), [1, 2, 2]);
  assert.equal(full.tools[1].result, result);
  assert.equal(full.tools[1].startedAt, 0);
  assert.equal(page.items.flatMap(item => item.historyTools).find(tool => tool.id === 't').detailsDeferred, true);
  fs.appendFileSync(file, '\n'); // A later append after the verified prefix is harmless.
  assert.equal(f.project().taskOutputIncomplete, false);
  fs.writeFileSync(file, JSON.stringify({ ...f.events[0], text: 'replaced archive' }) + '\n');
  assert.equal(f.project().taskOutputIncomplete, true);
  assert.equal(f.project().snapshot.messages.length, 4);
});

test('new snapshots locate interior controlled messages without reading a native stream archive', t => {
  const f = fixture(t);
  f.body.snapshot.messages.forEach((row, i) => { row.nativeSequence = [1, 2, 5, 6][i]; });
  f.append(card(2, 'acceptance-result:mid'), card(6, 'acceptance-result:end'));
  assert.deepEqual(f.project().snapshot.messages.filter(row => row.taskOutputKey).map(row => row.taskOutputKey),
    ['acceptance-result:mid', 'acceptance-result:end']);
});

test('a tool-heavy message retains every card while deferring payloads beyond its transport budget', () => {
  const tools = Array.from({ length: 400 }, (_, i) => ({ id: 'op-' + i, after: 0, name: 'read',
    state: 'done', args: { path: 'sample.txt' }, result: 'x'.repeat(8000) }));
  const body = { digest: 'saved', coverage: { complete: true }, snapshot: { messages: [
    { role: 'assistant', blocks: [{ kind: 'text', text: 'done' }], done: true }], tools } };
  const page = window(body, 100);
  assert.equal(page.items[0].historyTools.length, 400);
  assert.equal(page.items[0].historyTools[0].detailsDeferred, true);
  assert.equal(body.snapshot.tools[0].result.length, 8000);
  assert.ok(page.bytes < 128 * 1024);
});

test('a fresh requirement projection persists stream positions, native tools, and provider timing for cold display', async t => {
  const f = fixture(t);
  const items = [
    { seq: 1, kind: 'user', text: 'first', sentAt: 100 },
    { seq: 2, kind: 'step', tool: 'Plan', text: 'status only' },
    { seq: 3, kind: 'text', text: 'done', streamId: 'answer', done: true, at: 400 },
    { seq: 4, kind: 'do', tool: 'Write', toolKind: 'edit', callId: 'write', arguments: { path: 'x' }, at: 450 },
    { seq: 5, kind: 'out', tool: 'Write', callId: 'write', text: 'ok', at: 475 },
    { seq: 6, kind: 'usage', usageScope: 'turn', usage: { input: 6, output: 3 } },
  ];
  const body = await require('../main/conversation/device-history-native.cjs').read({
    app: { getPath: () => f.root }, session: {}, row: { id: f.ref, adapterId: 'qwen', taskId: 'req' }, guard() {},
    runtime: { rpc: async () => ({ ok: true, data: { ref: f.ref, seq: items.length, items } }) },
  });
  assert.equal(body.coverage.sources[0].requirementPresentation, 1);
  const snapshot = replay.project(body, f.root, replay.generation(f.root, [f.ref])).snapshot;
  assert.deepEqual(snapshot.messages.map(m => m.nativeSequence), [1, 3]);
  assert.equal(snapshot.messages[1].usage.output, 3);
  assert.equal(snapshot.tools[0].after, 1);
  assert.deepEqual([snapshot.tools[0].toolKind, snapshot.tools[0].startedAt, snapshot.tools[0].endedAt], ['edit', 450, 475]);
});
