'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createPiSessionBridge } = require('../main/agent-runtime/pi-session-bridge');
const { createRunnerRuntimeAdapter, _uuidV5 } = require('../main/agent-runtime/runner-adapter');
const catalog = require('../main/agent-runtime/runtime-catalog');
const segments = require('../main/conversation/runtime-segments');
const sessionArchive = require('../main/pi-session/session');
const { goalSwitchBlocked } = require('../main/agent-runtime/switchable-conversation');
const identity = uid => ({ hub: 'http://127.0.0.1:9', clientId: 'test-device', session:
  Buffer.from(JSON.stringify({ typ: 'device', uid, cid: 'test-device', iat: Math.floor(Date.now()/1000)-10, exp: Math.floor(Date.now()/1000)+3600 })).toString('base64url') + '.' + 'a'.repeat(64) });

test('a bounded handover carries the opening request as well as the newest turn', () => {
  const brief = require('../main/conversation/runtime-segments').brief({ messages: [
    { role: 'user', text: 'Opening task' }, ...Array.from({ length: 9 }, () => ({ role: 'assistant', text: 'x'.repeat(6000) })),
    { role: 'user', text: 'Newest task' },
  ] });
  const excerpt = brief.split('older details.\n')[1].split('\nRecent operations:')[0];
  assert.equal(excerpt.length, 28000);
  assert.ok(excerpt.startsWith('user: Opening task\n'));
  assert.ok(excerpt.endsWith('user: Newest task'));
});

test('a restored multi-agent chat pages its frozen prefix and bounded Pi archive in one coordinate space', async () => {
  const acc = require('../main/pi-session/event-stream').create(), base = 1700000000000;
  const contract = require('../main/pi-session/attachment-contract');
  const file = index => ({ name: index + '.pdf', path: 'inputs/' + index + '.pdf', type: 'application/pdf' });
  const token = index => contract.previewRef(file(index).path);
  const entries = Array.from({ length: 400 }, (_, index) => {
    const timestamp = base + index * 6000, role = index % 2 ? 'assistant' : 'user';
    // Usage-only messages have a native index but no visible UI row.
    const content = index === 3 || index === 381 ? [] : [{ type: 'text', text: 'Active ' + index }];
    if ([2, 22, 398].includes(index)) content[0].text = contract.augment(content[0].text, [file(index)]);
    if (index === 5) content.push({ type: 'toolCall', id: 'active-tool', name: 'read', arguments: { path: 'a.txt' } });
    return { type: 'message', message: { role, content, timestamp, completedAt: timestamp + 500, stopReason: 'stop' } };
  });
  entries.splice(6, 0, { type: 'message', message: { role: 'toolResult', toolName: 'read', toolCallId: 'active-tool',
    content: [{ type: 'text', text: 'Active result' }], timestamp: base + 30500 } });
  require('../main/pi-session/history-seed').seed(acc, { state: {}, sessionManager: { getEntries: () => entries } },
    { maxMessages: 240, archivePages: true, nativeAgentId: 'pi' });
  const native = { ref: 'native', adapterId: 'pi', sessionId: 'active',
    snapshot: () => acc.snapshot(), uiSnapshot: options => acc.uiSnapshot(options), status: () => 'idle',
    inFlight: () => false, historyRow: () => null, goalView: () => ({}), resumeLocation: () => '' };
  const calls = [], mirror = require('../main/agent-runtime/process-handle').createProcessHandle({
    ref: native.ref, invoke: async (_ref, method, [options]) => {
      assert.equal(method, 'readHistoryPage');
      calls.push(options.messageEnd);
      return native.uiSnapshot(options);
    } });
  mirror.update(require('../main/agent-runtime/process-projection').createPublisher(native).capture());
  const prefix = { messages: [{ role: 'user', text: 'Earlier user', submissionId: 'earlier' }, { role: 'assistant', text: 'Earlier reply' },
    { role: 'user', text: 'Earlier follow-up' }], tools: [{ id: 'prefix-tool', name: 'read', state: 'done', after: 1 }],
    turnMetrics: [{ fromMessage: 0, toMessage: 1, elapsedMs: 9000 }] };
  const restore = raw => require('../main/agent-runtime/switchable-conversation').create({ raw, options: {},
    restored: { id: 'original', originAdapter: 'qwen', segments: [{ adapterId: 'qwen' }], prefix,
      historyRecovery: { mode: 'device-history' } } });
  const handle = restore(mirror.handle);
  assert.equal(handle.hasPresentedInputAttachment(token(398)), true, 'the latest native messages do not require a history-page read');
  assert.equal(handle.hasPresentedInputAttachment(token(2)), false);
  const tail = handle.uiSnapshot({ messageLimit: 80 });
  assert.equal(tail.history.totalMessages, 403);
  assert.equal(tail.history.messageEnd, 403);
  assert.equal(tail.history.messageIndices.at(-1), 402);
  assert.ok(!tail.history.messageIndices.includes(384));
  const capped = handle.uiSnapshot({ messageLimit: 320 });
  assert.ok(capped.history.messageStart >= 163, 'An unavailable gap between the frozen prefix and the Pi tail is never filled with unrelated rows');
  const first = await handle.readHistoryPage({ messageEnd: 2, messageLimit: 80 });
  assert.equal(calls.at(-1), 0);
  assert.equal(first.history.totalMessages, 403);
  assert.equal(first.history.totalTools, 2);
  assert.deepEqual(first.turnMetrics, prefix.turnMetrics);
  assert.deepEqual(first.messages, prefix.messages.slice(0, 2));
  assert.deepEqual(first.history.messageIndices, [0, 1]);
  assert.equal(first.history.nextIsUser, true);
  assert.equal(first.tools[0].after, 1);
  const crossing = await handle.readHistoryPage({ messageEnd: 13, messageLimit: 12 });
  assert.equal(handle.hasPresentedInputAttachment(token(2)), true, 'visible old native documents survive the bounded RPC mirror');
  assert.equal(handle.hasPresentedInputAttachment(token(22)), false, 'an unread page cannot grant a document');
  assert.equal(calls.at(-1), 10, 'The native worker receives its segment-local end cursor');
  assert.deepEqual(crossing.history.messageIndices, [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12]);
  assert.equal(crossing.messages[0].text, 'Earlier reply');
  assert.equal(crossing.historyRecovery.prefixMessageCount, prefix.messages.length);
  assert.equal(crossing.history.leadingUserMessageIndex, 0);
  assert.equal(crossing.history.leadingUserSubmissionId, 'earlier');
  const links = require('../components/panels/chat-output-links');
  const files = [0, 2].map(i => ({ versionId: 'version-' + i, turnId: 'pi-history:' + i, userMessageIndex: i }));
  assert.deepEqual(links.deliveryTurns(crossing, files).slice(0, 3), ['pi-history:0', 'pi-history:2', '']);
  assert.equal(crossing.messages.at(-1).blocks[0].text, 'Active 9');
  assert.equal(crossing.tools.find(tool => tool.id === 'prefix-tool').after, 0);
  assert.equal(crossing.history.messageIndices[crossing.tools.find(tool => tool.id === 'active-tool').after], 8);
  assert.ok(crossing.turnMetrics.some(turn => turn.fromMessage === 7 && turn.toMessage === 8));
  const middle = await handle.readHistoryPage({ messageEnd: 123, messageLimit: 80 });
  assert.equal(middle.messages[0].text, 'Active 40');
  assert.equal(middle.history.messageStart, 43);
  assert.equal(middle.history.totalMessages, 403);
  assert.deepEqual(handle.uiSnapshot({ messageLimit: 80 }).history, tail.history);
  assert.deepEqual(handle.runtimeAdapters, ['qwen', 'pi']);
  // The in-process Pi handle serves the same archive cursor synchronously.
  const inProcess = restore(native);
  assert.deepEqual(await inProcess.readHistoryPage({ messageEnd: 2, messageLimit: 80 }), first);
  const direct = await inProcess.readHistoryPage({ messageEnd: 13, messageLimit: 12 });
  assert.deepEqual(direct.messages, crossing.messages);
  assert.deepEqual(direct.history, crossing.history);
  assert.deepEqual(direct.turnMetrics, crossing.turnMetrics);
});

test('completed goal conversations can switch while active goals remain protected', () => {
  assert.equal(goalSwitchBlocked({ execution: { configured: false } }), false);
  assert.equal(goalSwitchBlocked({ execution: { configured: true, active: true } }), true);
  assert.equal(goalSwitchBlocked({ execution: { configured: true, terminalConfirmed: false, harness: { state: 'idle' } } }), true);
  assert.equal(goalSwitchBlocked({ execution: { configured: true, terminalConfirmed: true, harness: { state: 'idle' } } }), false);
  assert.equal(goalSwitchBlocked({ execution: { configured: true, harness: { state: 'completed' } } }), false);
});

function fixture(t, { nativeHistory = false, nativeOutputs = false, persistPiTurns = false, modelConfig, vendorOnly, probeAccess, piAccess } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-agent-switch-')), app = { getPath: () => root };
  const archives = new Map(), runs = new Map(), openings = [], requests = [];
  let serial = 0, unavailable = '', busy = false, gate = null, strictMissing = false;
  let absence = { has: false, inflight: false, persisted: false, admissionDurable: true, localWorkPending: false, bootId: 'test-boot' };
  const engine = {
    ...Object.fromEntries(['setArchived', 'isArchived', 'archiveState', 'archiveRoot'].map(k => [k, sessionArchive[k]])),
    probe: async () => ({ ok: true }),
    async open(options) {
      openings.push(options);
      if (modelConfig) {
        const result = await modelConfig.fetchModel(options.identity, options.modelName, undefined,
          undefined, false, 'pi', { app, allowLocal: true });
        if (!result.ok) return result;
      }
      let manager;
      if (persistPiTurns) {
        const { SessionManager, getDefaultSessionDir } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
        manager = options.resumePath ? SessionManager.open(options.resumePath)
          : SessionManager.create(root, getDefaultSessionDir(root, path.join(root, 'pi-agent')));
      }
      const id = manager?.getSessionId() || archives.get(options.resumePath)?.raw.sessionId || 'pi-' + (++serial);
      const file = manager?.getSessionFile() || options.resumePath || path.join(root, id + '.jsonl');
      const messages = archives.get(file)?.messages || [];
      const listeners = new Set(); let model = options.modelName || 'model-a';
      const raw = { ref: options.ref, adapterId: 'pi', displayName: 'Pi', sessionId: id, cwd: root, ui: {},
        resumeLocation: () => file, status: () => 'idle', inFlight: () => busy,
        snapshot: () => ({ adapterId: 'pi', status: 'idle', activePlugins: options.activePluginIds || ['meeting'],
          modelSelection: { name: model, model: { id: model } }, accessPolicy: piAccess ? piAccess(options) : options.accessPolicy,
          messages: messages.slice(), tools: [] }),
        historyRow: () => ({ id, adapterId: 'pi', path: file, cwd: root, title: 'Switch test', count: messages.length }),
        on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        submit(text) { messages.push({ role: 'user', text }, { role: 'assistant', blocks: [{ kind: 'text', text: 'Pi reply' }], done: true });
          if (manager) {
            manager.appendMessage({ role: 'user', content: text, timestamp: Date.now() });
            manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Pi reply' }], stopReason: 'stop', timestamp: Date.now() });
          } else fs.writeFileSync(file, 'archive');
          listeners.forEach(fn => fn({ kind: 'settled' }, raw.snapshot()));
          return { accepted: true, completion: Promise.resolve({ ok: true }) }; },
        selectModel(name) { model = name; return { ok: true, selection: raw.snapshot().modelSelection }; },
        close() { listeners.clear(); },
      };
      if (nativeHistory || nativeOutputs) {
        const ctx = { shared: { _presenceState: require('../main/pi-session/history-state').presenceState },
          opts: options, ref: options.ref, effectiveCwd: root, displayTitle: 'Switch test',
          piSession: { sessionId: id, sessionManager: { getSessionFile: () => file } },
          goal: {}, prep: { model: {} }, acc: { state: { messages } }, handle: raw,
          taskBinding: { taskIds: [], taskBindings: [] },
          turnQueue: { size: () => 0 }, inFlight: false, _snapshot: () => raw.snapshot(),
          failedLastTurn: options.retainedExecutionFailure === true,
          startedAt: Date.now(), run: { startedAt: 0 } };
        const native = require('../main/pi-session/session-handle').create(ctx);
        if (nativeHistory) raw.historyRow = native.historyRow;
        if (nativeOutputs) for (const key of ['outputs', 'outputSnapshot', 'outputSnapshotAsync']) raw[key] = native[key];
        const submit = raw.submit;
        // Match session-send's reset when a new turn passes preflight.
        raw.submit = (...args) => { ctx.failedLastTurn = false; return submit(...args); };
      }
      archives.set(file, { raw, messages }); return { ok: true, session: raw };
    },
    history: async () => ({ ok: true, chats: [...archives.values()].map(x => x.raw.historyRow()).filter(Boolean) }),
    historyEntry: async (_app, id) => {
      const found = [...archives.values()].find(x => x.raw.sessionId === id);
      const row = found?.raw.historyRow();
      return row && (!persistPiTurns || fs.existsSync(row.path)) ? { ok: true, entry: row } : { ok: false, notFound: true };
    },
    archiveHistory: async (_app, id) => { sessionArchive.setArchived(app, id, true); return { ok: true }; },
    restoreHistory: async (_app, id) => { sessionArchive.setArchived(app, id, false); return { ok: true }; },
    permanentlyDeleteHistory: async (_app, id) => {
      for (const [key, x] of archives) if (x.raw.sessionId === id) archives.delete(key);
      sessionArchive.setArchived(app, id, false); return { ok: true };
    },
  };
  const runtime = { async rpc(op, input) {
    requests.push({ op, input });
    if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: true,
      ...(vendorOnly === input.key ? { vendorModels: true, nativeDefaultAvailable: true } : {}),
      models: [{ id: 'native-model' }] } };
    if (op === 'runtime.detect') { if (gate) await gate;
      return { ok: true, data: { installed: input.key !== unavailable, state: input.key === unavailable ? 'missing' : vendorOnly === input.key ? 'nollm' : 'ready',
        ...(vendorOnly === input.key ? { vendorModels: true } : {}),
        accessControl: probeAccess ? probeAccess(input) : require('./fixture/runner-access.cjs').runnerAccess(input.key) } }; }
    if (op === 'job.dispatch') {
      const ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', input.dispatchId || 'chat:' + input.task.id + ':' + input.cli);
      runs.set(ref, { ref, cli: input.cli, taskId: input.task.id, workDir: input.ctx.workDir, state: 'done', title: input.task.title,
        items: [{ seq: 1, kind: 'user', text: input.ctx.conversationUserText },
          { seq: 2, kind: 'say', text: 'Reply ' + input.cli }] });
      return { ok: true, data: { ref } };
    }
    if (op === 'job.comment') { const run = runs.get(input.ref); run.items.push({ seq: run.items.length+1, kind: 'say', text: 'Followup' }); return { ok: true, data: { ok: true } }; }
    if (op === 'job.session') { const run = runs.get(input.ref);
      if (!run && strictMissing) return { ok: true, data: { ok: false, ref: input.ref, items: [],
        ...(input.historyRead ? { code: 'NATIVE_HISTORY_MISSING' } : {}), error: 'Native session does not exist' } };
      return { ok: true, data: { status: 'done', round: 1, items: (run?.items || []).filter(x => x.seq > (input.since || 0)) } }; }
    if (op === 'job.has') { if (absence instanceof Error) throw absence; return { ok: true, data: { ...absence, admissionKey: input.admissionKey || '' } }; }
    if (op === 'runtime.sessions') return { ok: true, data: { runs: [...runs.values()] } };
    if (op === 'runtime.session.forget') { runs.delete(input.ref); return { ok: true, data: { ok: true } }; }
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    throw Error('Unexpected ' + op);
  } };
  function bridge() { return createPiSessionBridge({ app, sessionModule: engine, runnerAdapters: catalog.runnerRuntimes().map(spec => createRunnerRuntimeAdapter({
    app, runtimeSpec: spec, runnerRuntime: runtime,
    modelConfig: modelConfig || { fetchModel: async (_id, name) => name === 'denied' ? { ok: false, reason: 'unauthorized model' } :
      { ok: true, model: { id: name || 'model-a', name: name || 'model-a', key: 'fixture-secret', baseUrl: 'http://fixture.invalid' } } },
  })) }); }
  let current = bridge();
  t.after(async () => { await current.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { app, root, openings, requests, runs, archives, get bridge() { return current; },
    restart: async () => { await current.dispose(); current = bridge(); },
    set strictMissing(v) { strictMissing = v; }, set absence(v) { absence = v; },
    set unavailable(v) { unavailable = v; }, set busy(v) { busy = v; }, set gate(v) { gate = v; } };
}

test('switching an unused Qwen draft to Pi keeps its public ID out of local history until the first turn', async t => {
  const f = fixture(t, { nativeHistory: true }), actor = options(f).identity;
  const file = path.join(f.root, 'history.sqlite');
  const store = require('../main/conversation/replica-store.cjs').create(file);
  const history = require('../main/conversation/shared-history.cjs').create({
    app: f.app, session: f.bridge, store, identityOf: () => actor });
  f.bridge.setReplicaHistory(history);
  try {
    const opened = await f.bridge.open({ ...options(f), adapterId: 'qwen' });
    assert.equal(opened.ok, true, opened.reason);
    const handle = opened.session, id = handle.sessionId;
    const switching = handle.selectAgent('pi');
    assert.equal(handle.snapshot().runtimeSwitching, true);
    await history.capture(handle, actor);
    const result = await switching;
    assert.equal(result.ok, true, result.reason);
    assert.equal(store.get(id), null, 'a slow Agent switch is not an in-flight turn');
    assert.equal(handle.historyRow(), null);
    await history.capture(handle, actor);
    assert.equal(await history.resolve(id), null);
    assert.equal(store.get(id), null);
    await f.restart();
    f.bridge.setReplicaHistory(history);
    const cold = await f.bridge.history(f.app, { source: 'local', refresh: true });
    assert.equal(cold.ok, true, cold.reason);
    assert.deepEqual(cold.chats, []);
    assert.equal(await f.bridge.archivedConversation(f.app, id, { nativeOnly: true, strict: true }), null);
    const resumed = await f.bridge.open({ ...options(f), runtimeConversationId: id });
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.session.historyRow(), null);
    await send(resumed.session, 'A real first turn');
    await history.capture(resumed.session, actor);
    assert.equal(store.get(id).count, 2);
    assert.equal(resumed.session.sessionId, id);
    // Simulate quitting after native storage saved the first turn but before its manifest update.
    await segments.flush(f.app, id);
    const saved = segments.read(f.app, id);
    await segments.save(f.app, { ...saved, title: '', active: { ...saved.active, started: false, usedHarnesses: [] } });
    const archived = await f.bridge.archivedConversation(f.app, id, { nativeOnly: true, strict: true });
    assert.equal(archived.id, id);
    assert.equal(archived.runtimeConversationId, id);
    assert.equal(archived.count, 2);
  } finally { await history.close(); }
});
test('a saved Codex execution opens, accepts one new turn and reopens under the same sidebar id', async t => {
  const f = fixture(t), actor = options(f).identity;
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.root, 'replicas.sqlite'));
  let current = actor;
  const history = require('../main/conversation/shared-history.cjs').create({
    app: f.app, session: f.bridge, store, identityOf: () => current });
  f.bridge.setReplicaHistory(history);
  const source = { hub: actor.hub, account: require('../main/device-auth-request').accountId(actor), id: 'task-execution:retired' };
  const id = require('../main/conversation/history-cache-policy.cjs').capturedCopyId(source.hub, source.account, source.id);
  const row = { id, title: 'Saved issue', adapterId: 'codex', cached: true, historyProtection: 'account',
    source, creator: { hub: source.hub, account: source.account }, taskId: 'retired', taskBindings: [{ taskId: 'retired' }],
    cwd: 'old-remote-workspace', locationMode: 'remote', state: 'completed', readOnly: true, canSend: false };
  try {
    const messages = [{ role: 'user', text: 'Earlier question' }, { role: 'assistant', text: 'Earlier reply' }];
    const runRef = 'source-run';
    await history.capture({ historyRow: () => ({ ...row, id: source.id, ref: runRef, cloud: true }),
      snapshot: () => ({ messages }) }, actor);
    const preview = await history.open(id, { historyPreview: true, allowContinuation: true });
    assert.equal(preview.snapshot().execution.canContinueOnDevice, true);
    assert.equal(f.requests.filter(x => x.op === 'job.dispatch').length, 0);
    await preview.close();
    const recovery = await history.prepareSavedContinuation(id);
    assert.deepEqual(recovery.row, { id, title: row.title, adapterId: 'codex' });
    assert.equal(recovery.savedCopyRunRef, runRef);
    const opened = await f.bridge.open({ ...options(f), adapterId: 'codex', modelName: 'native-model', deviceHistoryRecovery: recovery });
    assert.equal(opened.ok, true, opened.reason);
    assert.equal(opened.session.sessionId, id);
    assert.deepEqual(opened.session.snapshot().messages.map(m => m.text), ['Earlier question', 'Earlier reply']);
    assert.equal(f.requests.filter(x => x.op === 'job.dispatch').length, 0);
    await send(opened.session, 'One new question');
    const dispatches = f.requests.filter(x => x.op === 'job.dispatch');
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].input.ctx.conversationUserText, 'One new question');
    await history.capture(opened.session, actor);
    await f.restart();
    f.bridge.setReplicaHistory(history);
    const native = await history.resolve(id);
    assert.equal(native.continuedSavedCopy, true);
    assert.equal(native.savedCopyRunRef, runRef);
    assert.equal(native.cached, false);
    assert.ok(!native.taskId);
    assert.equal(native.cwd, f.root);
    const again = await f.bridge.open({ ...options(f), runtimeConversationId: native.id });
    assert.equal(again.ok, true, again.reason);
    assert.equal(again.session.sessionId, id);
    await waitIdle(again.session);
    assert.ok(again.session.snapshot().messages.some(m => m.text === 'Earlier question'));
    assert.ok(again.session.snapshot().messages.some(m => m.text === 'One new question'));
    assert.equal(f.requests.filter(x => x.op === 'job.dispatch').length, 1);
    await store.register([row]);
    assert.equal((await history.resolve(id)).cached, false, 'remote refresh cannot restore a retired execution binding');
    assert.equal(store.cache(id, [{ role: 'assistant', text: 'Stale remote update' }], { expectedRevision: native.replicaRevision }).ok, false);
    current = identity('another');
    assert.equal(await history.resolve(id), null);
    assert.equal(await history.resolve(segments.read(f.app, id).active.sessionId), null);
    current = { ...actor, hub: 'https://another-service.invalid' };
    assert.equal(await history.resolve(id), null);
    assert.equal(await history.resolve(segments.read(f.app, id).active.sessionId), null);
  } finally { await history.close(); }
});
test('a cold Runner segment restores the picked provider only for its saved model', async t => {
  const routes = [];
  const f = fixture(t, { modelConfig: { async fetchModel(_identity, name, _timeout, _fetch, _force, adapter, config) {
    routes.push({ name, adapter, provider: config.providerId });
    return { ok: true, model: { id: name, quotaProvider: config.providerId, key: 'fixture-secret', baseUrl: 'http://fixture.invalid' } };
  } } });
  const id = 'original-provider-conversation';
  const opened = await f.bridge.open({ ...options(f), adapterId: 'qwen', modelName: 'shared-model', modelProviderId: 'first',
    deviceHistoryRecovery: { row: { id, title: 'Saved', adapterId: 'qwen' }, prefix: { messages: [], tools: [] } } });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal((await opened.session.selectModel('shared-model', 'picked')).ok, true);
  await send(opened.session, 'Start the active segment');
  await f.restart();
  const active = segments.read(f.app, id).active;
  assert.equal(active.modelProviderId, 'picked');
  for (const [legacy, changed, expected] of [[false, false, 'picked'], [true, false, 'picked'], [true, true, '']]) {
    if (legacy) {
      const row = segments.read(f.app, id);
      const { modelProviderId, ...old } = row.active;
      await segments.save(f.app, { ...row, active: { ...old, modelName: changed ? 'different' : 'shared-model' } });
    }
    const again = await f.bridge.open({ ...options(f), ref: 'provider-reopen', runtimeConversationId: id, modelProviderId: 'stale-picker' });
    assert.equal(again.ok, true, again.reason);
    await waitIdle(again.session);
    assert.equal(again.session.snapshot().modelSelection.providerId, expected);
    assert.equal(routes.filter(row => row.adapter === 'qwen').at(-1).provider, expected);
    await f.restart();
  }
});
for (const adapterId of ['pi', 'qwen']) test('only a verified owner can replace a retired model on a cold ' + adapterId + ' segment', async t => {
  const f = fixture(t, { modelConfig: { async fetchModel(_identity, name, _timeout, _fetch, _force, _agent, config) {
    if (name === 'retired') return { ok: false, reason: 'Retired model' };
    return { ok: true, model: { id: name, quotaProvider: config.providerId, key: 'fixture-secret', baseUrl: 'http://fixture.invalid' } };
  } } });
  const accessPolicy = require('../main/access-control/policy').create('readonly', f.root);
  const first = await f.bridge.open({ ...options(f), adapterId: adapterId === 'pi' ? 'qwen' : 'pi', accessPolicy });
  const id = first.session.sessionId;
  await send(first.session, 'Before switching');
  const switched = await first.session.selectAgent(adapterId, { modelName: 'old' });
  assert.equal(switched.ok, true, switched.reason);
  await send(first.session, 'After switching');
  await f.restart();
  const before = segments.read(f.app, id);
  const saved = { ...before, active: { ...before.active, modelName: 'retired', modelProviderId: 'old-service', reasoningEffort: 'old-effort' } };
  await segments.save(f.app, saved);
  const request = { ...options(f), runtimeConversationId: id, modelName: 'replacement', modelProviderId: 'new-service',
    reasoningEffort: 'stale', thinkingLevel: 'stale', accessPolicy: require('../main/access-control/policy').create('full', f.root) };
  assert.equal((await f.bridge.open(request)).ok, false, 'ordinary restores ignore the composer picker');
  assert.equal((await f.bridge.open({ ...request, ownerModelReplacement: true, identity: identity('bob') })).ok, false);
  assert.equal(segments.read(f.app, id).active.modelName, 'retired');
  const reopened = await f.bridge.open({ ...request, ownerModelReplacement: true });
  assert.equal(reopened.ok, true, reopened.reason);
  assert.equal(reopened.session.sessionId, id);
  assert.equal(reopened.session.snapshot().modelSelection.name, 'replacement');
  const updated = segments.read(f.app, id);
  assert.deepEqual(updated.segments, before.segments);
  assert.deepEqual(updated.accessPolicy, before.accessPolicy);
  assert.equal(updated.active.sessionId, saved.active.sessionId);
  assert.equal(updated.active.modelName, 'replacement');
  assert.equal(updated.active.modelProviderId, 'new-service');
  assert.equal(updated.active.reasoningEffort, undefined);
  if (adapterId === 'pi') {
    assert.equal(f.openings.at(-1).thinkingLevel, '');
    assert.equal(f.openings.at(-1).ownerModelReplacement, undefined);
  }
  await f.restart();
  const again = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(again.ok, true, again.reason);
  assert.equal(again.session.snapshot().modelSelection.name, 'replacement');
  await f.restart();
  await segments.save(f.app, { ...saved, deviceShared: true, executionOwner: segments.scope(request.identity), executionHub: request.identity.hub });
  assert.equal((await f.bridge.open({ ...request, ownerModelReplacement: true })).ok, false);
  assert.equal(segments.read(f.app, id).active.modelName, 'retired');
});

test('retiring a recovered segment waits for its actual user receipt before freezing the changed prompt', async t => {
  const f = fixture(t);
  const prefix = { messages: [{ role: 'user', text: 'earlier' }, { role: 'assistant', text: 'done' }], tools: [] };
  const recovery = { mode: 'device-history', transcriptTail: { prefixLength: 2, digest: 'test-tail' } };
  const row = { id: 'retained', adapterId: 'pi', title: 'retained' };
  const opened = await f.bridge.open({ ...options(f), deviceHistoryRecovery: { row, prefix, historyRecovery: recovery } });
  assert.equal(opened.ok, true, opened.reason);
  const handle = opened.session;
  let confirmed = prefix;
  const checks = [];
  f.bridge.setReplicaHistory({ prepareContinuation(id, opts) { checks.push({ id, opts }); return { prefix: confirmed }; } });
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  assert.equal(checks.length, 0);
  assert.deepEqual(segments.read(f.app, row.id).historyRecovery.transcriptTail, recovery.transcriptTail);
  await send(handle, 'revised user message');
  assert.equal((await handle.selectAgent('pi')).ok, false);
  assert.equal(segments.read(f.app, row.id).active.adapterId, 'qwen');
  confirmed = handle.snapshot();
  assert.equal((await handle.selectAgent('pi')).ok, true);
  assert.deepEqual(checks, [1, 2].map(() => ({ id: row.id, opts: { refresh: true } })));
  assert.equal(segments.read(f.app, row.id).historyRecovery.transcriptTail, undefined);
});

test('the last turn keeps its receipt warning when an unresolved tool cannot be placed', () => {
  const { hasUnresolvedToolsInLatestTurn } = require('../main/conversation/tool-terminal-receipts.cjs');
  const messages = ['user', 'assistant', 'user', 'assistant'].map(role => ({ role }));
  const check = (...tools) => hasUnresolvedToolsInLatestTurn({ messages, tools });
  const prior = { state: 'unknown', after: 1 };
  assert.equal(check(prior, { state: 'done', after: 3 }, { phase: 'preparing', after: 3 }), false);
  assert.equal(check(prior, { state: 'unknown', after: 2 }), true);
  assert.equal(check(prior, { state: 'unknown' }), true);
  assert.equal(check({ state: 'unknown', after: -1 }), true);
  assert.equal(hasUnresolvedToolsInLatestTurn({ messages: [{ role: 'assistant' }], tools: [prior] }), true);
});

for (const outcome of ['ended', 'interrupted before restart', 'interrupted after reasoning cutoff', 'parallel writes interrupted', 'partial batch interrupted']) test(
  'Pi turn ' + outcome + ' with an unknown publication accepts only new messages in the original chat', async t => {
  const f = fixture(t, { persistPiTurns: true }), actor = identity('alice'), id = 'original-pi';
  const file = path.join(f.root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { id, adapterId: 'pi', cwd: f.root, path: file, title: 'Publication', count: 3,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(actor), creator: { account: 'alice', hub: actor.hub } };
  const entries = [{ type: 'session', version: 3, id, cwd: row.cwd },
    { type: 'model_change', id: 'model', parentId: null, provider: 'fixture', modelId: 'model-a' },
    { type: 'thinking_level_change', id: 'level', parentId: 'model', thinkingLevel: 'low' },
    { type: 'custom', id: 'selected', parentId: 'level', customType: 'soduwork.model.selection', data: { name: 'model-a' } },
    { type: 'message', id: 'system', parentId: 'selected', message: { role: 'system', content: '', sections: [],
      timestamp: 1700000000000, toolsAdded: [{ name: 'bash' }] } },
    { type: 'message', id: 'request', parentId: 'system', message: { role: 'user', content: 'Publish the agent' } },
    { type: 'message', id: 'checked', parentId: 'request', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'check', name: 'read', arguments: { path: 'index.txt' } }] } },
    { type: 'message', id: 'result', parentId: 'checked', message: { role: 'toolResult', toolCallId: 'check',
      toolName: 'read', content: [{ type: 'text', text: 'Ready' }] } },
    { type: 'custom', id: 'policy', parentId: 'result', customType: 'soduwork.access.policy', data: { mode: 'standard' } },
    { type: 'message', id: 'operation', parentId: 'policy', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'thinking', thinking: 'fixture' }, { type: 'text', text: 'Publishing the fixture' },
        { type: 'toolCall', id: 'lost-call', name: 'bash', arguments: { command: 'publish-fixture-agent' } }] } }];
  if (outcome === 'interrupted after reasoning cutoff') {
    entries.splice(-1, 0,
      { type: 'message', id: 'limit', parentId: 'policy', message: { role: 'assistant', stopReason: 'length',
        content: [{ type: 'thinking', thinking: 'fixture' }] } },
      { type: 'message', id: 'retry', parentId: 'limit', message: { role: 'user', content: [{ type: 'text',
        text: require('../main/pi-session/output-continuation').continuationPrompt(1, 'reasoning-limit') }] } });
    entries.at(-1).parentId = 'retry';
  }
  if (outcome.endsWith('interrupted')) {
    entries.at(-1).message.content.push({ type: 'toolCall', id: 'parallel-write', name: 'write', arguments: { path: 'output.txt' } });
    if (outcome === 'partial batch interrupted') entries.push({ type: 'message', id: 'partial', parentId: 'operation',
      message: { role: 'toolResult', toolCallId: 'parallel-write', toolName: 'write', content: [{ type: 'text', text: 'Saved' }] } });
  }
  fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  f.archives.set(file, { raw: { sessionId: id, historyRow: () => row }, messages: [] });
  const openHistory = () => require('../main/conversation/shared-history.cjs').create({ app: f.app, session: f.bridge,
    store: require('../main/conversation/replica-store.cjs').create(path.join(f.root, 'history.sqlite')), identityOf: () => actor });
  let history = openHistory();
  const preview = async () => {
    const view = await history.open(id, { historyPreview: true, allowContinuation: true });
    try { return view.snapshot(); } finally { await view.close(); }
  };
  try {
    await history.projectRows([row]);
    f.app.hasSingleInstanceLock = () => true;
    assert.equal((await preview()).execution.canContinueOnDevice, false);
    await assert.rejects(history.prepareContinuation(id, { refresh: true, allowRetiredTools: true }),
      { code: 'HISTORY_UNRESOLVED_TOOLS' });
    if (outcome === 'ended') {
      fs.appendFileSync(file, JSON.stringify({ type: 'message', id: 'ended', parentId: 'operation', message: {
        role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Please check whether the agent is listed.' }] } }) + '\n');
    } else {
      await history.close();
      await f.restart();
      history = openHistory();
      const startup = Date.now() + 1000;
      t.mock.getter(require('node:perf_hooks').performance, 'timeOrigin', () => startup);
    }
    const originalJournal = fs.readFileSync(file, 'utf8'), view = await preview();
    assert.equal(view.execution.canContinueOnDevice, true);
    assert.equal(view.historyRecovery.reasonCode, 'HISTORY_RETIRED_TOOL_RECEIPT');
    await assert.rejects(history.exportPortable(id), { code: 'HISTORY_UNRESOLVED_TOOLS' });
    await assert.rejects(history.prepareContinuation(id, { refresh: true }), { code: 'HISTORY_UNRESOLVED_TOOLS' });
    const recovery = await history.prepareContinuation(id, { refresh: true, allowRetiredTools: true });
    const opened = await f.bridge.open({ ...options(f), deviceHistoryRecovery: recovery });
    assert.ok(opened.ok, opened.reason);
    const handle = opened.session, active = handle.nativeSessionId, sources = recovery.historyRecovery.retiredPiSources;
    assert.equal(handle.sessionId, id);
    assert.notEqual(active, id);
    assert.deepEqual(segments.read(f.app, id).segments.map(segment => segment.sessionId), [id]);
    const newArchive = f.archives.get(handle.resumeLocation());
    assert.deepEqual(newArchive.messages, []);
    assert.equal(handle.snapshot().tools.find(tool => tool.callId === 'lost-call').state, 'unknown');
    if (outcome.endsWith('interrupted')) {
      assert.equal(handle.snapshot().tools.find(tool => tool.id === id + ':parallel-write').state,
        outcome === 'partial batch interrupted' ? 'done' : 'unknown');
    }
    assert.ok(!f.openings[0].contextPrompts.join('\n').includes('publish-fixture-agent'));
    f.busy = true;
    await assert.rejects(history.verifyRetiredToolSend(id, active, sources), { code: 'HISTORY_UNRESOLVED_TOOLS' });
    f.busy = false;
    await history.verifyRetiredToolSend(id, active, sources);
    await send(handle, 'Check whether the agent is listed');
    assert.deepEqual(newArchive.messages.filter(message => message.role === 'user').map(message => message.text),
      ['Check whether the agent is listed']);
    assert.equal(fs.readFileSync(file, 'utf8'), originalJournal);
    await history.close();
    await f.restart();
    history = openHistory();
    const next = await preview();
    assert.equal(next.execution.canContinueOnDevice, true);
    assert.equal(next.messages.at(-1).text, 'Pi reply');
    const lost = next.tools.find(tool => tool.id === id + ':lost-call');
    assert.equal(lost.state, 'unknown');
    assert.ok(lost.after >= 0 && lost.after < next.messages.findLastIndex(message => message.role === 'user'),
      'the missing receipt stays on the original visible turn');
    assert.notEqual(next.historyRecovery?.reasonCode, 'HISTORY_RETIRED_TOOL_RECEIPT');
    await assert.rejects(history.exportPortable(id), { code: 'HISTORY_UNRESOLVED_TOOLS' });
    const resumed = await f.bridge.open({ ...options(f), runtimeConversationId: id });
    assert.ok(resumed.ok, resumed.reason);
    assert.equal(resumed.session.sessionId, id);
    assert.equal(resumed.session.nativeSessionId, active);
    await send(resumed.session, 'Summarize the result');
    assert.deepEqual(newArchive.messages.filter(message => message.role === 'user').map(message => message.text),
      ['Check whether the agent is listed', 'Summarize the result']);
    fs.appendFileSync(file, JSON.stringify({ type: 'message', id: 'new-command', parentId: outcome === 'ended' ? 'ended' : 'operation',
      message: { role: 'user', content: 'Another request on the original executor' } }) + '\n');
    await assert.rejects(history.verifyRetiredToolSend(id, active, sources), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  } finally { await history.close(); }
});

test('retiring a Runner in a recovered chat carries its checked cursor through a switch and restart', async t => {
  const f = fixture(t), prior = [{ id: 'old', adapterId: 'opencode', revision: '4' }];
  const opened = await f.bridge.open({ ...options(f), deviceHistoryRecovery: {
    row: { id: 'restored-runner', adapterId: 'pi' }, prefix: { messages: [], tools: [] },
    historyRecovery: { mode: 'device-history', retiredRunnerSources: prior },
  } });
  assert.ok(opened.ok, opened.reason);
  const handle = opened.session;
  assert.ok((await handle.selectAgent('qwen')).ok);
  await send(handle, 'A new turn');
  const id = handle.nativeSessionId;
  let verified = false;
  const check = { id, adapterId: 'qwen', revision: '7' };
  f.bridge.setReplicaHistory({ checkpointRetiringRunner(publicId, nativeId) {
    assert.equal(publicId, handle.sessionId); assert.equal(nativeId, id);
    if (!verified) throw Error('native history unavailable');
    return [...prior, check];
  } });
  const refused = await handle.selectAgent('pi');
  assert.equal(refused.ok, false); assert.equal(handle.nativeSessionId, id);
  assert.deepEqual(segments.read(f.app, handle.sessionId).historyRecovery.retiredRunnerSources, prior);
  verified = true;
  assert.ok((await handle.selectAgent('pi')).ok);
  await f.restart();
  assert.deepEqual(segments.read(f.app, handle.sessionId).historyRecovery.retiredRunnerSources, [...prior, check]);
});

test('a switch can seal a second yielded Codex command while other executions and admissions stay fenced', async t => {
  const f = fixture(t), id = 'initial-codex', binding = 'a'.repeat(64);
  const previous = { id, adapterId: 'codex', revision: '4', backgroundCommands: { callIds: ['first'], binding } };
  const opened = await f.bridge.open({ ...options(f), deviceHistoryRecovery: {
    row: { id, adapterId: 'codex' }, prefix: { messages: [], tools: [] },
    historyRecovery: { mode: 'device-history', retiredRunnerSources: [previous] },
  } });
  assert.ok(opened.ok, opened.reason);
  const handle = opened.session, retiredPi = handle.nativeSessionId;
  assert.ok((await handle.selectAgent('codex-harness')).ok);
  await send(handle, 'Generate the next page');
  const current = { id: handle.nativeSessionId, adapterId: 'codex-harness', revision: '4',
    backgroundCommands: { callIds: ['second'] } };
  let otherBusy = true, pending = '', checkpointIdle, promoted;
  handle.bindSwitchedBackgroundProof = recovery => { promoted = recovery.retiredRunnerSources; };
  f.bridge.attachView({ ref: 'other-view', sessionId: retiredPi, snapshot: () => ({ status: otherBusy ? 'streaming' : 'idle' }), close() {} });
  const runtime = { async rpc(op, request) {
    const source = request.ref === id ? previous : current;
    assert.equal(request.ref, source.id);
    if (op === 'job.session') return { ok: true, data: { ok: true, ref: source.id, cli: source.adapterId, status: 'done',
      seq: 4, items: [], ended: 10, workDir: f.root, deviceTransfer: { schemaVersion: 1, quiescent: true } } };
    if (op === 'job.has') return { ok: true, data: { inflight: false, localWorkPending: false,
      localAdmissionsPending: pending === source.id, admissionDurable: true, bootId: 'runner' } };
    assert.equal(op, 'runtime.history.codexBackgroundCommands');
    assert.deepEqual(request.callIds, source.backgroundCommands.callIds);
    return { ok: true, data: { ref: source.id, revision: 4, callIds: request.callIds, binding } };
  } };
  f.bridge.setReplicaHistory({ async checkpointRetiringRunner(publicId, nativeId, executionsIdle) {
    assert.equal(publicId, id);
    assert.equal(nativeId, current.id);
    assert.equal(f.bridge.historyExecutionsIdle([publicId]), false, 'external callers still see the active switch');
    checkpointIdle = executionsIdle;
    const record = segments.read(f.app, id);
    const result = await require('../main/conversation/retired-tool-continuation.cjs').idle(
      f.app, runtime, executionsIdle, record, [previous, current], () => {});
    if (!result) throw Error('A background execution is still busy');
    return result;
  } });
  assert.equal((await handle.selectAgent('pi')).ok, false, 'a busy handle on an earlier segment still owns its execution');
  otherBusy = false;
  for (const blocked of [id, current.id]) {
    pending = blocked;
    assert.equal((await handle.selectAgent('pi')).ok, false, 'pending admission for ' + blocked);
    assert.equal(handle.nativeSessionId, current.id);
  }
  assert.equal(promoted, undefined, 'a refused switch cannot promote a send guard');
  pending = '';
  const changed = await handle.selectAgent('pi');
  assert.ok(changed.ok, changed.reason);
  assert.equal(checkpointIdle([id]), false, 'the previous switch cannot authorize a different active segment');
  const expected = [previous, { ...current, backgroundCommands: { ...current.backgroundCommands, binding } }];
  assert.deepEqual(segments.read(f.app, id).historyRecovery.retiredRunnerSources, expected);
  assert.deepEqual(promoted, expected);
});

test('successful execution stays completed after switching away from and back to a retained failed Pi conversation', async t => {
  const f = fixture(t, { nativeHistory: true }), actor = identity('owner');
  const opened = await f.bridge.open({ ...options(f), identity: actor,
    retainedHistoryId: 'original-history', retainedExecutionFailure: true });
  assert.equal(opened.ok, true, opened.reason);
  const handle = opened.session, id = handle.sessionId;
  const native = [...f.archives.values()][0];
  native.messages.push({ role: 'user', text: 'Earlier request' },
    { role: 'assistant', text: 'Earlier saved answer', done: true });
  assert.equal(handle.historyRow(handle.snapshot()).state, 'failed', 'opening still retains the genuine failure');
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.root, 'history.sqlite'));
  const history = require('../main/conversation/shared-history.cjs').create({
    app: f.app, session: f.bridge, store, identityOf: () => actor });
  try {
    await send(handle, 'Successful Pi turn');
    await history.capture(handle, actor);
    assert.equal(store.get(id).state, 'completed');
    assert.equal((await handle.selectAgent('qwen')).ok, true);
    await send(handle, 'Successful Qwen turn');
    assert.equal((await handle.selectAgent('pi')).ok, true);
    assert.equal(handle.sessionId, id);
    assert.ok(handle.snapshot().messages.some(message => message.text === 'Earlier request'));
    await history.capture(handle, actor);
    assert.equal(store.get(id).state, 'completed', 'a fresh segment cannot revive a superseded failure receipt');
    assert.equal(handle.historyRow(handle.snapshot()).state, 'completed');
    assert.equal(f.openings.at(-1).resumePath, '');
    assert.equal(f.openings.at(-1).retainedExecutionFailure, false);
    assert.equal(f.openings.at(-1).retainedHistoryId, '');
  } finally { await history.close(); }
});

test('history and live presence retain used runtimes across switches and exclude unused choices', async t => {
  const f = fixture(t);
  const opened = await f.bridge.open(options(f));
  assert.equal(opened.ok, true, opened.reason);
  const handle = opened.session, id = handle.sessionId;
  assert.deepEqual(handle.historyRow().usedHarnesses, []);
  await send(handle, 'Use Pi');
  assert.deepEqual(handle.historyRow().usedHarnesses, ['pi']);
  assert.equal(handle.nativeSessionId, id);
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  assert.equal(handle.sessionId, id); assert.notEqual(handle.nativeSessionId, id);
  assert.equal(handle.nativeSessionId, segments.read(f.app, id).active.sessionId);
  assert.deepEqual(handle.historyRow().usedHarnesses, ['pi'], 'selecting an idle runtime is not usage');
  await send(handle, 'Use Qwen');
  assert.deepEqual(handle.historyRow().usedHarnesses, ['pi', 'qwen']);
  assert.equal((await handle.selectAgent('opencode')).ok, true);
  assert.deepEqual(handle.historyRow().usedHarnesses, ['pi', 'qwen']);
  assert.deepEqual((await f.bridge.history(f.app)).chats.find(row => row.id === id).usedHarnesses, ['pi', 'qwen']);
  await f.restart();
  assert.deepEqual((await f.bridge.history(f.app)).chats.find(row => row.id === id).usedHarnesses, ['pi', 'qwen']);
  const restored = await f.bridge.open({ ...options(f), ref: 'used-harnesses-restored', runtimeConversationId: id });
  assert.equal(restored.ok, true, restored.reason);
  assert.deepEqual(restored.session.historyRow().usedHarnesses, ['pi', 'qwen']);
});

test('reopening a switched conversation marks missing native archives as resumed', async t => {
  const f = fixture(t), opened = await f.bridge.open(options(f));
  assert.equal(opened.ok, true, opened.reason);
  await send(opened.session, 'Keep historical context');
  assert.equal((await opened.session.selectAgent('qwen')).ok, true);
  await send(opened.session, 'Use the switched Agent');
  assert.equal((await opened.session.selectAgent('pi')).ok, true);
  await send(opened.session, 'Return to the native Agent');
  const id = opened.session.sessionId;
  const record = segments.read(f.app, id);
  assert.ok(record);
  assert.equal(record.active.adapterId, 'pi');
  assert.ok(record.active.path);
  record.active.modelName = 'dev-coding-large-agent-soduwork';
  await segments.save(f.app, record);
  fs.rmSync(record.active.path, { force: true });
  await f.restart();
  const restored = await f.bridge.open({ ...options(f), ref: 'missing-active-archive', runtimeConversationId: id });
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(f.openings.at(-1).resumePath, '');
  assert.equal(f.openings.at(-1).resumedConversation, true);
});

test('switching persists completed statistics and offsets the next native turn without mutating receipts', async t => {
  const f = fixture(t), opened = await f.bridge.open(options(f)), handle = opened.session;
  await send(handle, 'First Pi turn');
  const first = [...f.archives.values()].at(-1).raw, firstSnapshot = first.snapshot;
  const firstMetric = { fromMessage: 0, toMessage: 1, elapsedMs: 2000, tokens: 11 };
  first.snapshot = () => ({ ...firstSnapshot(), turnMetrics: [firstMetric] });
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  assert.deepEqual(segments.read(f.app, handle.sessionId).prefix.turnMetrics, [firstMetric]);
  assert.deepEqual(handle.snapshot().turnMetrics, [firstMetric]);
  await send(handle, 'Qwen turn');
  assert.equal((await handle.selectAgent('pi')).ok, true);
  await send(handle, 'Second Pi turn');
  const second = [...f.archives.values()].at(-1).raw, secondSnapshot = second.snapshot;
  const nextMetric = { fromMessage: 0, toMessage: 1, elapsedMs: 3000, tokens: 7 };
  second.snapshot = () => ({ ...secondSnapshot(), turnMetrics: [nextMetric] });
  const snap = handle.snapshot(), offset = snap.messages.length - 2;
  assert.deepEqual(snap.turnMetrics, [firstMetric,
    { fromMessage: 2, toMessage: 3, elapsedMs: null, tokens: null },
    { ...nextMetric, fromMessage: offset, toMessage: offset + 1 }]);
  assert.equal(nextMetric.fromMessage, 0, 'native receipt remains local to its segment');
});

test('an existing conversation switched to Codex keeps editable reasoning across model changes and restart', async t => {
  t.mock.method(require('../main/agent-runtime/native-model-catalog'), 'list', () => ({ ok: true, models: [
    { id: 'balanced', reasoningLevels: ['low', 'medium', 'high'], defaultReasoning: 'high' },
    { id: 'limited', reasoningLevels: ['low'], defaultReasoning: 'low' },
  ] }));
  const f = fixture(t), handle = (await f.bridge.open(options(f))).session;
  await send(handle, 'Existing conversation');
  const originalId = handle.sessionId;
  assert.equal((await handle.selectAgent('codex', { modelName: 'balanced' })).ok, true);
  assert.equal(handle.snapshot().thinking.level, 'medium');
  assert.equal((await handle.setThinkingLevel('high')).ok, true);
  await segments.flush(f.app, originalId);
  assert.equal(segments.read(f.app, originalId).active.reasoningEffort, 'high');
  assert.equal((await handle.selectModel('limited')).thinking.level, 'low');
  await segments.flush(f.app, originalId);
  assert.equal(segments.read(f.app, originalId).active.reasoningEffort, 'low');
  await send(handle, 'Use selected effort');
  assert.equal(f.requests.find(row => row.op === 'job.dispatch').input.cfg.codex_reasoning_effort, 'low');
  await f.restart();
  const restored = await f.bridge.open({ ...options(f), runtimeConversationId: originalId, ref: 'restored-codex' });
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.session.sessionId, originalId);
  assert.equal(restored.session.snapshot().modelSelection.name, 'limited');
  assert.equal(restored.session.snapshot().thinking.level, 'low');
  assert.equal((await restored.session.selectModel('balanced')).thinking.level, 'low');
  assert.equal((await restored.session.setThinkingLevel('')).thinking.level, 'medium');
  await restored.session.close();
  assert.equal((await restored.session.setThinkingLevel('high')).ok, false);
});

for (const selection of [undefined, { modelName: '' }, { modelName: 'limited' }]) {
  test(`switching an existing conversation to Codex resolves its initial model for ${JSON.stringify(selection)}`, async t => {
    t.mock.method(require('../main/agent-runtime/native-model-catalog'), 'list', () => ({ ok: true, models: [
      { id: 'balanced', reasoningLevels: ['low', 'medium', 'high'], defaultReasoning: 'high' },
      { id: 'limited', reasoningLevels: ['low'], defaultReasoning: 'low' },
    ] }));
    const f = fixture(t), handle = (await f.bridge.open(options(f))).session;
    await send(handle, 'Existing managed conversation');
    assert.equal((await handle.selectAgent('codex', selection)).ok, true);
    const explicit = selection?.modelName === 'limited';
    assert.equal(handle.snapshot().modelSelection.name, explicit ? 'limited' : 'balanced');
    assert.equal(handle.snapshot().thinking.supported, true);
    assert.equal((await handle.setThinkingLevel(explicit ? 'low' : 'high')).ok, true);
    await send(handle, 'Apply selected Codex settings');
    const dispatch = f.requests.find(row => row.op === 'job.dispatch').input;
    assert.equal(dispatch.cfg.codex_model, explicit ? 'limited' : 'balanced');
    assert.equal(dispatch.cfg.codex_reasoning_effort, explicit ? 'low' : 'high');
  });
}

test('leaving Codex for a managed runtime selects a compatible device model and preserves the conversation', async t => {
  const first = 'local:model-' + 'a'.repeat(32), streaming = 'local:model-' + 'b'.repeat(32);
  const deviceModels = require('../main/local-model-store.cjs');
  t.mock.method(deviceModels, 'get', () => ({ usable: [
    { name: first, capabilityProfile: { streaming: { state: 'unsupported' } } }, { name: streaming },
  ] }));
  t.mock.method(deviceModels, 'resolve', name => [first, streaming].includes(name) ? {
    modelRef: name, name: 'fixture-wire-model', baseUrl: 'https://fixture.invalid/v1', authMode: 'none',
  } : null);
  const hub = t.mock.method(global, 'fetch', async () => Response.json({ ok: false, reason: 'Hub has no models' }));
  const f = fixture(t, { modelConfig: require('../main/pi-session/model-config') });
  const handle = (await f.bridge.open({ ...options(f), adapterId: 'codex', modelName: 'native-model' })).session;
  await send(handle, 'Keep this earlier turn');
  const id = handle.sessionId;
  for (const [target, expected] of [['pi', streaming], ['qwen', streaming], ['codex', 'native-model'], ['opencode', first]]) {
    const switched = await handle.selectAgent(target, target === 'codex' ? { modelName: expected } : undefined);
    assert.equal(switched.ok, true, switched.reason);
    assert.equal(handle.snapshot().modelSelection.name, expected);
    assert.equal(segments.read(f.app, id).active.modelName, expected);
    assert.ok(handle.snapshot().messages.some(message => message.text === 'Keep this earlier turn'));
  }
  assert.equal(hub.mock.callCount(), 0);
});

test('the live conversation can switch to its CLI account when the target has no enterprise model', async t => {
  t.mock.method(require('../main/local-model-store.cjs'), 'get', () => ({ usable: [] }));
  let enterpriseReads = 0;
  const f = fixture(t, { vendorOnly: 'copilot', modelConfig: { async fetchModel(_identity, _name, _type, _opts, _b, agent) {
    if (agent === 'pi') return { ok: true };
    enterpriseReads++; return { ok: false };
  } } });
  const handle = (await f.bridge.open(options(f))).session;
  const result = await handle.selectAgent('copilot');
  assert.equal(result.ok, true, result.reason);
  assert.equal(handle.snapshot().modelSelection.name, 'vendor::copilot::');
  assert.equal(enterpriseReads, 0);
});

test('implicit device selection respects the target preference and an explicit switch selection', async t => {
  const defaults = require('../main/local-agent-model-store.cjs');
  t.mock.method(defaults, 'configured', () => true);
  t.mock.method(defaults, 'fromIdentity', () => ({ configured: true, unavailable: true, modelName: 'local:removed' }));
  const catalogRead = t.mock.method(require('../main/local-model-store.cjs'), 'get', () => ({ usable: [{ name: 'local:other' }] }));
  const f = fixture(t, { modelConfig: require('../main/pi-session/model-config') });
  const handle = (await f.bridge.open({ ...options(f), adapterId: 'codex', modelName: 'native-model' })).session;
  for (const selection of [undefined, { modelName: '' }]) {
    assert.equal((await handle.selectAgent('pi', selection)).ok, false);
    assert.equal(f.openings.at(-1).modelName, '');
    assert.equal(handle.snapshot().adapterId, 'codex');
  }
  const replacement = 'local:model-' + 'c'.repeat(32);
  t.mock.method(require('../main/local-model-store.cjs'), 'resolve', name =>
    name === replacement ? { modelRef: replacement, name: 'fixture', baseUrl: 'https://fixture.invalid/v1' } : null);
  assert.equal((await handle.selectAgent('pi', { modelName: replacement })).ok, true);
  assert.equal(handle.snapshot().modelSelection.name, replacement);
  assert.equal(catalogRead.mock.callCount(), 0);
});

test('switching to Codex with an empty native directory retains an unknown default without invented levels', async t => {
  t.mock.method(require('../main/agent-runtime/native-model-catalog'), 'list', () => ({ ok: true, models: [] }));
  const f = fixture(t), handle = (await f.bridge.open(options(f))).session;
  await send(handle, 'Existing managed conversation');
  assert.equal((await handle.selectAgent('codex')).ok, true);
  assert.equal(handle.snapshot().modelSelection.name, '');
  assert.equal(handle.snapshot().thinking.supported, false);
  assert.deepEqual(handle.snapshot().thinking.levels, []);
  assert.equal((await handle.setThinkingLevel('high')).ok, false);
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
});

test('retired runtime switches preserve the active runtime and transcript without starting a replacement', async t => {
  const f = fixture(t), handle = (await f.bridge.open(options(f))).session, id = handle.sessionId;
  await send(handle, 'Keep this conversation on its current runtime');
  const before = handle.snapshot(), requests = f.requests.length;
  for (const adapterId of ['claude', 'harness2']) {
    const result = await handle.selectAgent(adapterId);
    assert.equal(result.ok, false);
    assert.match(result.reason, /Agent/);
    assert.equal(handle.sessionId, id);
    assert.equal(handle.snapshot().adapterId, before.adapterId);
    assert.deepEqual(handle.snapshot().messages, before.messages);
    assert.equal(f.requests.length, requests);
  }
});

const options = f => ({ app: f.app, ref: 'chat-switch', cwd: f.root, identity: identity('alice'), adapterId: 'pi', modelName: 'model-a',
  resolvePlugins: async ids => ({ items: ids.map(pluginId => ({ pluginId, name: 'Meeting', context: 'Fixture plugin context' })) }) });
async function send(handle, text, turn = {}) { const sent = handle.submit(text, [], turn); assert.equal(sent.accepted, true); const done = await sent.completion; assert.equal(done.ok, true, JSON.stringify(done)); }

test('a pending Pi archive read cannot publish after the logical conversation switches to another native Agent', async t => {
  const f = fixture(t), opened = await f.bridge.open(options(f)), handle = opened.session;
  await send(handle, 'Prefix before the switch');
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  assert.equal((await handle.selectAgent('pi')).ok, true);
  const pi = [...f.archives.values()].at(-1).raw, previous = pi.snapshot;
  pi.snapshot = () => ({ ...previous(), archiveWindow: { totalMessages: 500, totalTools: 0, messageIndices: [], turnMetrics: [] } });
  const wait = Promise.withResolvers();
  pi.readHistoryPage = () => wait.promise;
  const reading = handle.readHistoryPage({ messageEnd: 120, messageLimit: 80 });
  const unavailable = await handle.selectAgent('qwen');
  assert.equal(unavailable.ok, false);
  assert.equal(handle.adapterId, 'pi');
  const bounded = pi.snapshot;
  const history = Array.from({ length: 500 }, (_, i) => ({ role: 'user', text: 'Archived ' + i }));
  pi.snapshot = options => options?.completeHistory ? { ...previous(), messages: history } : bounded();
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  assert.ok(segments.read(f.app, handle.sessionId).prefix.messages.some(message => message.text === 'Archived 0'));
  wait.resolve({});
  await assert.rejects(reading, /执行底座已变化/);
});

test('returning to each started chat restores its own runtime and next-turn model', async t => {
  const f = fixture(t);
  const chats = [];
  for (const [adapterId, modelName] of [['qwen', 'model-a'], ['opencode', 'model-b']]) {
    const opened = await f.bridge.open({ ...options(f), ref: 'chat-' + adapterId });
    assert.equal(opened.ok, true, opened.reason);
    const handle = opened.session;
    await send(handle, 'Begin conversation');
    const switched = await handle.selectAgent(adapterId, { modelName: '' });
    assert.equal(switched.ok, true, switched.reason);
    assert.equal(segments.read(f.app, handle.sessionId).active.modelName, 'model-a');
    await send(handle, 'Use selected runtime');
    if (modelName !== 'model-a') assert.equal((await handle.selectModel(modelName)).ok, true);
    chats.push({ id: handle.sessionId, adapterId, modelName });
    await handle.close();
  }
  await f.restart();
  for (const chat of [chats[0], chats[1], chats[0]]) {
    const restored = await f.bridge.open({ ...options(f), runtimeConversationId: chat.id });
    assert.equal(restored.ok, true, restored.reason);
    assert.equal(restored.session.adapterId, chat.adapterId);
    assert.equal(restored.session.snapshot().modelSelection.name, chat.modelName);
    await restored.session.close();
  }
});

test('switching Runner preserves an indexed image without expanding the new delivery', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const handle = (await f.bridge.open({ ...options(f), adapterId: 'dsh' })).session;
  const image = path.join(f.root, 'goldfish.png');
  fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5F0AAAAASUVORK5CYII=', 'base64'));
  // Windows filesystem timestamps can lag behind the session's wall clock.
  const writtenAt = new Date();
  fs.utimesSync(image, writtenAt, writtenAt);
  const before = await runtime.snapshotAsync(handle);
  const item = before.items.find(row => row.name === 'goldfish.png');
  assert.ok(item);
  assert.equal((await runtime.action(handle, handle.ref, item.artifactId, 'image-full', {})).ok, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await handle.selectAgent('kimi')).ok, true);
  const after = await runtime.snapshotAsync(handle);
  assert.ok(after.items.some(row => row.artifactId === item.artifactId));
  assert.ok(!after.delivery.items.some(row => row.artifactId === item.artifactId));
  assert.ok(!after.got.files.some(row => row.path === image));
  assert.equal((await runtime.action(handle, handle.ref, item.artifactId, 'image-full', {})).ok, true);
});

for (const [from, to] of [['pi', 'dsh'], ['dsh', 'pi'], ['dsh', 'codex-harness'], ['dsh', 'qwen'], ['dsh', 'opencode']]) {
  test(`historical outputs remain addressable when switching ${from} to ${to}`, async t => {
    const f = fixture(t, { nativeOutputs: true }), runtime = require('../main/conversation/artifact-runtime');
    const handle = (await f.bridge.open({ ...options(f), adapterId: from })).session;
    const file = path.join(f.root, 'saved.txt');
    fs.writeFileSync(file, 'Retained content');
    // Filesystem write timestamps can precede the session's wall-clock boundary.
    const writtenAt = new Date();
    fs.utimesSync(file, writtenAt, writtenAt);
    const item = (await runtime.snapshotAsync(handle)).items.find(row => row.name === 'saved.txt');
    assert.ok(item);
    await new Promise(resolve => setTimeout(resolve, 20));
    const result = await handle.selectAgent(to);
    assert.equal(result.ok, true, result.reason);
    const after = await runtime.snapshotAsync(handle), retained = after.items.find(row => row.artifactId === item.artifactId);
    assert.equal(retained.historical, true);
    assert.equal(retained.primary, false);
    assert.equal(retained.changedInTurn, false);
    assert.equal((await runtime.action(handle, handle.ref, item.artifactId, 'read', {})).text, 'Retained content');
    assert.ok(!after.delivery.items.some(row => row.artifactId === item.artifactId));
  });
}

test('repeated switches and cold reopening retain exact outputs without claiming them as new delivery', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const handle = (await f.bridge.open({ ...options(f), adapterId: 'dsh' })).session;
  fs.writeFileSync(path.join(f.root, 'first.txt'), 'First content');
  // Align fixture timestamps with the session clock, as in the single-switch
  // cases above; filesystem timestamps may otherwise precede the turn boundary.
  const firstWrittenAt = new Date();
  fs.utimesSync(path.join(f.root, 'first.txt'), firstWrittenAt, firstWrittenAt);
  const first = (await runtime.snapshotAsync(handle)).items.find(row => row.name === 'first.txt');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await handle.selectAgent('kimi')).ok, true);
  fs.writeFileSync(path.join(f.root, 'second.txt'), 'Second content');
  const secondWrittenAt = new Date();
  fs.utimesSync(path.join(f.root, 'second.txt'), secondWrittenAt, secondWrittenAt);
  const second = (await runtime.snapshotAsync(handle)).items.find(row => row.name === 'second.txt');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  const id = handle.sessionId;
  const saved = segments.read(f.app, id).artifactHistory;
  assert.ok(saved.items.some(row => row.metadata.artifactId === first.artifactId));
  assert.ok(saved.items.some(row => row.metadata.artifactId === second.artifactId));
  await f.restart();
  const reopened = await f.bridge.open({ ...options(f), ref: 'restored-outputs', runtimeConversationId: id });
  assert.equal(reopened.ok, true, reopened.reason);
  await waitIdle(reopened.session);
  const after = await runtime.snapshotAsync(reopened.session);
  for (const item of [first, second]) {
    assert.ok(after.items.some(row => row.artifactId === item.artifactId && row.historical));
    assert.ok(!after.delivery.items.some(row => row.artifactId === item.artifactId));
    assert.equal((await runtime.action(reopened.session, reopened.session.ref, item.artifactId, 'read', {})).ok, true);
  }
  await f.restart();
  const denied = await f.bridge.open({ ...options(f), identity: identity('another-owner'), runtimeConversationId: id });
  assert.equal(denied.ok, false);
});

test('an unreadable output snapshot refuses the switch and retains the old runtime', async t => {
  const f = fixture(t, { nativeOutputs: true });
  const handle = (await f.bridge.open(options(f))).session;
  const native = [...f.archives.values()][0].raw;
  native.outputSnapshotAsync = async () => { throw Error('Output index unavailable'); };
  const result = await handle.selectAgent('kimi');
  assert.equal(result.ok, false);
  assert.match(result.reason, /Output index unavailable/);
  assert.equal(handle.adapterId, 'pi');
  assert.equal(segments.read(f.app, handle.sessionId), null);
});

test('an output read started before a runtime switch cannot return the old source afterward', async t => {
  const f = fixture(t, { nativeOutputs: true }), runtime = require('../main/conversation/artifact-runtime');
  const handle = (await f.bridge.open(options(f))).session;
  const native = [...f.archives.values()][0].raw, original = native.outputSnapshotAsync;
  let release, entered, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  native.outputSnapshotAsync = async () => {
    const value = await original();
    if (++calls === 1) { entered(); await pending; }
    return value;
  };
  const reading = runtime.snapshotAsync(handle);
  const rejected = assert.rejects(reading, { code: 'ARTIFACT_SOURCE_CHANGED' });
  await started;
  assert.equal((await handle.selectAgent('kimi')).ok, true);
  release(); await rejected;
});

async function waitIdle(handle) {
  for (let n = 0; n < 200; n++) {
    if (handle.snapshot().status === 'idle' && !handle.inFlight()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('The restored review conversation did not become idle');
}

for (const spec of catalog.runnerRuntimes()) test(spec.id + ': controlled receipts survive restart without claiming native admission', async t => {
  const f = fixture(t); f.strictMissing = true;
  const handle = (await f.bridge.open(options(f))).session;
  await send(handle, 'Requirement draft');
  if (spec.id === 'freehand') {
    assert.equal((await handle.selectAgent(spec.id)).ok, false, 'no implicit upgrade to full access');
    assert.equal(f.requests.some(row => row.op === 'job.dispatch'), false);
    return;
  }
  assert.equal((await handle.selectAgent(spec.id)).ok, true);
  const id = handle.sessionId;
  assert.equal(handle.bindTask('requirement', 'Existing requirement').ok, true);
  handle.appendTaskMessage('user', 'Execute the requirement', [], 'requirement', 'request');
  handle.appendTaskMessage('assistant', 'Completed delivery', [], 'requirement', 'result');
  handle.taskExecutionChanged({ taskId: 'requirement', status: 'completed' });
  await segments.flush(f.app, id);
  const active = segments.read(f.app, id).active;
  assert.equal(active.started, false, 'task output is not a native dispatch acknowledgement');
  await f.restart();
  const reopened = await f.bridge.open({ ...options(f), ref: 'review-reopen', runtimeConversationId: id });
  assert.equal(reopened.ok, true, reopened.reason);
  await waitIdle(reopened.session);
  assert.match(JSON.stringify(reopened.session.snapshot().messages), /Completed delivery/);
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
  const task = { id: 'requirement', title: 'Existing requirement', ownerClientId: 'test-device',
    workRouting: { conversationTurn: { conversationId: id } } };
  let allowed = true, checks = 0;
  const review = await require('../main/pi-session/acceptance-turn').prepare({
    identity: identity('alice'), taskId: task.id, requested: { acceptanceExecutionSession: true },
    runtime: { handle: reopened.session }, request: async () => { checks++;
      return { task, canDecide: allowed, approvalId: 'approval', artifactVersionId: 'delivery-v1',
        requirementVersion: 1, criteria: [{ id: 'criterion', label: 'Complete content' }],
        attachments: [], artifact: { manifest: { text: 'Existing delivery' } } }; } });
  const reviewSent = reopened.session.submit(review.displayText, [], { beforeTurn: review.beforeTurn, promptText: review.text });
  assert.equal(reviewSent.accepted, true);
  assert.equal((await reviewSent.completion).ok, true);
  assert.equal(checks, 2, 'review authorization is checked again at the turn boundary');
  const starts = f.requests.filter(row => row.op === 'job.dispatch');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].input.cli, spec.id);
  assert.equal(starts[0].input.ctx.workDir, f.root);
  assert.match(starts[0].input.task.note, /delivery-v1/);
  assert.doesNotMatch(starts[0].input.ctx.conversationUserText, /delivery-v1/);
  assert.ok(f.runs.has(active.sessionId), 'first dispatch retains the segment and its task-output journal');
  await f.restart();
  const again = await f.bridge.open({ ...options(f), ref: 'review-again', runtimeConversationId: id });
  assert.equal(again.ok, true, again.reason);
  await waitIdle(again.session);
  await send(again.session, 'One explicit follow-up');
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 1);
  assert.equal(f.requests.filter(row => row.op === 'job.comment').length, 1);
  allowed = false;
  const refused = again.session.submit(review.displayText, [], { beforeTurn: review.beforeTurn, promptText: review.text });
  assert.equal((await refused.completion).ok, false);
  assert.equal(f.requests.filter(row => row.op === 'job.comment').length, 1, 'revocation cannot start another review');
});

test('a journal-only Codex host opens and sends the next ordinary message under its original identity', async t => {
  const f = fixture(t); f.strictMissing = true;
  const nativeDispatchId = 'chat:chat-requirement:codex';
  const id = require('../main/agent-runtime/runner-adapter').runnerRefForDispatch(nativeDispatchId);
  const journal = await require('../main/conversation/task-output-journal').create(f.app, id);
  journal.append(0, { kind: 'message', role: 'user', text: 'Original request', taskId: 'requirement' });
  journal.append(0, { kind: 'message', role: 'assistant', text: 'Prior delivery', taskId: 'requirement' });
  journal.close();
  const native = { ...options(f), adapterId: 'codex', modelName: 'native-model', resumePath: id,
    nativeDispatchId, nativeSessionStarted: false, ref: 'chat-followup' };
  const opened = await f.bridge.open(native);
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.session.sessionId, id);
  assert.match(JSON.stringify(opened.session.snapshot().messages), /Prior delivery/);
  assert.equal(f.requests.filter(req => req.op === 'job.dispatch').length, 0);
  await send(opened.session, 'Explain the last result');
  const dispatched = f.requests.filter(req => req.op === 'job.dispatch');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].input.ctx.conversationUserText, 'Explain the last result');
  assert.match(dispatched[0].input.task.note, /Prior delivery/);
  assert.equal(dispatched[0].input.dispatchId, nativeDispatchId);
  await f.restart();
  const again = await f.bridge.open({ ...native, nativeSessionStarted: true });
  assert.equal(again.ok, true, again.reason);
  await waitIdle(again.session);
  assert.match(JSON.stringify(again.session.snapshot().messages), /Prior delivery/);
  await send(again.session, 'Follow up again');
  assert.equal(f.requests.filter(req => req.op === 'job.dispatch').length, 1);
  assert.equal(f.requests.filter(req => req.op === 'job.comment').length, 1);
});

test('legacy message-count admission is repaired only with durable Runner absence proof', async t => {
  const f = fixture(t); f.strictMissing = true;
  const handle = (await f.bridge.open(options(f))).session;
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  const id = handle.sessionId;
  handle.appendTaskMessage('assistant', 'Existing controlled delivery', [], 'requirement', 'result');
  await segments.flush(f.app, id);
  const record = segments.read(f.app, id);
  await segments.save(f.app, { ...record, active: { ...record.active, nativeDispatchId: undefined, started: true } });
  await f.restart();
  const opened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(opened.ok, true, opened.reason);
  await waitIdle(opened.session);
  assert.ok(f.requests.some(row => row.op === 'job.has' && row.input.ref === record.active.sessionId));
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
  assert.match(JSON.stringify(opened.session.snapshot().messages), /Existing controlled delivery/);
  let current = opened.session;
  const repaired = segments.read(f.app, id), durations = [];
  for (let cycle = 0; cycle < 25; cycle++) {
    await f.restart();
    const startedAt = performance.now();
    const next = await f.bridge.open({ ...options(f), ref: 'repeated-open-' + cycle, runtimeConversationId: id });
    assert.equal(next.ok, true, next.reason);
    await waitIdle(next.session); current = next.session;
    durations.push(performance.now() - startedAt);
    const saved = segments.read(f.app, id);
    assert.equal(saved.active.sessionId, repaired.active.sessionId);
    assert.equal(saved.segments.length, repaired.segments.length);
    assert.deepEqual(saved.prefix, repaired.prefix);
    assert.equal(current.snapshot().messages.filter(row => JSON.stringify(row).includes('Existing controlled delivery')).length, 1);
    assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
  }
  durations.sort((a, b) => a - b);
  t.diagnostic('Isolated cold open: 25 cycles, p95 ' + durations[23].toFixed(2) + ' ms, max ' + durations[24].toFixed(2) + ' ms');
  await send(current, 'Analyze only');
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 1);
});

test('legacy native repair remains retryable when the public manifest cannot be committed', async t => {
  const f = fixture(t); f.strictMissing = true;
  const handle = (await f.bridge.open(options(f))).session;
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  const id = handle.sessionId;
  assert.equal(handle.bindTask('requirement', 'Existing requirement').ok, true);
  handle.appendTaskMessage('assistant', 'Durable delivery', [], 'requirement', 'result');
  await segments.flush(f.app, id);
  const record = segments.read(f.app, id);
  await segments.save(f.app, { ...record, active: { ...record.active, nativeDispatchId: undefined, started: true } });
  await f.restart();
  const blocked = t.mock.method(segments, 'save', async () => { throw Error('Isolated manifest write failure'); });
  const failed = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(failed.ok, false);
  assert.equal(segments.read(f.app, id).active.sessionId, record.active.sessionId);
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
  blocked.mock.restore();
  const reopened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(reopened.ok, true, reopened.reason);
  await waitIdle(reopened.session);
  assert.equal(reopened.session.sessionId, id);
  assert.match(JSON.stringify(reopened.session.snapshot().messages), /Durable delivery/);
  assert.ok(reopened.session.taskBindings.some(binding => binding.taskId === 'requirement'));
  await send(reopened.session, 'Analyze only');
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 1);
});

for (const [name, evidence] of [
  ['offline', Error('Runner request timed out')],
  ['old Runner', { has: false }],
  ['a ledger without a work-lane check', { has: false, inflight: false, persisted: false, admissionDurable: true, bootId: 'boot' }],
  ['a registered request still awaiting admission', { has: false, inflight: false, persisted: false, admissionDurable: true,
    localWorkPending: true, bootId: 'boot' }],
  ['active admission', { has: true, inflight: true, persisted: true, admissionDurable: true, bootId: 'boot' }],
  ['retained admission', { has: true, inflight: false, persisted: true, admissionDurable: true, bootId: 'boot' }],
]) test('missing legacy native archive stays fenced with ' + name, async t => {
  const f = fixture(t); f.strictMissing = true; f.absence = evidence;
  const handle = (await f.bridge.open(options(f))).session;
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  const id = handle.sessionId;
  handle.appendTaskMessage('assistant', 'Retained delivery', [], 'requirement', 'result');
  await segments.flush(f.app, id);
  const record = segments.read(f.app, id);
  await segments.save(f.app, { ...record, active: { ...record.active, nativeDispatchId: undefined, started: true } });
  await f.restart();
  const opened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.session.submit('Analyze only', []).queued, true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
  assert.equal(f.requests.filter(row => row.op === 'job.comment').length, 0);
  assert.equal(segments.read(f.app, id).active.sessionId, record.active.sessionId);
});

test('a stale unstarted manifest observes its durable native turn before accepting analysis', async t => {
  const f = fixture(t); f.strictMissing = true;
  const handle = (await f.bridge.open(options(f))).session;
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  await send(handle, 'A native turn admitted before the manifest write');
  const id = handle.sessionId;
  await segments.flush(f.app, id);
  const record = segments.read(f.app, id);
  await segments.save(f.app, { ...record, active: { ...record.active, started: false } });
  await f.restart();
  const opened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(opened.ok, true, opened.reason);
  await waitIdle(opened.session);
  await send(opened.session, 'Analyze only');
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 1);
  assert.equal(f.requests.filter(row => row.op === 'job.comment').length, 1);
});

for (const boundary of [{ after: 1, kind: 'message', role: 'assistant', text: 'Native-bound receipt' },
  { after: 0, kind: 'context-sent' }]) test('local native history prevents recreating an apparently absent segment: ' + boundary.kind, async t => {
  const f = fixture(t); f.strictMissing = true;
  const handle = (await f.bridge.open(options(f))).session;
  assert.equal((await handle.selectAgent('qwen')).ok, true);
  const id = handle.sessionId;
  await segments.flush(f.app, id);
  const record = segments.read(f.app, id);
  const journal = await require('../main/conversation/task-output-journal').create(f.app, record.active.sessionId);
  journal.append(boundary.after, boundary); journal.close();
  await segments.save(f.app, { ...record, active: { ...record.active, nativeDispatchId: undefined, started: true } });
  await f.restart();
  const opened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.session.submit('Analyze only', []).queued, true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.requests.filter(row => row.op === 'job.dispatch').length, 0);
  assert.equal(f.requests.filter(row => row.op === 'job.comment').length, 0);
  assert.equal(segments.read(f.app, id).active.sessionId, record.active.sessionId);
});

function workArchive(f) {
  const row = { id: 'reserved-work', title: '仅表单草稿', adapterId: 'pi', cwd: f.root,
    path: path.join(f.root, 'reserved-work.jsonl'), count: 0, workOnly: true,
    workOwner: segments.scope(identity('alice')) };
  fs.writeFileSync(row.path, JSON.stringify({ type: 'session', id: row.id }) + '\n');
  f.archives.set(row.path, { raw: { sessionId: row.id, historyRow: () => row }, messages: [] });
  return { id: row.id, title: row.title, path: row.path, cwd: row.cwd, owner: row.workOwner };
}

test('空表单会话首次选择非 Pi 底座，保留公开身份且不初始化旧 Pi', async t => {
  const f = fixture(t), work = workArchive(f), accessPolicy = require('../main/access-control/policy').create('readonly', f.root);
  const opened = await f.bridge.open({ ...options(f), adapterId: 'qwen', modelName: 'chosen-model', accessPolicy,
    workConversation: work, validateWorkConversation: async () => {} });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.session.sessionId, work.id);
  assert.equal(opened.session.adapterId, 'qwen');
  assert.equal(opened.session.snapshot().accessPolicy.mode, 'readonly');
  assert.equal(opened.session.snapshot().modelSelection.name, 'chosen-model');
  assert.equal(f.openings.length, 0, '旧 Pi 只提供存档身份，不初始化 Pi Agent');
  assert.equal(f.requests.some(x => x.op === 'job.dispatch'), false, '建立底座不发送任务');
  assert.equal(segments.read(f.app, work.id).active.adapterId, 'qwen');
  await send(opened.session, '后续正常任务');
  const history = await f.bridge.history(f.app);
  assert.equal(history.chats.length, 1);
  assert.equal(history.chats[0].id, work.id);
  await f.restart();
  const restored = await f.bridge.open({ ...options(f), ref: 'reopen-work', runtimeConversationId: work.id });
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.session.sessionId, work.id);
  assert.equal(restored.session.adapterId, 'qwen');
});

test('首次选底座失败或账号失效不写切换清单、不吞原表单会话', async t => {
  const f = fixture(t), work = workArchive(f);
  const denied = await f.bridge.open({ ...options(f), adapterId: 'qwen', modelName: 'denied',
    workConversation: work, validateWorkConversation: async () => {} });
  assert.equal(denied.ok, false);
  assert.equal(segments.read(f.app, work.id), null);
  let checked = 0;
  const changed = await f.bridge.open({ ...options(f), adapterId: 'qwen', workConversation: work,
    validateWorkConversation: async () => { if (++checked > 1) throw Error('账号已经切换'); } });
  assert.equal(changed.ok, false);
  assert.match(changed.reason, /账号已经切换/);
  assert.equal(segments.read(f.app, work.id), null);
  assert.equal(f.bridge.list().length, 0);
  assert.equal(f.openings.length, 0);
  assert.ok(fs.existsSync(work.path));
});

test('同一空表单会话不能并发启动两个底座，失败写盘后仍能重试', async t => {
  const f = fixture(t), work = workArchive(f);
  let release;
  const gate = new Promise(done => { release = done; });
  const first = f.bridge.open({ ...options(f), adapterId: 'qwen', workConversation: work,
    validateWorkConversation: async () => { await gate; } });
  const duplicate = await f.bridge.open({ ...options(f), ref: 'another-window', adapterId: 'opencode',
    workConversation: work, validateWorkConversation: async () => {} });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.reason, /正在接入/);
  const saving = t.mock.method(segments, 'save', async () => { throw Error('隔离写盘失败'); });
  release();
  assert.equal((await first).ok, false);
  assert.equal(segments.read(f.app, work.id), null);
  assert.equal(f.bridge.list().length, 0);
  saving.mock.restore();
  const retried = await f.bridge.open({ ...options(f), adapterId: 'qwen', workConversation: work,
    validateWorkConversation: async () => {} });
  assert.equal(retried.ok, true, retried.reason);
  assert.equal(retried.session.sessionId, work.id);
});

test('Pi 首次绑定复用草稿首开锁，并发请求不进底座且失败后可重试', async t => {
  const f = fixture(t), work = workArchive(f);
  let release;
  const gate = new Promise(done => { release = done; });
  const first = f.bridge.open({ ...options(f), resumePath: work.path, workConversationId: work.id,
    validateWorkConversation: async () => { await gate; throw Error('账号已经切换'); } });
  const duplicate = await f.bridge.open({ ...options(f), ref: 'other-window', resumePath: work.path,
    workConversationId: work.id, validateWorkConversation: async () => {} });
  assert.equal(duplicate.ok, false); assert.match(duplicate.reason, /正在接入/);
  assert.equal(f.openings.length, 0, 'duplicate request cannot initialize Pi before the first validation');
  release();
  assert.equal((await first).ok, false); assert.equal(f.openings.length, 0);
  const retried = await f.bridge.open({ ...options(f), resumePath: work.path, workConversationId: work.id,
    validateWorkConversation: async () => {} });
  assert.equal(retried.ok, true, retried.reason); assert.equal(retried.session.sessionId, work.id);
  assert.equal(f.openings.length, 1);
  assert.equal(segments.read(f.app, work.id), null, 'Pi first open must not create a substrate switch record');
});

test('Agent switch survives managed-storage rename errors and a failed save keeps the original conversation retryable', async t => {
  const f = fixture(t), opened = await f.bridge.open(options(f));
  assert.equal(opened.ok, true, opened.reason);
  const h = opened.session, id = h.sessionId;
  await send(h, 'Keep this existing conversation');
  const before = h.snapshot(), rename = fs.renameSync, copy = fs.copyFileSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (source.includes('conversation-models')) throw Object.assign(Error('private profile EXDEV'), { code:'EXDEV' });
    return rename(source, target);
  });
  const copyFailure = t.mock.method(fs, 'copyFileSync', (source, target, flags) => {
    if (source.includes('conversation-models') && source.endsWith('.tmp')) {
      fs.writeFileSync(target, 'partial');
      throw Object.assign(Error('private profile EIO'), { code:'EIO' });
    }
    return copy(source, target, flags);
  });
  const rejected = await h.selectAgent('opencode');
  assert.equal(rejected.ok, false);
  assert.doesNotMatch(rejected.reason, /private profile|EXDEV|EIO|rename/);
  assert.equal(h.adapterId, 'pi');
  assert.equal(h.sessionId, id);
  assert.deepEqual(h.snapshot().messages, before.messages);
  assert.equal(h.snapshot().runtimeSwitching, false);
  assert.equal(segments.read(f.app, id), null);
  copyFailure.mock.restore();
  const accepted = await h.selectAgent('opencode');
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(h.adapterId, 'opencode');
  assert.equal(h.sessionId, id);
  assert.deepEqual(h.snapshot().messages, before.messages);
  assert.equal(fs.readdirSync(path.join(f.root, 'conversation-models')).some(n => n.endsWith('.tmp')), false);
});

test('Pi -> OpenCode -> Qwen -> Pi keeps one public conversation and bounded context, then reopens', async t => {
  const f = fixture(t), opened = await f.bridge.open(options(f)); assert.equal(opened.ok, true, opened.reason);
  const h = opened.session, id = h.sessionId, ref = h.ref; let events = 0; h.on(() => events++);
  await send(h, 'Remember cobalt-42; edit existing files, do not send email');
  for (const agent of ['opencode', 'qwen', 'pi']) {
    const result = await h.selectAgent(agent); assert.equal(result.ok, true, result.reason);
    assert.equal(h.adapterId, agent); assert.equal(h.sessionId, id); assert.equal(h.ref, ref); assert.equal(h.cwd, f.root);
    await send(h, 'Continue ' + agent);
  }
  assert.equal(h.snapshot().messages.filter(m => m.role === 'user').length, 4);
  assert.deepEqual(h.snapshot().messages.filter(m => m.role === 'assistant').map(m => m.sourceAgent.agentId), ['pi', 'opencode', 'qwen', 'pi']);
  assert.ok(events > 4); assert.equal(f.bridge.list().length, 1);
  assert.ok(f.requests.filter(r => r.op === 'job.dispatch').every(r => r.input.task.note.includes('cobalt-42')));
  assert.ok(f.openings.at(-1).contextPrompts.some(p => p.includes('cobalt-42')));
  assert.deepEqual(h.snapshot().activePlugins, ['meeting']);
  await h.close(); const history = await f.bridge.history(f.app); assert.equal(history.chats.length, 1); assert.equal(history.chats[0].id, id);
  const archive = await f.bridge.archivedConversation(f.app, id);
  await f.restart();
  const resumed = await f.bridge.open({ ...options(f), ref: 'chat-reopen', runtimeConversationId: id, resumePath: archive.path });
  assert.equal(resumed.ok, true, resumed.reason); assert.equal(resumed.session.sessionId, id);
  assert.equal(resumed.session.snapshot().messages.filter(m => m.role === 'user').length, 4);
  assert.deepEqual(resumed.session.snapshot().messages.filter(m => m.role === 'assistant').map(m => m.sourceAgent.agentId), ['pi', 'opencode', 'qwen', 'pi']);
  const manifest = segments.read(f.app, id);
  assert.deepEqual(manifest.prefix.messages.filter(m => m.role === 'assistant').map(m => m.sourceAgent.agentId), ['pi', 'opencode', 'qwen']);
  assert.equal(manifest.active.adapterId, 'pi'); assert.equal(manifest.segments.length, 3);
  assert.equal(JSON.stringify(manifest).includes('fixture-secret'), false);
  await resumed.session.close(); await f.bridge.archiveHistory(f.app, id);
  assert.equal((await f.bridge.history(f.app)).chats.length, 0);
  assert.equal((await f.bridge.permanentlyDeleteHistory(f.app, id)).ok, true);
  assert.equal(segments.read(f.app, id), null);
});

test('busy/unavailable/unauthorized switches keep the original executor and selection intact', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session;
  await send(h, 'Original'); const original = h.snapshot();
  f.busy = true; assert.equal((await h.selectAgent('qwen')).ok, false); f.busy = false;
  f.unavailable = 'opencode'; assert.equal((await h.selectAgent('opencode')).ok, false); f.unavailable = '';
  assert.equal((await h.selectAgent('qwen', { modelName: 'denied' })).ok, false);
  assert.equal(h.adapterId, 'pi'); assert.deepEqual(h.snapshot().messages, original.messages);
  assert.equal(segments.read(f.app, h.sessionId), null);
  await send(h, 'Still works');
});

test('switch transaction blocks sends/duplicate switches and rejects changed account before commit', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session;
  let release; f.gate = new Promise(r => { release = r; }); let checks = 0;
  const pending = h.selectAgent('qwen', { validate: async () => { if (++checks > 1) throw Error('Account changed'); } });
  await new Promise(r => setImmediate(r));
  assert.equal(h.submit('must not run').accepted, false); assert.equal((await h.selectAgent('opencode')).ok, false);
  release(); assert.equal((await pending).ok, false); assert.equal(h.adapterId, 'pi');
  assert.equal(segments.read(f.app, h.sessionId), null);
});

test('restoring a switched conversation refuses another account', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session;
  await send(h, 'Private context'); assert.equal((await h.selectAgent('qwen')).ok, true);
  const id = h.sessionId; await f.restart();
  const result = await f.bridge.open({ ...options(f), runtimeConversationId: id, identity: identity('bob') });
  assert.equal(result.ok, false); assert.match(result.reason, /另一个账号/);
});

test('closing while a switch is saving cancels the candidate without resurrecting the conversation', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session, id = h.sessionId;
  const original = segments.save; let release, entered;
  const saved = new Promise(r => { entered = r; });
  const gate = new Promise(r => { release = r; });
  segments.save = async (...args) => { await original(...args); entered(); await gate; };
  t.after(() => { segments.save = original; });
  const changing = h.selectAgent('qwen'); await saved;
  const closing = h.close(); await new Promise(r => setImmediate(r));
  release(); assert.equal((await changing).ok, false); await closing;
  assert.equal(f.bridge.list().length, 0); assert.equal(segments.read(f.app, id), null);
});

test('deleting an open switched conversation closes all executors and cannot recreate its manifest', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session, id = h.sessionId;
  await send(h, 'Keep history'); assert.equal((await h.selectAgent('qwen')).ok, true);
  await send(h, 'Qwen turn'); await f.bridge.archiveHistory(f.app, id);
  assert.equal((await f.bridge.permanentlyDeleteHistory(f.app, id)).ok, true);
  assert.equal(f.bridge.list().length, 0); assert.equal(segments.read(f.app, id), null);
  assert.equal((await f.bridge.history(f.app)).chats.length, 0);
  assert.equal(h.submit('Cannot resurrect').accepted, false);
});

test('requirements first linked by a middle Agent keep their original project and ownership after another switch', async t => {
  const context = require('../main/conversation/requirement-context');
  const f = fixture(t), h = (await f.bridge.open(options(f))).session, auth = identity('alice');
  assert.equal((await h.selectAgent('opencode')).ok, true);
  const task = { id: 'requirement-1', projectId: 'project-1', ownerClientId: auth.clientId };
  const request = async () => task, runtime = { app: f.app, handle: h, identity: auth, workRoot: f.root };
  await context.validate(runtime, task, {}, {}, request);
  assert.equal((await h.selectAgent('qwen')).ok, true);
  assert.equal(context.assertOwner(f.app, h, auth).projectId, 'project-1');
  await context.validate(runtime, task, {}, {}, request);
  await assert.rejects(context.validate(runtime, { ...task, projectId: 'other' }, {}, {}, request), /不属于同一项目/);
  assert.throws(() => context.assertOwner(f.app, h, identity('bob')), /另一个账号/);
});


test('large file receipts remain available by stable historical ID after Agent switch and reopen', async t => {
  const f = fixture(t), opened = await f.bridge.open(options(f));
  assert.equal(opened.ok, true, opened.reason);
  const h = opened.session, id = h.sessionId;
  await send(h, 'Create a file');
  const native = [...f.archives.values()][0].raw, before = native.snapshot;
  const content = 'original file body\n'.repeat(30000);
  const receipt = { id: 'write-1', name: 'write', args: { path: 'result.js', content }, result: 'saved', state: 'done', after: 1 };
  native.snapshot = () => ({ ...before(), tools: [receipt] });
  native.toolDetail = callId => callId === receipt.id ? receipt : null;
  assert.equal(h.uiSnapshot().tools[0].detailsDeferred, true);
  const result = await h.selectAgent('opencode'); assert.equal(result.ok, true, result.reason);
  await send(h, 'Continue');
  const tool = h.uiSnapshot().tools[0];
  assert.notEqual(tool.id, receipt.id); assert.equal(tool.detailsDeferred, true);
  assert.equal(h.toolDetail(tool.id).args.content, content);
  await f.restart();
  const restored = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.session.toolDetail(tool.id).args.content, content);
  assert.equal(restored.session.uiSnapshot().tools[0].detailsDeferred, true);
});

test('switching a process-backed Pi loads full tool receipts before disposing its source segment', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session;
  await send(h, 'Create complete file');
  const native = [...f.archives.values()][0].raw, original = native.snapshot;
  const content = 'Unabridged file receipt.\n'.repeat(10000);
  const receipt = { id: 'remote-write', name: 'write', args: { path: 'result.js', content },
    result: 'saved', state: 'done', after: 1 };
  const summary = require('../main/pi-session/tool-detail').project(receipt);
  let snapshots = 0, closed = false;
  native.snapshot = () => ({ ...original(), tools: [summary] });
  native.snapshotAsync = async () => { snapshots++; assert.equal(closed, false); return { ...original(), tools: [receipt] }; };
  native.toolDetail = async id => id === receipt.id ? receipt : null;
  const close = native.close; native.close = () => { closed = true; return close(); };
  assert.equal((await h.toolDetail(receipt.id)).args.content, content);
  assert.equal(h.snapshot().tools[0].args.content, undefined);
  const switched = await h.selectAgent('qwen');
  assert.equal(switched.ok, true, switched.reason); assert.equal(snapshots, 1); assert.equal(closed, true);
  const historical = h.snapshot().tools[0];
  assert.equal((await h.toolDetail(historical.id)).args.content, content);
  const id = h.sessionId; await f.restart();
  const restored = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(restored.ok, true, restored.reason);
  assert.equal((await restored.session.toolDetail(historical.id)).args.content, content);
});

test('delivery capture crosses the public facade and follows each newly selected native runtime', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session;
  const capture = async () => ({ frozen: true }); h.captureDelivery = capture;
  assert.equal([...f.archives.values()][0].raw.captureDelivery, capture);
  const custom = () => ({ decorated: true }), initialModel = [...f.archives.values()][0].raw.selectModel;
  h.selectModel = custom;
  assert.equal([...f.archives.values()][0].raw.selectModel, initialModel, 'other service method decorators remain local');
  await send(h, 'Preserve delivery boundary');
  assert.equal((await h.selectAgent('qwen')).ok, true);
  const record = h[Symbol.for('soduwork.agent-runtime.record')];
  const runner = require('../main/agent-runtime/runner-adapter').getRunnerSessionDetails(record.session).handle;
  assert.equal(runner.captureDelivery, capture);
  assert.equal((await h.selectAgent('pi')).ok, true);
  assert.equal([...f.archives.values()].at(-1).raw.captureDelivery, capture);
});

test('failed full-snapshot reads retain the source runtime and cannot persist incomplete tool history', async t => {
  const f = fixture(t), h = (await f.bridge.open(options(f))).session;
  await send(h, 'Keep original context');
  const native = [...f.archives.values()][0].raw, before = h.snapshot();
  native.snapshotAsync = async () => { throw Error('完整执行回执暂时不可读'); };
  const rejected = await h.selectAgent('qwen');
  assert.equal(rejected.ok, false); assert.match(rejected.reason, /完整执行回执/);
  assert.equal(h.adapterId, 'pi'); assert.equal(h.snapshot().runtimeSwitching, false);
  assert.deepEqual(h.snapshot().messages, before.messages);
  assert.equal(segments.read(f.app, h.sessionId), null); assert.equal(f.requests.length, 0);
  native.snapshotAsync = async () => native.snapshot();
  assert.equal((await h.selectAgent('qwen')).ok, true);
});

test('ordinary connector resolver survives Pi -> OpenCode -> Qwen -> Pi without a business plugin', async t => {
  const f = fixture(t); let issued = 0, cleaned = 0;
  const resolveConnectors = async () => ({ guide: 'SWITCH-CONNECTOR-' + (++issued), servers: ['fixture'],
    cleanup() { cleaned++; } });
  const opened = await f.bridge.open({ ...options(f), activePluginIds: [], resolveConnectors });
  assert.equal(opened.ok, true);
  const h = opened.session;
  for (const agent of ['opencode', 'qwen']) {
    assert.equal((await h.selectAgent(agent)).ok, true);
    await send(h, 'Read #fixture', { interactiveConnectors: true, submissionId: 'read-' + agent });
  }
  const notes = f.requests.filter(row => row.op === 'job.dispatch').map(row => row.input.task.note);
  assert.match(notes[0], /SWITCH-CONNECTOR-1/); assert.match(notes[1], /SWITCH-CONNECTOR-2/);
  assert.equal(cleaned, 2); assert.deepEqual(h.snapshot().activePlugins, []);
  assert.equal((await h.selectAgent('pi')).ok, true);
  assert.equal(f.openings.at(-1).resolveConnectors, resolveConnectors);
  assert.doesNotMatch(JSON.stringify(h.snapshot()), /SWITCH-CONNECTOR/);
});


test('长会话旧凭据过期后使用同账号新凭据切换并保留上下文', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t), initial = options(f);
  const opened = await f.bridge.open(initial);
  assert.equal(opened.ok, true, opened.reason);
  const h = opened.session, id = h.sessionId;
  await send(h, 'Keep the original conversation after login renewal');
  for (const agent of ['opencode', 'qwen', 'pi']) {
    now += 3601000;
    const renewed = identity('alice');
    assert.throws(() => segments.scope(initial.identity), /会话已失效/);
    const result = await h.selectAgent(agent, { identity: renewed });
    assert.equal(result.ok, true, result.reason);
    assert.equal(h.adapterId, agent);
    assert.equal(h.sessionId, id);
    assert.equal(segments.read(f.app, id).owner, segments.scope(renewed));
    assert.equal(h.snapshot().messages[0].text, 'Keep the original conversation after login renewal');
    await send(h, 'Continue with ' + agent);
  }
  assert.equal(h.snapshot().messages.filter(m => m.role === 'user').length, 4);
  await f.restart();
  const reopened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
  assert.equal(reopened.ok, true, reopened.reason);
  assert.equal(reopened.session.snapshot().messages.filter(m => m.role === 'user').length, 4);
});

test('切换只接受原账号原环境的新有效凭据，拒绝失效或跨账号凭据', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t), initial = options(f), h = (await f.bridge.open(initial)).session;
  await send(h, 'Private original');
  now += 3601000;
  for (const auth of [initial.identity, identity('bob'), { ...identity('alice'), hub: 'https://another.invalid' }]) {
    const result = await h.selectAgent('opencode', { identity: auth });
    assert.equal(result.ok, false);
    assert.equal(h.adapterId, 'pi');
    assert.equal(segments.read(f.app, h.sessionId), null);
    assert.equal(h.snapshot().runtimeSwitching, false);
  }
  assert.equal(f.requests.length, 0, '身份不匹配时不探测或启动目标 Agent');
  const result = await h.selectAgent('qwen', { identity: identity('alice') });
  assert.equal(result.ok, true, result.reason);
  const wrongAccount = await h.selectAgent('opencode', { identity: identity('bob') });
  assert.equal(wrongAccount.ok, false);
  assert.equal(h.adapterId, 'qwen');
  await send(h, 'Still available');
});

test('打开时凭据已过期仍可查看原会话，但不能以未经验证的归属切换', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t), initial = options(f);
  now += 3601000;
  const opened = await f.bridge.open(initial);
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.session.adapterId, 'pi');
  assert.ok(Array.isArray(opened.session.snapshot().messages));
  const result = await opened.session.selectAgent('qwen', { identity: identity('alice') });
  assert.equal(result.ok, false);
  assert.equal(opened.session.adapterId, 'pi');
  assert.equal(segments.read(f.app, opened.session.sessionId), null);
  assert.equal(f.requests.length, 0);
});

test('Runner 旧会话凭证失效时在首个恢复探针同步暴露可恢复错误', async () => {
  const calls = [];
  const adapter = createRunnerRuntimeAdapter({
    runtimeSpec: catalog.runtime('opencode'),
    runnerRuntime: { async rpc(op) {
      calls.push(op);
      if (op === 'job.session') return { ok: false, error: 'Internal error: Unauthorized' };
      return { ok: true, data: { installed: true, state: 'ready' } };
    } },
    modelConfig: { fetchModel: async (_identity, name) => ({ ok: true,
      model: { id: name || 'fixture-model', name: name || 'fixture-model', key: 'fixture-key', baseUrl: 'http://fixture.invalid' } }) },
  });
  await assert.rejects(() => adapter.resumeSession({ consumer: 'chat', identity: identity('alice'),
    native: { runner: { openOptions: { resumePath: 'runner-session-1', modelName: 'fixture-model' } } } }), /Unauthorized/);
  assert.deepEqual(calls, ['job.session']);
});

test('Runner preserves a retired historical model without retrying the current default', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-runner-model-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const names = [];
  const runtime = { async rpc(op) {
    if (op === 'runtime.detect') return { ok: true, data: {
      installed: true, state: 'ready', accessControl: { schema: 'soduwork.access-policy/v1', supported: true,
        modes: ['standard', 'readonly', 'full'], canChangeDuringSession: true },
    } };
    if (op === 'job.session') return { ok: true, data: { ref: 'runner-stale', status: 'done', items: [] } };
    return { ok: true, data: { ok: true } };
  } };
  const adapter = createRunnerRuntimeAdapter({
    app: { getPath: () => root }, runtimeSpec: catalog.runtime('opencode'), runnerRuntime: runtime,
    modelConfig: { fetchModel: async (_identity, name) => {
      names.push(name);
      if (name === 'retired-model') return { ok: false, reason: 'model retired' };
      return { ok: true, model: { id: 'current-default', name: 'current-default', key: 'fixture-key', baseUrl: 'http://fixture.invalid' } };
    } },
  });
  const preference = require('../main/conversation/model-selection').preference({ getPath: () => root }, 'runner-stale');
  preference.write('retired-model', 'high');
  await assert.rejects(adapter.createSession({ consumer: 'chat', identity: identity('alice'), native: {
    runner: { openOptions: { app: { getPath: () => root }, cwd: root, resumePath: 'runner-stale' } },
  } }), error => error.code === 'RUNNER_MODEL_UNAVAILABLE');
  assert.deepEqual(names, ['retired-model']);
  assert.deepEqual(preference.readSelection(), { name: 'retired-model', reasoningEffort: 'high' });
});

for (const [legacy, mode] of [['full', 'standard'], ['readonly', 'readonly']]) {
  for (const target of ['pi', 'qwen']) test('legacy ' + legacy + ' switches to ' + target + ' with ' + mode + ' and persists it', async t => {
    const adapterId = legacy === 'readonly' ? 'opencode' : 'codebuddy';
    const f = fixture(t), start = await f.bridge.open({ ...options(f), adapterId, mode: legacy, readOnly: legacy === 'readonly' });
    assert.equal(start.ok, true, start.reason);
    const h = start.session, id = h.sessionId;
    assert.equal(h.snapshot().accessPolicy, null);
    const switched = await h.selectAgent(target);
    assert.equal(switched.ok, true, switched.reason);
    const policy = require('../main/access-control/policy').create(mode, f.root);
    assert.deepEqual(h.snapshot().accessPolicy, policy);
    const row = segments.read(f.app, id);
    assert.deepEqual(row.accessPolicy, policy);
    assert.equal(row.readOnly, mode === 'readonly');
    await send(h, 'Continue after migration');
    if (target === 'qwen') {
      const dispatch = f.requests.find(row => row.op === 'job.dispatch').input;
      assert.deepEqual(dispatch.ctx.accessPolicy, policy);
      assert.equal(dispatch.ctx.mode, mode === 'readonly' ? 'plan' : 'work');
    }
    await f.restart();
    const reopened = await f.bridge.open({ ...options(f), runtimeConversationId: id });
    assert.equal(reopened.ok, true, reopened.reason);
    assert.deepEqual(reopened.session.snapshot().accessPolicy, policy);
  });
}

test('a switch cannot lose a policy to a request-only adapter, or silently drop legacy readonly', async t => {
  for (const mode of ['standard', 'readonly', 'full', 'legacy-readonly']) {
    const f = fixture(t, { probeAccess: () => ({ schema: 'soduwork.access-policy/v1', supported: false, approval: 'acp-request', modes: [] }) });
    const accessPolicy = mode === 'legacy-readonly' ? undefined : require('../main/access-control/policy').create(mode, f.root);
    const h = (await f.bridge.open({ ...options(f), accessPolicy, readOnly: mode === 'legacy-readonly' })).session;
    const result = await h.selectAgent('codebuddy');
    assert.equal(result.ok, false, mode);
    assert.equal(h.adapterId, 'pi');
    assert.deepEqual(h.snapshot().accessPolicy, accessPolicy);
    assert.equal(segments.read(f.app, h.sessionId), null);
  }
});

test('a switch from legacy access requires both Runner capability probes to confirm the selected policy', async t => {
  for (const receipt of ['absent', 'old', 'unsupported', 'missing-mode', 'changed']) {
    const f = fixture(t, { probeAccess: input => {
      const expected = catalog.runtime(input.key).accessControl;
      if (receipt === 'old') return { ...expected, schema: 'soduwork.access-policy/v0' };
      if (receipt === 'unsupported') return { ...expected, supported: false, modes: [] };
      if (receipt === 'missing-mode') return { ...expected, modes: ['full'] };
      if (receipt === 'changed' && !input.accessControlOnly) return expected;
      return undefined;
    } });
    const h = (await f.bridge.open(options(f))).session;
    const result = await h.selectAgent('qwen');
    assert.equal(result.ok, false, receipt);
    assert.equal(h.adapterId, 'pi');
    assert.equal(h.snapshot().accessPolicy, undefined);
    assert.equal(segments.read(f.app, h.sessionId), null);
    if (receipt !== 'changed') assert.ok(!f.requests.some(row => row.input.accessControlOnly));
  }
});

test('a Pi candidate must acknowledge the exact permission before the old segment can retire', async t => {
  for (const piAccess of [() => undefined, opts => ({ ...opts.accessPolicy, mode: 'full' })]) {
    const f = fixture(t, { piAccess });
    const h = (await f.bridge.open({ ...options(f), adapterId: 'qwen', readOnly: true })).session;
    assert.equal((await h.selectAgent('pi')).ok, false);
    assert.equal(h.adapterId, 'qwen');
    assert.equal(h.snapshot().accessPolicy, null);
    assert.equal(segments.read(f.app, h.sessionId), null);
  }
});

test('request-only selection requires an explicit approval capability from the installed Runner', async t => {
  const f = fixture(t, { probeAccess: input => ({ ...catalog.runtime(input.key).accessControl, approval: 'unsupported' }) });
  const h = (await f.bridge.open(options(f))).session;
  const result = await h.selectAgent('codebuddy');
  assert.equal(result.ok, false);
  assert.match(result.reason, /更新执行机/);
  assert.equal(h.adapterId, 'pi');
  assert.equal(segments.read(f.app, h.sessionId), null);
});

test('a copied catalog cannot stand in for native permission configuration on an older Runner', async t => {
  const f = fixture(t, { probeAccess: input => catalog.runtime(input.key).accessControl });
  const accessPolicy = require('../main/access-control/policy').create('readonly', f.root);
  const h = (await f.bridge.open({ ...options(f), accessPolicy })).session;
  for (const target of ['copilot', 'omp', 'zeroclaw']) {
    const result = await h.selectAgent(target);
    assert.equal(result.ok, false, target);
    assert.match(result.reason, /权限|执行机/);
    assert.equal(h.adapterId, 'pi');
    assert.deepEqual(h.snapshot().accessPolicy, accessPolicy);
    assert.equal(segments.read(f.app, h.sessionId), null);
  }
});

test('pending permission changes finish before switching and survive the new segment', async t => {
  const f = fixture(t), initial = require('../main/access-control/policy').create('standard', f.root);
  const h = (await f.bridge.open({ ...options(f), adapterId: 'qwen', accessPolicy: initial })).session;
  const pending = h.setAccessPolicy({ mode: 'readonly', revision: 2 }, 1);
  const blocked = await h.selectAgent('pi');
  assert.equal(blocked.ok, false);
  assert.equal(h.adapterId, 'qwen');
  assert.equal((await pending).ok, true);
  const switched = await h.selectAgent('pi');
  assert.equal(switched.ok, true, switched.reason);
  assert.deepEqual(h.snapshot().accessPolicy, { ...initial, mode: 'readonly', revision: 2 });
  assert.equal(segments.read(f.app, h.sessionId).readOnly, true);
});

test('a native policy revision observed during a switch invalidates the candidate', async t => {
  let policy;
  const f = fixture(t, { piAccess: () => policy });
  policy = require('../main/access-control/policy').create('standard', f.root);
  const h = (await f.bridge.open({ ...options(f), accessPolicy: policy })).session;
  const result = await h.selectAgent('qwen', { validate: () => { policy = { ...policy, revision: 2, mode: 'readonly' }; } });
  assert.equal(result.ok, false);
  assert.equal(h.adapterId, 'pi');
  assert.deepEqual(h.snapshot().accessPolicy, policy);
  assert.equal(segments.read(f.app, h.sessionId), null);
});

for (const mode of ['standard', 'readonly', 'full']) test('Pi -> Codex -> DSH -> Pi retains ' + mode + ' policy and one conversation', async t => {
  const f = fixture(t), accessPolicy = require('../main/access-control/policy').create(mode, f.root);
  const opened = await f.bridge.open({ ...options(f), accessPolicy });
  assert.equal(opened.ok, true, opened.reason);
  const h = opened.session, id = h.sessionId, originalPolicy = h.snapshot().accessPolicy;
  await send(h, 'Remember shared-switch-marker');
  for (const agent of ['codex', 'dsh', 'pi']) {
    const result = await h.selectAgent(agent);
    assert.equal(result.ok, true, result.reason);
    assert.equal(h.adapterId, agent);
    assert.equal(h.sessionId, id);
    assert.deepEqual(h.snapshot().accessPolicy, originalPolicy);
    await send(h, 'Continue with ' + agent);
  }
  assert.deepEqual(h.snapshot().messages.filter(m => m.role === 'assistant').map(m => m.sourceAgent.agentId), ['pi', 'codex', 'dsh', 'pi']);
  const dispatches = f.requests.filter(r => r.op === 'job.dispatch');
  assert.deepEqual(dispatches.map(r => r.input.cli), ['codex', 'dsh']);
  assert.ok(dispatches.every(r => r.input.task.note.includes('shared-switch-marker')));
  assert.deepEqual(h.snapshot().activePlugins, ['meeting']);
  await f.restart();
  const restored = await f.bridge.open({ ...options(f), ref: 'reopen-two-agents', runtimeConversationId: id });
  assert.equal(restored.ok, true, restored.reason);
  assert.deepEqual(restored.session.snapshot().messages.filter(m => m.role === 'assistant').map(m => m.sourceAgent.agentId), ['pi', 'codex', 'dsh', 'pi']);
});

async function settled(handle) {
  for (let attempt = 0; attempt < 200 && handle.snapshot().status !== 'idle'; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(handle.snapshot().status, 'idle');
}

test('OpenCode title survives cold resume, Pi switch, follow-up and another cold reopen', async t => {
  const f = fixture(t), original = '写一篇关于雨的短文';
  const first = (await f.bridge.open({ ...options(f), adapterId: 'opencode' })).session;
  assert.equal(first.historyRow().title, '', 'an empty runtime cannot rename the composer');
  await send(first, original);
  const id = first.sessionId;
  await f.restart();
  const resumed = await f.bridge.open({ ...options(f), adapterId: 'opencode', resumePath: id });
  assert.equal(resumed.ok, true, resumed.reason);
  const h = resumed.session;
  await settled(h);
  assert.equal(h.historyRow().title, original, 'the first archived user message restores the title');
  assert.equal((await h.selectAgent('pi')).ok, true);
  assert.equal(h.sessionId, id);
  assert.equal(h.historyRow().title, original);
  assert.equal(f.openings.at(-1).sessionTitle, original);
  await send(h, '继续完善排版');
  assert.equal(h.historyRow().title, original);
  await f.restart();
  const restored = (await f.bridge.open({ ...options(f), runtimeConversationId: id })).session;
  assert.equal(restored.historyRow().title, original);
  assert.equal(require('../main/pi-session/open-reply').openReply(f.app, restored).title, original);
  assert.equal((await f.bridge.history(f.app)).chats.find(row => row.id === id).title, original);
});

test('legacy default runtime titles recover from the original prefix without overriding manual names', async t => {
  const f = fixture(t), h = (await f.bridge.open({ ...options(f), adapterId: 'opencode' })).session;
  const original = '输出一篇短文';
  await send(h, original);
  assert.equal((await h.selectAgent('pi')).ok, true);
  const id = h.sessionId, saved = segments.read(f.app, id);
  await segments.save(f.app, { ...saved, title: 'OpenCode 工作会话' });
  const prefixBefore = JSON.stringify(saved.prefix);
  await f.restart();
  assert.equal((await f.bridge.history(f.app)).chats.find(row => row.id === id).title, original);
  const restored = (await f.bridge.open({ ...options(f), runtimeConversationId: id })).session;
  const openReply = require('../main/pi-session/open-reply').openReply;
  assert.equal(openReply(f.app, restored).title, original);
  const custom = 'OpenCode 工作会话';
  require('../main/conversation/titles').save(f.app, id, custom);
  assert.equal(openReply(f.app, restored).title, custom, 'even a manually chosen default-like name is authoritative');
  assert.equal((await restored.selectAgent('qwen')).ok, true);
  assert.equal(openReply(f.app, restored).title, custom);
  assert.deepEqual(segments.read(f.app, id).prefix.messages.slice(0, saved.prefix.messages.length), saved.prefix.messages);
  assert.equal(JSON.stringify(saved.prefix), prefixBefore, 'repair never edits the archived transcript');
});

test('switching an empty runtime takes its first real title after sending and persists it', async t => {
  const f = fixture(t), h = (await f.bridge.open({ ...options(f), adapterId: 'opencode' })).session;
  assert.equal((await h.selectAgent('qwen')).ok, true);
  const id = h.sessionId;
  await send(h, '第一条真实请求');
  await segments.flush(f.app, id);
  assert.equal(h.historyRow().title, '第一条真实请求');
  assert.equal(segments.read(f.app, id).title, '第一条真实请求');
  assert.equal((await h.selectAgent('pi')).ok, true);
  await send(h, '第二条请求');
  assert.equal(h.historyRow().title, '第一条真实请求');
});


test('cold Runner open carries the saved title before history polling finishes', async t => {
  const f = fixture(t), first = (await f.bridge.open({ ...options(f), adapterId:'opencode' })).session;
  await send(first, 'Original saved request');
  const id = first.sessionId;
  await f.restart();
  const resumed = await f.bridge.open({ ...options(f), adapterId:'opencode', resumePath:id,
    sessionTitle:'Original saved request' });
  assert.equal(resumed.ok, true, resumed.reason);
  const h = resumed.session;
  assert.equal(require('../main/pi-session/open-reply').openReply(f.app, h).title, 'Original saved request');
  await settled(h);
  await send(h, 'Follow-up cannot rename history');
  assert.equal(h.historyRow().title, 'Original saved request');
});

test('ordinary chat reopens from desktop history after two runtimes, a model switch and loss of native archives', async t => {
  const f = fixture(t), actor = identity('alice');
  const database = path.join(f.root, 'conversation-replicas', 'history.sqlite');
  const { createWorker } = require('../main/conversation/replica-store.cjs');
  const { create } = require('../main/conversation/shared-history.cjs');
  const openHistory = () => {
    const store = createWorker(database);
    return { store, history: create({ app: f.app, session: f.bridge, store, identityOf: () => actor }) };
  };
  let { history, store } = openHistory();
  try {
    const opened = await f.bridge.open({ ...options(f), identity: actor, activePluginIds: [] });
    assert.equal(opened.ok, true, opened.reason);
    const handle = opened.session, id = handle.sessionId;
    require('../main/conversation/session-memory').bind(f.app, id, actor, [], true);
    history.observe(handle, actor);
    await send(handle, 'First ordinary question');
    const switched = await handle.selectAgent('qwen', { modelName: 'model-b' });
    assert.equal(switched.ok, true, switched.reason);
    assert.equal(handle.sessionId, id);
    assert.equal(handle.snapshot().modelSelection.name, 'model-b');
    await send(handle, 'Second ordinary question');
    assert.deepEqual(handle.historyRow().usedHarnesses, ['pi', 'qwen']);
    await history.close();
    // Assembly and persistence must survive the loss of the native files,
    // runtime journal and all in-memory handles.
    await f.restart();
    for (const file of f.archives.keys()) fs.unlinkSync(file);
    f.archives.clear(); f.runs.clear();
    ({ history, store } = openHistory());
    const expected = ['First ordinary question', 'Pi reply', 'Second ordinary question', 'Reply qwen'];
    assert.deepEqual((await store.conversationTranscript(id)).map(item => item.text), expected);
    const view = await history.open(id, { historyPreview: true, allowContinuation: true });
    assert.deepEqual(view.snapshot().messages.map(item => item.text), expected);
    assert.equal(view.snapshot().historyRecovery.incomplete, true);
    assert.equal(view.snapshot().execution.canContinueOnDevice, false);
  } finally { await history.close(); }
});

test('recovered Pi waits for a durable first admission before any native dispatch', async t => {
  const { runtime, handle, calls } = await recoveredPiFixture(t);
  const save = runtime.save;
  let release, reject;
  const write = t.mock.method(runtime, 'save', (...args) => new Promise((resolve, fail) => {
    release = () => resolve(save(...args));
    reject = fail;
  }));
  const failed = handle.submit('retryable');
  assert.equal(handle.inFlight(), true);
  assert.equal(failed.queued, true);
  reject(Error('Simulated disk error'));
  assert.deepEqual(await failed.completion, { ok: false, reason: 'Simulated disk error' });
  assert.deepEqual(await failed, { accepted: false, result: { ok: false, reason: 'Simulated disk error' } });
  assert.deepEqual(calls, []);

  const first = handle.submit('first'), next = handle.send('next');
  assert.equal(write.mock.callCount(), 2);
  assert.equal(write.mock.calls[1].arguments[1].active.started, true);
  assert.deepEqual(calls, []);
  assert.equal((await handle.selectAgent('codex')).code, 'EXECUTION_SWITCH_BUSY');
  release();
  assert.deepEqual(await first, { accepted: true });
  assert.deepEqual(await first.completion, { accepted: true });
  assert.deepEqual(await next, { ok: true });
  assert.deepEqual(calls, ['first', 'next']);
  assert.equal(handle.inFlight(), false);
  assert.deepEqual(handle.submit('later'), { accepted: true });
  assert.equal(write.mock.callCount(), 2);
});

async function recoveredPiFixture(t) {
  const runtime = require('../main/conversation/runtime-segments'), calls = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovered-pi-gate-')), app = { getPath: () => root };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const native = { sessionId: 'private-pi', adapterId: 'pi', ref: 'native',
    snapshot: () => ({ messages: [], tools: [] }),
    submit(text) { calls.push(text); return { accepted: true }; },
    send(text) { calls.push(text); return { ok: true }; } };
  const record = { id: 'public-chat', version: 1, originAdapter: 'pi', owner: 'a'.repeat(32),
    segments: [], deviceHistoryComplete: true, prefix: { messages: [], tools: [] },
    active: { sessionId: native.sessionId, adapterId: 'pi', piAdmissionVersion: 1, started: false } };
  await runtime.save(app, record);
  const reopen = () => require('../main/agent-runtime/switchable-conversation').create({ raw: native, options: { app },
    restored: runtime.read(app, record.id) });
  return { app, record, runtime, calls, handle: reopen(), reopen };
}

test('closing a recovered Pi before native admission leaves its same logical chat retryable', async t => {
  const { app, record, runtime, calls, handle, reopen } = await recoveredPiFixture(t);
  const first = handle.submit('never dispatched'), closed = handle.close();
  assert.equal((await first).accepted, false);
  await closed;
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime.read(app, record.id).active, record.active);
  const next = reopen();
  assert.equal((await next.submit('one retry')).accepted, true);
  assert.equal(next.sessionId, record.id);
  assert.equal(runtime.read(app, record.id).active.started, true);
  assert.deepEqual(calls, ['one retry']); await next.close();
});

test('one refused Pi waiter cannot undo a concurrent native admission or overwrite a replaced manifest', async t => {
  const access = require('../main/conversation/history-access');
  for (const replaced of [false, true]) await t.test(replaced ? 'manifest changed' : 'one turn admitted', async t => {
    const { app, record, runtime, calls, handle } = await recoveredPiFixture(t);
    let checks = 0;
    t.mock.method(access, 'assertLocalCurrent', () => {
      if (++checks !== 1) return;
      if (replaced) {
        const folder = path.join(app.getPath('userData'), 'conversation-runtime-segments');
        const file = path.join(folder, fs.readdirSync(folder).find(item => item.endsWith('.json')));
        fs.writeFileSync(file, JSON.stringify({ ...record, active: { ...record.active, sessionId: 'other-native' } }));
      }
      throw Error('Account changed before native admission');
    });
    const first = handle.submit('refused'), other = !replaced && handle.submit('approved');
    assert.equal((await first).accepted, false);
    if (replaced) {
      assert.deepEqual(calls, []);
      assert.equal(runtime.read(app, record.id).active.sessionId, 'other-native');
      assert.equal((await handle.submit('stale retry')).accepted, false);
    } else {
      assert.equal((await other).accepted, true);
      assert.equal(runtime.read(app, record.id).active.started, true);
      assert.deepEqual(calls, ['approved']);
    }
    await handle.close();
  });
});
