'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { scope } = require('../main/platform-connections/runtime.cjs');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { runnerRefForDispatch } = require('../main/agent-runtime/runner-adapter');

const line = event => JSON.stringify(event) + '\n';
const tail = Array.from({ length: 122 }, (_, i) => ({
  seq: i + 4, kind: i % 2 ? 'say' : 'user', text: 'Visible ' + i, at: '2026-01-01T00:00:00Z',
}));
tail.push({ seq: 126, kind: 'thinking', text: 'private reasoning' },
  { seq: 127, kind: 'do', tool: 'write', arguments: { text: 'private payload' } },
  { seq: 128, kind: 'user', text: 'Last question', attachments: [{ path: '/private/path' }] },
  { seq: 129, kind: 'text', streamId: 's', delta: true, done: false, text: 'Final ' },
  { seq: 130, kind: 'text', streamId: 's', delta: true, done: true, text: 'answer' },
  { seq: 131, kind: 'text', streamId: 'incomplete', delta: true, text: 'private incomplete stream' },
  { seq: 132, kind: 'sys', text: 'private model metadata' },
  { seq: 133, kind: 'say', text: '<|DSML|invoke name="read">private tool protocol' });

function writeLarge(file) {
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeSync(fd, line({ seq: 1, kind: 'user', text: 'Original request' }) + line({ seq: 2, kind: 'say', text: 'Original response' }));
    fs.writeSync(fd, '{"kind":"out","text":"');
    const chunk = Buffer.alloc(1024 * 1024, 120);
    for (let i = 0; i < 128; i++) fs.writeSync(fd, chunk);
    fs.writeSync(fd, '","seq":3}\n');
  } finally { fs.closeSync(fd); }
}

test('all desktop Runner archives open a bounded desktop window without reading an oversized RPC frame', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oversized-runner-'));
  const app = { getPath: () => root }, owner = identity();
  let current = owner;
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  const history = require('../main/conversation/shared-history.cjs').create({ app, session: { findBySessionId: () => null },
    identityOf: () => current });
  t.after(async () => { await history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let pending = false;
  const rpc = t.mock.method(require('../main/runner-runtime'), 'rpc', async (op, args) => {
    assert.equal(op, 'job.has'); assert.equal(args.admissionKey, 'dispatch:' + args.ref);
    return { ok: true, data: { admissionKey: args.admissionKey, admissionDurable: true,
      bootId: 'isolated', inflight: false, localWorkPending: false, localAdmissionsPending: pending } };
  });
  const taskId = 'chat-upgraded-archive', storage = path.join(root, 'runner', 'data', 'local-runs');
  fs.mkdirSync(storage, { recursive: true });
  const fixture = path.join(storage, 'fixture');
  writeLarge(fixture);
  const lengthBeforeTail = fs.statSync(fixture).size;
  fs.appendFileSync(fixture, tail.map(line).join(''));
  async function checkDraft(view, row) {
    const mainFrame = {}, sender = { mainFrame };
    view.attachedWindow = { webContents: sender };
    const broker = require('../main/pi-session/open-session-workdir.cjs').create({ app, session: {
      get: () => view, indexedHistoryRow: () => row, archivedConversation: () => row,
    } });
    const draft = () => broker({ sender, senderFrame: mainFrame }, view.ref, 'new-chat');
    assert.equal((await draft()).ok, true);
    pending = true;
    assert.equal((await draft()).ok, false, 'queue changes need no archive rewrite');
    pending = false;
    assert.equal((await draft()).ok, true);
  }
  for (const cli of [...catalog.runnerRuntimes().map(item => item.id), 'claude', 'harness2']) {
    const id = runnerRefForDispatch('chat:' + taskId + ':' + cli);
    const folder = path.join(storage, id), file = path.join(folder, 'events.jsonl'), metaFile = path.join(folder, 'meta.json');
    fs.mkdirSync(folder); fs.renameSync(fixture, file);
    const meta = { ref: id, cli, taskId, seq: 133, state: 'done', ws: root };
    fs.writeFileSync(metaFile, JSON.stringify(meta)); // 1.13.13 can lack eventDestination.
    const [row] = await history.register([{ id, path: id, cwd: root, adapterId: cli,
      creator: { account: 'one', hub: owner.hub }, workOwner: scope(owner) }]);
    const open = () => history.open(id, { historyPreview: true, allowContinuation: true });
    let view = await open(), snapshot = view.snapshot();
    assert.equal(snapshot.historyRecovery.reasonCode, 'HISTORY_TOO_LARGE', cli);
    assert.equal(snapshot.execution.canContinueOnDevice, false, cli);
    assert.equal(snapshot.messages.length, 100);
    assert.deepEqual(snapshot.messages.slice(-2).map(m => m.text), ['Last question', 'Final answer']);
    assert.deepEqual(snapshot.tools, []);
    assert.doesNotMatch(JSON.stringify(snapshot), /private reasoning|private payload|private\/path|private incomplete|private model|private tool/);
    const page = await view.loadHistory({ messageEnd: 24, messageLimit: 100 });
    assert.equal(page.messages[0].text, 'Visible 0', cli);
    assert.equal((await view.send('do not dispatch')).ok, false);
    await view.close();
    assert.equal(await history.store.deviceHistory(id), null);
    await assert.rejects(history.read(id, { accountOnly: true }), { code: 'HISTORY_TOO_LARGE' });
    if (cli === 'codex') {
      view = await open(); await checkDraft(view, row); await view.close();
      pending = true; view = await open();
      assert.equal(view.snapshot().historyRecovery.reasonCode, 'RUNNER_HISTORY_BUSY');
      assert.equal(view.snapshot().execution.canContinueOnDevice, false); await view.close(); pending = false;
      view = await open(); current = identity('two');
      assert.throws(() => view.snapshot()); await assert.rejects(view.loadHistory({ messageLimit: 80 }));
      const shared = await open();
      assert.deepEqual(shared.snapshot().messages.slice(-2).map(m => m.text), ['Last question', 'Final answer']);
      assert.equal(shared.snapshot().execution.canContinueOnDevice, false);
      assert.equal((await shared.loadHistory({ messageEnd: 24, messageLimit: 100 })).messages[0].text, 'Visible 0');
      await shared.close(); current = owner; await view.close();
      for (const patch of [{ eventDestination: 'hub' }, { taskId: 'chat-unrelated' }, { cli: 'qwen' },
        { taskId: 'private-requirement' }]) {
        fs.writeFileSync(metaFile, JSON.stringify({ ...meta, ...patch }));
        await assert.rejects(open(), error => error.code !== 'HISTORY_TOO_LARGE', JSON.stringify(patch));
      }
      for (const state of ['queued', 'running']) {
        fs.writeFileSync(metaFile, JSON.stringify({ ...meta, state }));
        const waiting = await open(), snapshot = waiting.snapshot();
        assert.equal(snapshot.execution.canContinueOnDevice, false);
        assert.notEqual(snapshot.historyRecovery?.reasonCode, 'HISTORY_TOO_LARGE');
        assert.deepEqual(snapshot.messages, []); await waiting.close();
      }
      // Old Runner archives persisted only conversationMode for goal runs.
      fs.writeFileSync(metaFile, JSON.stringify({ ...meta, conversationMode: 'goal' }));
      view = await open();
      assert.deepEqual(view.snapshot().messages.map(({ role, text }) => [role, text]),
        tail.filter(event => event.kind === 'user').map(event => ['user', event.text]));
      await view.close();
      fs.writeFileSync(metaFile, JSON.stringify({ ...meta, eventDestination: 'local' }));
      await history.register([{ ...row, taskRef: 'protected-task' }]);
      const withTask = await open();
      assert.equal(withTask.snapshot().messages.at(-1).text, 'Final answer');
      assert.equal(withTask.snapshot().execution.canContinueOnDevice, false);
      await withTask.close();
    }
    if (cli === 'qwen') {
      const saved = await history.store.saveDeviceHistory(id, {
        snapshot: { messages: [{ role: 'user', text: 'Verified SQLite copy' }], tools: [] },
        coverage: { complete: true, sources: [{ id, adapterId: cli, revision: '2' }] },
      }, { expectedRevision: row.replicaRevision });
      assert.equal(saved.ok, true);
      const before = await history.store.deviceHistory(id);
      view = await open(); snapshot = view.snapshot();
      assert.deepEqual(snapshot.messages.map(m => m.text), ['Verified SQLite copy']);
      await checkDraft(view, row);
      assert.equal(snapshot.historyRecovery.reasonCode, 'HISTORY_TOO_LARGE');
      assert.equal(snapshot.execution.canContinueOnDevice, false);
      await view.close(); assert.equal((await history.store.deviceHistory(id)).digest, before.digest);
    }
    if (cli === 'harness2') {
      fs.truncateSync(file, lengthBeforeTail);
      fs.writeFileSync(metaFile, JSON.stringify({ ...meta, seq: 3, eventDestination: 'local' }));
      view = await open();
      assert.deepEqual(view.snapshot().messages.map(m => m.text), ['Original request', 'Original response']);
      await view.close();
    }
    fs.renameSync(file, fixture);
  }
  assert.ok(rpc.mock.calls.length > 0 && rpc.mock.calls.every(call => call.arguments[0] === 'job.has'));
});

test('separator bytes in a large on-disk journal preserve normal compact Runner replay', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-compact-')), app = { getPath: () => root };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'compact-journal', folder = path.join(root, 'runner', 'data', 'local-runs', id);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'events.jsonl'), fd = fs.openSync(file, 'wx');
  const maxBytes = require('../main/conversation/device-history-native.cjs').MAX_BYTES;
  const text = 'x'.repeat(64 * 1024);
  let seq = 0, compact = 0;
  try {
    while (compact < maxBytes - 16) {
      const fixed = JSON.stringify({ seq: ++seq, kind: 'sys', text: '' });
      const length = Math.min(text.length, maxBytes - 16 - compact - fixed.length);
      if (length < 0) { seq--; break; }
      const event = JSON.stringify({ seq, kind: 'sys', text: text.slice(0, length) });
      compact += event.length;
      fs.writeSync(fd, event.replaceAll(',', ', ').replaceAll(':', ': ') + '\n');
    }
  } finally { fs.closeSync(fd); }
  assert.ok(fs.statSync(file).size > maxBytes && compact <= maxBytes);
  fs.writeFileSync(path.join(folder, 'meta.json'), JSON.stringify({ ref: id, cli: 'kimi', eventDestination: 'local',
    taskId: 'chat-fixture', seq, state: 'done' }));
  const limitFor = await require('../main/conversation/oversized-runner-history.cjs').assertFits(app, id, 'kimi');
  const rows = limitFor(0);
  assert.ok(rows >= 1 && rows < 200);
  assert.ok(rows * (64 * 1024 + 100) < 4 * 1024 * 1024);
});

test('compact count matches the strict reader at every scalar split', () => {
  const valid = [
    '{"seq": 1, "n": [1.0, -0, 1e+20, 1e-07], "s": "你好😀"}',
    '{"seq": 2, "s":"\\u000b\\u0008\\u0061\\/\\uD800\\uDFFF\\uD800x\\r\\n\\t\\\\\\""}',
  ];
  const encoded = Buffer.from(valid.join('\r\n') + '\n');
  const expected = valid.reduce((n, value) => n + Buffer.byteLength(JSON.stringify(JSON.parse(value))), 0);
  for (let step = 1; step < 32; step++) {
    const counter = require('../main/conversation/runner-compact-bytes.cjs').create();
    for (let at = 0; at < encoded.length; at += step) counter.write(encoded.subarray(at, at + step));
    assert.equal(counter.write(Buffer.alloc(0), true), expected, 'split ' + step);
  }
});

test('one large supported Runner event retains its full native cursor and digest', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-single-frame-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, id = 'single-event-test', adapterId = 'opencode';
  const folder = path.join(root, 'runner', 'data', 'local-runs', id), file = path.join(folder, 'events.jsonl');
  fs.mkdirSync(folder, { recursive: true });
  const events = Array.from({ length: 603 }, (_, index) => ({ seq: index + 1, kind: 'sys', text: 'Diagnostic' }));
  events[0] = { seq: 1, kind: 'user', text: 'Original question' };
  const large = 301;
  events[large] = { seq: large + 1, kind: 'out', text: 'Output retained with native metadata' };
  events[large + 1] = { seq: large + 2, kind: 'step', tool: 'Plan', text: 'Whole answer' };
  events[602] = { seq: 603, kind: 'say', text: 'Whole answer' };
  const bytes = 8 * 1024 * 1024;
  fs.writeFileSync(file, events.slice(0, large).map(line).join('') +
    JSON.stringify(events[large]).slice(0, -1) + ',"details":"');
  const chunk = Buffer.alloc(1024 * 1024, 120);
  for (let n = 0; n < 8; n++) fs.appendFileSync(file, chunk);
  fs.appendFileSync(file, '"}\n' + events.slice(large + 1).map(line).join(''));
  const limits = [];
  let reclaimed = false;
  const runtime = { async rpc(_op, { since, limit }) {
    limits.push(limit);
    const items = events.slice(since, since + limit).map(event => event.seq === large + 1 ?
      { ...event, details: 'x'.repeat(bytes) } : event);
    const cursor = reclaimed ? { last: items.at(-1)?.seq ?? since } : { seq: events.length, status: 'done' };
    return { ok: true, data: { ok: true, ref: id, ...cursor, items } };
  } };
  const native = require('../main/conversation/device-history-native.cjs');
  const options = { app, row: { id, adapterId }, session: {}, runtime, guard() {} };
  const body = await native.read(options);
  assert.equal(body.coverage.complete, true);
  assert.equal(body.coverage.sources[0].revision, '603');
  assert.match(body.coverage.sources[0].journalDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(body.snapshot.messages.map(m => m.text || m.blocks[0].text), ['Original question', 'Whole answer', 'Whole answer']);
  assert.equal(body.snapshot.tools[0].result, events[large].text);
  assert.deepEqual(limits, [200, 101, 1, 200, 200]);
  reclaimed = true;
  const reopened = await native.read({ ...options, previousSources: body.coverage.sources });
  assert.deepEqual(reopened.coverage.sources, body.coverage.sources);
  assert.equal(reopened.coverage.sources[0].planStatusVersion, 1);
  assert.equal(reopened.snapshot.messages[1].nativeStatusOnly, true);
  const { conversationTranscriptMessages } = require('../main/conversation/conversation-transcript.cjs');
  assert.deepEqual(conversationTranscriptMessages(reopened.snapshot.messages), [
    { role: 'user', text: 'Original question' }, { role: 'assistant', text: 'Whole answer' },
  ]);
});

test('a bounded desktop journal reads completed local text without RPC or account authorization', async t => {
  const { readDesktopMessages } = require('../main/conversation/oversized-runner-history.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-desktop-runner-'));
  const app = { getPath: () => root }, cli = 'codex', taskId = 'chat-old-desktop';
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = runnerRefForDispatch('chat:' + taskId + ':' + cli);
  const folder = path.join(root, 'runner', 'data', 'local-runs', id);
  fs.mkdirSync(folder, { recursive: true });
  const journal = path.join(folder, 'events.jsonl'), receipt = path.join(folder, 'meta.json');
  const row = { id, adapterId: cli, path: id, historyProtection: 'account', taskId: 'local-task' };
  const events = [
    { seq: 1, kind: 'user', text: 'question', attachments: [{ path: 'private-file' }] },
    { seq: 2, kind: 'thinking', text: 'private reasoning' },
    { seq: 3, kind: 'do', arguments: { token: 'private argument' } },
    { seq: 4, kind: 'text', streamId: 'answer', delta: true, text: 'first ' },
    { seq: 5, kind: 'text', streamId: 'answer', delta: true, text: 'second', done: true },
    { seq: 6, kind: 'text', streamId: 'unfinished', text: 'private draft', delta: true },
    { seq: 7, kind: 'say', text: '<|DSML|invoke name="read">private protocol' },
    { seq: 8, kind: 'user', text: 'follow-up' }, { seq: 9, kind: 'say', text: 'answer' },
  ];
  const body = events.map(line).join('');
  const save = patch => fs.writeFileSync(receipt, JSON.stringify({ ref: id, cli, taskId, state: 'done', seq: 9, ...patch }));
  const rpc = t.mock.method(require('../main/runner-runtime'), 'rpc', () => { throw Error('unexpected RPC'); });
  const auth = t.mock.method(require('../main/conversation/history-access'), 'assertDeviceReadable', () => { throw Error('unexpected auth'); });
  const expected = [{ role: 'user', text: 'question' }, { role: 'assistant', text: 'first second' },
    { role: 'user', text: 'follow-up' }, { role: 'assistant', text: 'answer' }];
  fs.writeFileSync(journal, body);
  save();
  assert.deepEqual(await readDesktopMessages(app, row), expected);
  save({ eventDestination: 'local' });
  assert.deepEqual(await readDesktopMessages(app, row), expected);
  for (const patch of [{ deleted: true }, { cached: true }, { deviceTransferId: 'x' }, { path: '/some/path' },
    { historyAliasIds: ['earlier'] }, { adapterId: 'pi' }, { id: '../other' }])
    assert.deepEqual(await readDesktopMessages(app, { ...row, ...patch }), []);
  for (const patch of [{ eventDestination: 'hub' }, { ref: 'another' }, { cli: 'opencode' }, { taskId: 'chat-other' },
    { taskId: 'work' }, { state: 'running' }, { seq: 10 }, { detached: true }, { conversationMode: 'goal' }, { failureKind: 'history_storage' }]) {
    save(patch);
    assert.deepEqual(await readDesktopMessages(app, row), [], JSON.stringify(patch));
  }
  save();
  for (const invalid of [body.slice(0, -1), body.replace(line(events[3]), ''), body + 'invalid\n', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    fs.writeFileSync(journal, invalid);
    assert.deepEqual(await readDesktopMessages(app, row), []);
  }
  fs.writeFileSync(journal, body);
  let checks = 0;
  assert.deepEqual(await readDesktopMessages(app, row, () => {
    if (++checks === 2) save({ state: 'running' });
  }), []);
  save();
  await assert.rejects(readDesktopMessages(app, row, () => { throw Error('cancelled'); }), /cancelled/);
  const original = path.join(folder, 'other');
  fs.renameSync(journal, original);
  fs.linkSync(original, journal);
  assert.deepEqual(await readDesktopMessages(app, row), []);
  fs.unlinkSync(journal);
  fs.symlinkSync(original, journal);
  assert.deepEqual(await readDesktopMessages(app, row), []);
  assert.equal(rpc.mock.callCount(), 0);
  assert.equal(auth.mock.callCount(), 0);
});
