'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../../main/agent-runtime/runtime-catalog');
const { scope } = require('../../main/platform-connections/runtime.cjs');
const { runnerRefForDispatch } = require('../../main/agent-runtime/runner-adapter');

const builtins = require('../../../hub-backend/app/agent_catalog.json');
const custom = { id: 'custom-upgrade', displayName: 'Custom ACP', transport: 'runner', modelMode: 'managed',
  goalMode: 'none', group: 'more', order: 200, accessControl: { schema: 'soduwork.access-policy/v1',
    supported: false, modes: [], approval: '', sandbox: false } };
const withCustom = catalog.createRuntimeCatalog({ ...builtins, agents: [...builtins.agents, custom] });
const retired = ['claude', 'harness2'];
const texts = snapshot => snapshot.messages.map(row => row.text || row.blocks?.map(block => block.text).join(''));

// A cold Runner is represented at its RPC boundary. Nothing is allocated in
// the desktop bridge before opening the old journal. The production client
// owns the history reader, SQLite, segment migration, authorization and send.
async function setup(t, fixture, cli, runtimeCatalog = catalog) {
  const runs = new Map(), writes = [], queued = new Set();
  let f;
  const add = (adapterId, ref, prompt, answer, taskId = 'chat-' + randomUUID()) => {
    const run = { ref, cli: adapterId, taskId, workDir: f.root, state: 'done',
      ...require('./runner-access.cjs').interactiveGrant(adapterId, f.root),
      started: 1700000000, ended: 1700000001, round: 0, items: [] };
    runs.set(ref, run);
    append(run, prompt, answer);
    return run;
  };
  function append(run, prompt, answer) {
    run.round++;
    for (const [kind, text] of [['user', prompt], ['say', answer]]) {
      run.items.push({ kind, text, seq: run.items.length + 1, round: run.round,
        seg: 1, at: run.started + run.round, done: true });
    }
  }
  const runtime = { async rpc(op, input) {
    const run = runs.get(input.ref);
    if (op === 'runtime.sessions') return { ok: true, data: { runs: [...runs.values()].map(({ items, ...row }) =>
      ({ ...row, seq: items.length })) } };
    if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: true, models: [{ id: 'fixture-model' }] } };
    if (op === 'runtime.detect') return require('./runner-access.cjs').runnerDetected(input.key, runtimeCatalog);
    if (op === 'job.has') return { ok: true, data: { has: Boolean(run), inflight: false, persisted: Boolean(run),
      localWorkPending: false, localAdmissionsPending: queued.has(input.ref),
      admissionDurable: true, bootId: 'fixture-boot', admissionKey: input.admissionKey } };
    if (op === 'job.session') {
      if (!run) return { ok: true, data: { ref: input.ref, ok: false, code: 'NATIVE_HISTORY_MISSING', items: [] } };
      const { items, ...metadata } = run;
      return { ok: true, data: { ...metadata, ok: true, status: run.state, seq: items.length,
        items: items.filter(row => row.seq > (input.since || 0)).slice(0, input.limit || 500) } };
    }
    if (op === 'job.comment') {
      assert.ok(run, 'a native follow-up must target an existing journal');
      writes.push({ op, ref: input.ref, cli: input.cfg.local_cli, text: input.text });
      append(run, input.text, 'Reply to follow-up');
      return { ok: true, data: { ok: true } };
    }
    if (op === 'job.dispatch') {
      const ref = runnerRefForDispatch(input.dispatchId);
      assert.equal(runs.has(ref), false, 'a new dispatch must not overwrite an existing journal');
      writes.push({ op, ref, cli: input.cli, text: input.ctx.conversationUserText });
      add(input.cli, ref, input.ctx.conversationUserText, 'Reply to follow-up', input.task.id);
      return { ok: true, data: { ok: true, ref } };
    }
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    throw Error('Unexpected upgrade fixture RPC ' + op);
  } };
  // The device-history reader and the live Agent adapter share the same local Runner.
  t.mock.method(require('../../main/runner-runtime'), 'rpc', runtime.rpc);
  f = await fixture(t, runtimeCatalog.runtime(cli) || { id: cli }, false, undefined, { runtime, catalog: runtimeCatalog });
  const owner = await f.identity();
  const register = (id, adapterId) => {
    // 1.13.13 recorded the creator binding even with no selected memories.
    require('../../main/conversation/session-memory').bind(f.app, id, owner, [], true);
    return f.installed.deviceHistory.register([{
      id, adapterId, path: id, cwd: f.root, count: 2, workOwner: scope(owner),
      creator: { account: 'fixture-account-a', hub: owner.hub },
    }]);
  };
  return { ...f, add, register, writes, owner, queued };
}

function register(fixture) {
  for (const id of [...catalog.runnerRuntimes().map(row => row.id), custom.id, ...retired]) {
    const isRetired = retired.includes(id);
    test('cold Runner upgrade IPC: ' + id + ' previews old turns and continues the same chat', async t => {
      const f = await setup(t, fixture, id, id === custom.id ? withCustom : catalog);
      const ref = randomUUID(), old = f.add(id, ref, 'Saved question', 'Saved answer');
      await f.register(ref, id);
      const view = await f.openInstalled({ chatId: ref, historyIntent: 'view' });
      assert.equal(view.ok, true, view.reason);
      assert.equal(view.snapshot.execution.readOnly, true);
      assert.equal(view.snapshot.execution.canContinueOnDevice, true);
      assert.deepEqual(texts(view.snapshot), ['Saved question', 'Saved answer']);
      assert.deepEqual(f.writes, []);
      await f.bridge.get(view.ref).close();
      // Active runtimes can resume the native journal. Retired runtimes use a
      // supported replacement explicitly selected in the history preview.
      const selected = isRetired ? 'qwen' : id;
      const opened = await f.openInstalled({ chatId: ref, ...(isRetired
        ? { historyIntent: 'continue', adapterId: selected, modelName: 'fixture-model' } : {}) });
      if (id === 'freehand' && process.platform === 'win32') {
        assert.equal(opened.ok, false);
        assert.match(opened.reason, /FreeHand.*macOS.*Linux/);
        assert.deepEqual(f.writes, [], 'Windows can preview the imported history but cannot run FreeHand');
        return;
      }
      assert.equal(opened.ok, true, opened.reason);
      const handle = f.bridge.get(opened.ref);
      assert.equal(handle.sessionId, ref);
      assert.equal(handle.adapterId, selected);
      assert.deepEqual(f.writes, []);
      const sent = await f.send(handle, 'My follow-up', f.event);
      assert.equal(sent.accepted, true, sent.reason);
      assert.deepEqual(f.writes, [{ op: isRetired ? 'job.dispatch' : 'job.comment',
        ref: handle.nativeSessionId, cli: selected, text: 'My follow-up' }]);
      assert.equal(handle.nativeSessionId === ref, !isRetired);
      assert.equal(old.round, isRetired ? 1 : 2);
      assert.ok(texts(handle.snapshot()).includes('Saved answer'));
      assert.ok(texts(handle.snapshot()).includes('Reply to follow-up'));
    });
  }

  registerContinuation(fixture);
}

// Give the archive scan its own file-level timeout without reducing coverage.
function registerOversized(fixture) {
  test('oversized local Runner text survives registration, memory, Hub and account changes without inheriting execution', async t => {
    const f = await setup(t, fixture, 'opencode'), history = f.installed.deviceHistory;
    const runtime = require('../../main/platform-connections/runtime.cjs');
    const { hub } = f.owner, clientId = 'retired-device';
    const owner = runtime.legacyScope(hub, clientId, f.owner);
    const root = path.join(f.root, 'runner', 'data', 'local-runs');
    const bindings = path.join(f.root, 'session-memory-bindings');
    const saveRoute = sourceClientId => {
      const outbox = require('../../main/conversation/account-sync-store').create(
        path.join(f.root, 'account-conversations-sync', 'outbox.json'));
      const route = JSON.stringify([hub, 'account:fixture-account-a', 'replacement-device']);
      try { outbox.saveDirectory(route, [{ id: 'directory-row', sourceClientId }], 1); }
      finally { outbox.close(); }
    };
    saveRoute(clientId);
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(bindings, { recursive: true });
    const template = path.join(root, 'fixture-journal');
    const fd = fs.openSync(template, 'wx');
    try {
      const chunk = Buffer.alloc(1024 * 1024, 120);
      fs.writeSync(fd, '{"seq":1,"kind":"out","text":"');
      for (let n = 0; n < 128; n++) fs.writeSync(fd, chunk);
      fs.writeSync(fd, '"}\n{"seq":2,"kind":"user","text":"Saved original question"}\n' +
        '{"seq":3,"kind":"say","text":"Saved original answer"}\n');
    } finally { fs.closeSync(fd); }
    const visible = ['Saved original question', 'Saved original answer'];
    const list = () => history.page({ refresh: true });
    const page = (ref, options) => f.handlers.get('pi-session-snapshot')(f.event, ref, options);
    async function assertHidden(op) {
      let reply;
      try { reply = await op(); } catch (error) { reply = { ok: false, reason: error.message }; }
      assert.equal(reply.ok, false);
      assert.equal(reply.snapshot, undefined);
      assert.equal(reply.cwd, undefined);
      assert.doesNotMatch(JSON.stringify(reply), /Saved original (?:question|answer)/);
    }
    const ids = [...catalog.runnerRuntimes().map(item => item.id), ...retired];
    for (const cli of ids) {
      const taskId = 'chat-' + randomUUID(), id = runnerRefForDispatch('chat:' + taskId + ':' + cli);
      const dir = path.join(root, id), file = path.join(dir, 'events.jsonl'), metaFile = path.join(dir, 'meta.json');
      fs.mkdirSync(dir);
      fs.renameSync(template, file);
      // 1.13.13 may omit eventDestination. The dispatch alias must still identify this run.
      const meta = { ref: id, cli, taskId, seq: 3, state: 'done', ws: f.root };
      fs.writeFileSync(metaFile, JSON.stringify(meta));
      const binding = path.join(bindings, createHash('sha256').update(id).digest('hex') + '.json');
      fs.writeFileSync(binding, JSON.stringify({ owner, ids: [] }));
      await history.register([{ id, adapterId: cli, cwd: f.root, path: id, workOwner: owner,
        creator: { account: 'fixture-account-a', hub } }]);
      assert.ok((await list()).chats.some(row => row.id === id), cli);
      const open = () => f.openInstalled({ chatId: id, historyIntent: 'view' });
      const opened = await open();
      assert.equal(opened.ok, true, cli + ': ' + opened.reason);
      assert.equal(opened.snapshot.historyRecovery.reasonCode, 'HISTORY_TOO_LARGE');
      assert.equal(opened.snapshot.execution.canContinueOnDevice, false);
      assert.deepEqual(texts(opened.snapshot), visible);
      const window = await page(opened.ref, { messageLimit: 1, messageEnd: 1 });
      assert.equal(window.ok, true, window.reason);
      assert.deepEqual(texts(window.snapshot), [visible[0]]);
      const handle = f.bridge.get(opened.ref);
      const denied = await f.send(handle, 'Do not execute', f.event);
      assert.equal(denied.accepted, false);
      assert.ok(!(await history.store.deviceHistory(id))?.coverage?.complete);
      if (cli === 'opencode') {
        const workdir = f.handlers.get('pi-session-open-session-workdir');
        assert.deepEqual(await workdir(f.event, opened.ref, 'new-chat'), { ok: true });
        f.queued.add(id);
        await assertHidden(() => workdir(f.event, opened.ref, 'new-chat'));
        f.queued.delete(id);
        await assertHidden(() => workdir(f.event, opened.ref));
        await assertHidden(() => f.openInstalled({ chatId: id, historyIntent: 'continue', adapterId: cli }));
        await assert.rejects(history.exportPortable(id));
        await assert.rejects(history.read(id, { accountOnly: true }));
        const independent = await f.openInstalled({ adapterId: 'pi' });
        assert.equal(independent.ok, true, independent.reason);
        assert.notEqual(independent.sessionId, id);
        assert.notEqual(f.bridge.get(independent.ref).cwd, f.root);
        assert.deepEqual(independent.snapshot.messages, []);
        await f.bridge.get(independent.ref).close();
        saveRoute('unrelated-device');
      } else if (cli === 'codex') {
        fs.writeFileSync(metaFile, JSON.stringify({ ...meta, eventDestination: 'hub' }));
      } else if (cli === 'qwen') {
        fs.writeFileSync(binding, JSON.stringify({ owner, ids: ['private-memory'] }));
      } else if (cli === 'claude') {
        assert.equal((await f.enrollHub('http://127.0.0.1:10')).ok, true);
      } else if (cli === 'harness2') {
        assert.equal((await f.login()).ok, true);
      }
      if (['codex', 'claude', 'harness2'].includes(cli)) {
        // A switch of actor or routing always invalidates an existing handle.
        await assertHidden(() => page(opened.ref));
        await assertHidden(() => page(opened.ref, { messageLimit: 1 }));
        await assertHidden(() => f.handlers.get('pi-session-open-session-workdir')(f.event, opened.ref, 'new-chat'));
      } else if (['opencode', 'qwen'].includes(cli)) {
        assert.deepEqual(texts((await page(opened.ref)).snapshot), visible);
      }
      await handle.close();
      if (cli === 'codex') await assertHidden(open);
      else if (['opencode', 'qwen', 'claude', 'harness2'].includes(cli)) {
        assert.ok((await list()).chats.some(row => row.id === id), cli);
        const reopened = await open();
        assert.equal(reopened.ok, true, cli + ': ' + reopened.reason);
        assert.equal(reopened.sharedOnDevice, true);
        assert.deepEqual(texts(reopened.snapshot), visible);
        assert.equal(reopened.snapshot.execution.canContinueOnDevice, false);
        assert.deepEqual(await f.handlers.get('pi-session-open-session-workdir')(f.event, reopened.ref, 'new-chat'), { ok: true });
        await f.bridge.get(reopened.ref).close();
      }
      if (cli === 'opencode') saveRoute(clientId);
      if (cli === 'claude') { await f.selectHub(hub); await f.identity(); }
      fs.renameSync(file, template);
    }
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.turns, []);
  });
}

function registerContinuation(fixture) {
  test('cold Runner upgrade IPC: unregistered journal cannot select an executable or disclose undiscovered history', async t => {
    const id = 'custom-no-longer-installed', f = await setup(t, fixture, id);
    const ref = randomUUID();
    f.add(id, ref, 'Undiscovered old prompt', 'Undiscovered old result');
    assert.equal(await f.bridge.archivedConversation(f.app, ref, { strict: true, nativeOnly: true }), null);
    const opened = await f.openInstalled({ chatId: ref, adapterId: id, historyIntent: 'view' });
    assert.equal(opened.ok, false);
    assert.equal(opened.ref, undefined);
    assert.doesNotMatch(JSON.stringify(opened), /Undiscovered old/);
    assert.deepEqual(f.writes, []);
  });

  test('cold Runner upgrade IPC: a newly queued segment blocks a partial archive workspace handoff', async t => {
    const f = await setup(t, fixture, 'qwen'), id = randomUUID(), missing = randomUUID();
    const run = f.add('opencode', id, 'Checked question', 'Checked answer');
    await require('../../main/conversation/runtime-segments').save(f.app, { version: 1, id, cwd: f.root, owner: scope(f.owner),
      segments: [{ sessionId: id, adapterId: run.cli, path: id }], active: { sessionId: missing, adapterId: 'qwen', started: true } });
    await f.register(id, 'qwen');
    const view = await f.openInstalled({ chatId: id, historyIntent: 'view' });
    assert.equal(view.snapshot.historyRecovery.reasonCode, 'NATIVE_SEGMENT_UNAVAILABLE');
    const draft = () => f.handlers.get('pi-session-open-session-workdir')(f.event, view.ref, 'new-chat');
    assert.equal((await draft()).ok, true);
    for (const ref of [id, missing]) {
      f.queued.add(ref); assert.equal((await draft()).ok, false); f.queued.delete(ref);
    }
    run.state = 'running';
    assert.equal((await draft()).ok, false);
    run.state = 'done';
    assert.equal((await draft()).ok, true);
    assert.deepEqual(f.writes, []);
  });

  test('cold Runner upgrade IPC: 1.13.13 switched and closed before first send', async t => {
    const f = await setup(t, fixture, 'qwen');
    const oldId = randomUUID(), old = f.add('opencode', oldId, 'First question', 'First answer');
    const targetRef = 'chat-' + randomUUID(), nextId = runnerRefForDispatch('chat:' + targetRef + ':qwen');
    const dir = path.join(f.root, 'conversation-runtime-segments');
    fs.mkdirSync(dir, { recursive: true });
    // Write v1 directly. Today's serializer would add newer receipt evidence.
    const manifest = { version: 1, id: oldId, owner: scope(f.owner), cwd: f.root, originAdapter: old.cli,
      segments: [{ adapterId: old.cli, sessionId: oldId, path: oldId, ref: old.taskId }],
      active: { adapterId: 'qwen', sessionId: nextId, path: nextId, ref: targetRef, started: false, usedHarnesses: [] },
      prefix: { messages: [{ role: 'user', text: 'First question' }, { role: 'assistant', blocks: [{ kind: 'text', text: 'First answer' }], done: true }],
        tools: [], usageReceipts: [], turnMetrics: [] } };
    fs.writeFileSync(path.join(dir, createHash('sha256').update(oldId).digest('hex') + '.json'), JSON.stringify(manifest));
    await f.register(oldId, 'qwen');
    const view = await f.openInstalled({ chatId: oldId, historyIntent: 'view' });
    assert.equal(view.ok, true, view.reason);
    assert.deepEqual(texts(view.snapshot), ['First question', 'First answer']);
    assert.equal(view.snapshot.execution.canContinueOnDevice, true);
    const next = await f.openInstalled({ chatId: oldId, historyIntent: 'continue', adapterId: 'qwen', modelName: 'fixture-model' });
    assert.equal(next.ok, true, next.reason);
    const handle = f.bridge.get(next.ref);
    assert.equal(handle.sessionId, oldId);
    assert.deepEqual(f.writes, []);
    assert.equal((await f.send(handle, 'Explicit new request', f.event)).accepted, true);
    assert.deepEqual(f.writes, [{ op: 'job.dispatch', cli: 'qwen', ref: handle.nativeSessionId, text: 'Explicit new request' }]);
    assert.equal(old.round, 1);
    assert.ok(texts(handle.snapshot()).includes('First answer'));
  });
  test('a large plain-text turn can be reopened and continued without shortening its stored text', async t => {
    const cli = 'qwen', f = await setup(t, fixture, cli), id = randomUUID();
    const prompt = 'Question ' + 'x'.repeat(2 * 1024 * 1024) + ' original question ending';
    const answer = 'Answer ' + 'x'.repeat(2 * 1024 * 1024) + ' original answer ending';
    f.add(cli, id, prompt, answer);
    await f.register(id, cli);
    const opened = await f.openInstalled({ chatId: id, historyIntent: 'view' });
    assert.equal(opened.ok, true, opened.reason);
    const page = await f.handlers.get('pi-session-snapshot')(f.event, opened.ref, { messageLimit: 100 });
    assert.equal(page.ok, true, page.reason);
    assert.equal(page.snapshot.execution.canContinueOnDevice, true);
    const saved = await f.installed.deviceHistory.store.deviceHistory(id);
    assert.equal(saved.coverage.complete, true);
    assert.deepEqual(texts(saved.snapshot), [prompt, answer]);
    assert.deepEqual(page.snapshot.messages.map(item => item.id), saved.snapshot.messages.map(item => item.id));
    assert.ok(Buffer.byteLength(JSON.stringify(page.snapshot.messages)) < 2 * 1024 * 1024);
    assert.ok(texts(page.snapshot).every(text => text.includes('…')));
    await f.bridge.get(opened.ref).close();
    const next = await f.openInstalled({ chatId: id });
    assert.equal(next.ok, true, next.reason);
    const handle = f.bridge.get(next.ref);
    assert.equal(handle.nativeSessionId, id);
    assert.deepEqual(f.writes, []);
    assert.equal((await f.send(handle, 'A new short question', f.event)).accepted, true);
    assert.deepEqual(f.writes, [{ op: 'job.comment', cli, ref: id, text: 'A new short question' }]);
  });
  test('a large complete Runner tool receipt is excerpted only in the desktop history snapshot', async t => {
    const cli = 'opencode', f = await setup(t, fixture, cli), id = randomUUID();
    const run = f.add(cli, id, 'Saved question', 'Saved answer');
    const result = 'x'.repeat(8 * 1024 * 1024) + ' verified tail';
    run.items.splice(1, 0,
      { kind: 'do', tool: 'run', callId: 'command-one', arguments: { command: 'fixture' }, seq: 2 },
      { kind: 'out', tool: 'run', callId: 'command-one', text: result, seq: 3 });
    run.items[3].seq = 4;
    const folder = path.join(f.root, 'runner', 'data', 'local-runs', id);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'events.jsonl'), run.items.map(event => JSON.stringify(event) + '\n').join(''));
    await f.register(id, cli);
    const opened = await f.openInstalled({ chatId: id, historyIntent: 'view' });
    assert.equal(opened.ok, true, opened.reason);
    const paged = await f.handlers.get('pi-session-snapshot')(f.event, opened.ref, { messageLimit: 100 });
    assert.equal(paged.ok, true, paged.reason);
    const snap = paged.snapshot, [tool] = snap.tools;
    assert.deepEqual(texts(snap), ['Saved question', 'Saved answer']);
    assert.equal(snap.execution.canContinueOnDevice, true);
    assert.equal(tool.historyDetailsTruncated, true);
    assert.equal(tool.callId, 'command-one'); assert.equal(tool.state, 'done');
    assert.ok(tool.result.endsWith(' verified tail') && tool.result.length < 16384);
    const saved = await f.installed.deviceHistory.store.deviceHistory(id);
    assert.equal(saved.coverage.complete, true);
    assert.equal(saved.snapshot.tools[0].id, tool.id);
    assert.equal(saved.snapshot.tools[0].result, result);
    assert.equal(snap.messages[0].id, saved.snapshot.messages[0].id);
    await f.bridge.get(opened.ref).close();
    const next = await f.openInstalled({ chatId: id });
    assert.equal(next.ok, true, next.reason);
    const handle = f.bridge.get(next.ref);
    assert.equal(handle.nativeSessionId, id);
    assert.deepEqual(f.writes, []);
    assert.equal((await f.send(handle, 'My follow-up', f.event)).accepted, true);
    assert.deepEqual(f.writes, [{ op: 'job.comment', ref: id, cli, text: 'My follow-up' }]);
  });
}
module.exports = { register, registerOversized };
