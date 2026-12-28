'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { archivedPiChat } = require('./fixture/archived-pi-chat.cjs');

async function unstartedPiContinuation(t, legacy = true, options = {}) {
  const chat = await archivedPiChat(t, options);
  const { f, id, segments, continueChat, close } = chat;
  const allocation = await continueChat();
  assert.equal(allocation.ok, true, allocation.reason);
  assert.equal(allocation.sessionId, id);
  await close(allocation.ref);
  let record = segments.read(f.app, id);
  assert.equal(record.deviceHistoryComplete, true);
  assert.deepEqual(record.segments.map(part => part.sessionId), options.unknownPublication ? [id] : []);
  assert.equal(record.active.started, false);
  assert.notEqual(record.active.sessionId, id);
  assert.equal(fs.existsSync(record.active.path), false);
  if (legacy && Object.hasOwn(record.active, 'piAdmissionVersion')) {
    const { piAdmissionVersion, ...active } = record.active;
    await segments.save(f.app, { ...record, active });
    record = segments.read(f.app, id);
  }
  assert.deepEqual(f.turns, []);
  return { ...chat, record };
}

test('Pi prefix verification only accepts the exact snapshot or its persisted privacy projection', () => {
  const { matchesPrefix } = require('../main/conversation/unstarted-pi-recovery.cjs');
  const message = { role: 'assistant', text: 'Saved.', usageModel: 'local:model-' + 'b'.repeat(32),
    usageProvider: 'soduwork', usageLocalOnly: true };
  const snapshot = { messages: [message], tools: [{ id: 'write-once', state: 'done' }] };
  const stored = { ...snapshot, messages: [{ ...message, usageProvider: 'local' }] };
  assert.equal(matchesPrefix(snapshot, snapshot), true);
  assert.equal(matchesPrefix(stored, snapshot), true);
  assert.equal(message.usageProvider, 'soduwork');
  for (const change of [{ text: 'Changed.' }, { usageProvider: 'different' }, { usageModel: 'local:model-' + 'c'.repeat(32) }]) {
    assert.equal(matchesPrefix({ ...stored, messages: [{ ...stored.messages[0], ...change }] }, snapshot), false);
  }
  assert.equal(matchesPrefix({ ...stored, tools: [] }, snapshot), false);
  for (const fields of [{ usageLocalOnly: false }, { quotaUsageToken: 'managed-fixture' }]) {
    assert.equal(matchesPrefix({ ...stored, messages: [{ ...stored.messages[0], ...fields }] },
      { ...snapshot, messages: [{ ...message, ...fields }] }), false);
  }
});

test('checking a legacy Pi prefix does not create a missing model alias', t => {
  const { matchesPrefix } = require('../main/conversation/unstarted-pi-recovery.cjs');
  const store = require('../main/local-model-store.cjs');
  const resolve = t.mock.method(store, 'canonicalReference', () => '');
  const saved = { messages: [{ usageProvider: 'local', usageModel: 'local:model-' + 'a'.repeat(32) }], tools: [] };
  const previous = { messages: [{ usageProvider: 'soduwork', usageModel: 'local:fixture:missing' }], tools: [] };
  assert.equal(matchesPrefix(saved, previous), false);
  assert.equal(resolve.mock.calls[0].arguments[1].rememberMissing, false);
});

test('local model privacy redaction keeps the original Pi chat writable after an unused allocation', async t => {
  const replies = [{ role: 'assistant', stopReason: 'stop', model: 'local:model-' + 'a'.repeat(32),
    provider: 'soduwork', usageLocalOnly: true, content: [{ type: 'text', text: 'The delivery is ready.' }] }];
  const { f, id, segments, file, archiveBytes, openView, continueChat, close } =
    await unstartedPiContinuation(t, false, { replies });
  // Startup masks local providers in the manifest, not in the independent replica.
  require('../main/local-model-privacy.cjs').ensure(f.app);
  const record = segments.read(f.app, id);
  const store = f.installed.deviceHistory.store;
  const before = await store.deviceHistory(id);
  assert.equal(before.snapshot.messages.at(-1).usageProvider, 'soduwork');
  assert.equal(record.prefix.messages.at(-1).usageProvider, 'local');
  const preview = await openView();
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.snapshot.execution.canContinueOnDevice, true, preview.snapshot.historyRecovery?.reasonCode);
  const outputs = await f.handlers.get('pi-session-outputs')(f.event, preview.ref);
  assert.ok(outputs.artifacts.some(item => item.relative === 'delivery.txt'));
  await close(preview.ref);
  const active = await continueChat();
  assert.equal(active.ok, true, active.reason);
  assert.equal(active.sessionId, id);
  assert.deepEqual(f.turns, []);
  assert.equal((await f.send(f.bridge.get(active.ref), 'Check the delivery.', f.event)).ok, true);
  await close(active.ref);
  assert.deepEqual(f.turns, [{ adapter: 'pi', text: 'Check the delivery.' }]);
  assert.deepEqual(fs.readFileSync(file), archiveBytes);
});

test('an unopened Pi recovery segment allows a new turn in the same chat without replaying its finished work', async t => {
  const { f, id, file, archiveBytes, artifact, openView, continueChat, close } = await unstartedPiContinuation(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    const preview = await openView();
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(preview.sessionId, id);
    const outputs = await f.handlers.get('pi-session-outputs')(f.event, preview.ref);
    assert.equal(outputs.ok, true, outputs.reason);
    assert.ok(outputs.artifacts.some(item => item.relative === 'delivery.txt'), 'The original verified output remains available.');
    assert.equal(preview.snapshot.execution.canContinueOnDevice, true, JSON.stringify(preview.snapshot.historyRecovery));
    assert.ok(preview.snapshot.messages.some(row => row.text === 'The delivery is ready.'));
    assert.equal(preview.snapshot.tools.filter(tool => tool.name === 'write' && tool.state === 'done').length, 1);
    await close(preview.ref);
  }
  assert.deepEqual(f.turns, []);
  const active = await continueChat();
  assert.equal(active.ok, true, active.reason);
  assert.equal(active.sessionId, id);
  const handle = f.bridge.get(active.ref), next = 'Continue with the next step.';
  const sent = await f.send(handle, next, f.event);
  assert.equal(sent.ok, true, sent.reason);
  await close(active.ref);
  const after = await openView();
  assert.equal(after.ok, true, after.reason);
  assert.equal(after.sessionId, id);
  assert.equal(after.snapshot.messages.filter(row => row.text === next).length, 1);
  assert.equal(after.snapshot.messages.filter(row => row.text === 'The delivery is ready.').length, 1);
  assert.deepEqual(f.turns, [{ adapter: 'pi', text: next }]);
  assert.deepEqual(fs.readFileSync(file), archiveBytes);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'Delivered exactly once.\n');
  await close(after.ref);
});

test('closing an unsent Pi allocation after an unknown result preserves only verified new turns', async t => {
  for (const changed of [false, true]) await t.test(changed ? 'changed original blocks first send' : 'only the new turn is sent', async t => {
    const { f, id, file, record, admissions, archiveBytes, artifact, openView, continueChat, close } =
      await unstartedPiContinuation(t, false, { unknownPublication: true });
    assert.equal(record.active.piAdmissionVersion, 1);
    const preview = await openView();
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(preview.snapshot.execution.canContinueOnDevice, true, JSON.stringify(preview.snapshot.historyRecovery));
    assert.equal(preview.snapshot.tools.find(tool => tool.callId === 'publish-once').state, 'unknown');
    assert.ok((await f.handlers.get('pi-session-outputs')(f.event, preview.ref)).artifacts.some(item => item.relative === 'delivery.txt'));
    await close(preview.ref);
    const resumed = await continueChat();
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.sessionId, id);
    const handle = f.bridge.get(resumed.ref), nativeId = handle.nativeSessionId;
    assert.notEqual(nativeId, id);
    assert.deepEqual(f.turns, []);
    if (changed) {
      const { SessionManager } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
      SessionManager.open(file).appendMessage({ role: 'user', content: 'Another pending turn.', timestamp: Date.now() });
    }
    const next = 'Check whether the agent is listed.';
    const sent = await f.send(handle, next, f.event);
    assert.equal(sent.ok, !changed, sent.reason);
    assert.deepEqual(admissions, changed ? [] : [{ sessionId: nativeId, started: true }]);
    assert.deepEqual(f.turns, changed ? [] : [{ adapter: 'pi', text: next }]);
    assert.equal(fs.readFileSync(artifact, 'utf8'), 'Delivered exactly once.\n');
    if (!changed) assert.deepEqual(fs.readFileSync(file), archiveBytes);
    await close(resumed.ref);
    const after = await openView();
    assert.equal(after.ok, true, after.reason);
    assert.equal(after.snapshot.execution.canContinueOnDevice, !changed);
    await close(after.ref);
  });
});

test('a fenced Pi allocation remains usable after unrelated workspace chat activity and commits admission before dispatch', async t => {
  const { f, id, record, admissions, openView, continueChat, close } = await unstartedPiContinuation(t, false);
  assert.equal(record.active.piAdmissionVersion, 1);
  const { SessionManager } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
  const unrelated = SessionManager.create(record.cwd, path.dirname(record.active.path));
  unrelated.appendMessage({ role: 'user', content: 'A different chat.', timestamp: Date.now() });
  assert.equal(fs.existsSync(unrelated.getSessionFile()), true);
  const preview = await openView();
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.snapshot.execution.canContinueOnDevice, true, JSON.stringify(preview.snapshot.historyRecovery));
  await close(preview.ref);
  const resumed = await continueChat();
  assert.equal(resumed.ok, true, resumed.reason);
  assert.equal(resumed.sessionId, id);
  const handle = f.bridge.get(resumed.ref), nativeId = handle.nativeSessionId;
  const sent = await f.send(handle, 'Perform this turn once.', f.event);
  assert.equal(sent.ok, true, sent.reason);
  assert.deepEqual(admissions, [{ sessionId: nativeId, started: true }]);
  assert.deepEqual(f.turns, [{ adapter: 'pi', text: 'Perform this turn once.' }]);
  await close(resumed.ref);
});

test('an idle Pi continuation can reattach after a tool-result tail, without retiring the live allocation or replaying tools', async t => {
  const replies = [
    { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'Checking the delivery.' },
      ...['first', 'second'].map(id => ({ type: 'toolCall', id, name: 'bash', arguments: { command: id } }))] },
    ...['first', 'second'].map(toolCallId => ({ role: 'toolResult', toolCallId, toolName: 'bash',
      content: [{ type: 'text', text: 'ok' }], isError: false })),
  ];
  const { f, id, file, archiveBytes, segments, admissions, continueChat, openView, close } = await archivedPiChat(t, { replies });
  const allocation = await continueChat();
  assert.equal(allocation.ok, true, allocation.reason);
  const live = f.bridge.get(allocation.ref), original = live.snapshot();
  // The fixture models only inference. A real Pi handle also reports its selection.
  live.snapshot = () => ({ ...original, modelSelection: { name: 'fixture-model', activeName: 'fixture-model' } });
  const record = segments.read(f.app, id);
  assert.equal(record.active.started, false);
  const release = await f.handlers.get('pi-session-release')(f.event, live.ref);
  assert.equal(release.kept, true);
  const resumed = await continueChat();
  assert.equal(resumed.ok, true, resumed.reason);
  assert.equal(resumed.ref, live.ref);
  const preview = await openView();
  assert.equal(preview.snapshot.execution.canContinueOnDevice, true, preview.snapshot.historyRecovery?.reason);
  await close(preview.ref);
  const history = f.installed.deviceHistory;
  const recover = idlePi => history.prepareContinuation(id, { refresh: true, idlePi });
  await assert.rejects(recover(), { code: 'HISTORY_INCOMPLETE' });
  await assert.rejects(recover({ ...live }), { code: 'HISTORY_INCOMPLETE' });
  const verified = await recover(live);
  const recovery = require('../main/conversation/unstarted-pi-recovery.cjs');
  assert.equal(recovery.covers(verified, record), true);
  await assert.rejects(recovery.retire(record, verified), { code: 'NATIVE_HISTORY_CHANGED' });
  assert.equal(segments.read(f.app, id).active.sessionId, record.active.sessionId);
  assert.deepEqual(admissions, []);
  assert.deepEqual(f.turns, []);
  const text = 'Start only this new turn.';
  const sent = await f.send(live, text, f.event);
  assert.equal(sent.ok, true, sent.reason);
  await close(resumed.ref);
  assert.deepEqual(admissions, [{ sessionId: record.active.sessionId, started: true }]);
  assert.deepEqual(f.turns, [{ adapter: 'pi', text }]);
  assert.deepEqual(fs.readFileSync(file), archiveBytes);
});

test('a reused idle Pi allocation still blocks changed journals and admitted work', async t => {
  const { f, file, archiveBytes, admissions, continueChat, close } = await archivedPiChat(t);
  const allocation = await continueChat();
  const live = f.bridge.get(allocation.ref), original = live.snapshot();
  let queued = true;
  live.snapshot = () => ({ ...original, queue: queued ? ['pending'] : [],
    modelSelection: { name: 'fixture-model', activeName: 'fixture-model' } });
  assert.equal((await continueChat()).ok, false);
  queued = false;
  fs.appendFileSync(file, JSON.stringify({ type: 'custom', customType: 'soduwork.task.binding',
    data: { taskId: 'new-private-task' } }) + '\n');
  const changed = fs.readFileSync(file);
  assert.notDeepEqual(changed, archiveBytes);
  assert.equal((await continueChat()).ok, false);
  assert.deepEqual(fs.readFileSync(file), changed);
  assert.deepEqual(admissions, []);
  assert.deepEqual(f.turns, []);
  await close(allocation.ref);
});

test('a later Pi recovery rechecks a new private binding on the original logical chat after another segment has run', async t => {
  const { f, id, file, continueChat, openView, close } = await unstartedPiContinuation(t, false);
  const writing = await continueChat();
  assert.equal(writing.ok, true, writing.reason);
  const sent = await f.send(f.bridge.get(writing.ref), 'One follow-up.', f.event);
  assert.equal(sent.ok, true, sent.reason);
  await close(writing.ref);
  const unused = await continueChat();
  assert.equal(unused.ok, true, unused.reason);
  await close(unused.ref);
  const preview = await openView();
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.snapshot.execution.canContinueOnDevice, true);
  await close(preview.ref);
  const history = f.installed.deviceHistory, row = await history.store.get(id);
  const openNative = () => require('../main/conversation/native-history-opening.cjs').resolve({ app: f.app, session: f.engine, history, row });
  // The original native-open entry also handles an allocated, unwritten Pi
  // file. It requests recovery using the default refresh option.
  assert.equal((await openNative()).recovery?.row.id, id);

  // The newest checkpoint covers the follow-up. Ordinary-chat authorization
  // still depends on the original logical Pi archive at its own path.
  fs.appendFileSync(file, JSON.stringify({ type: 'custom', customType: 'soduwork.task.binding',
    data: { taskId: 'private-original-task' } }) + '\n');
  const bound = fs.readFileSync(file);
  const native = await openNative();
  assert.equal(native.readOnly, true);
  assert.equal(native.recovery, undefined);
  const next = await continueChat();
  assert.equal(next.ok, false, 'A new private binding on the original must prevent ordinary continuation.');
  assert.deepEqual(f.turns, [{ adapter: 'pi', text: 'One follow-up.' }]);
  assert.deepEqual(fs.readFileSync(file), bound);
});

test('upgraded checkpoints with a healthy started Pi journal retain ordinary continuation and current ownership checks', async t => {
  for (const protectedOriginal of [false, true]) await t.test(protectedOriginal ? 'new private binding' : 'ordinary original', async t => {
    const { f, id, file, segments, continueChat, close } = await unstartedPiContinuation(t);
    const running = await continueChat();
    assert.equal(running.ok, true, running.reason);
    const sent = await f.send(f.bridge.get(running.ref), 'A completed follow-up.', f.event);
    assert.equal(sent.ok, true, sent.reason);
    await close(running.ref);
    const manifest = segments.read(f.app, id);
    assert.equal(manifest.active.started, true);
    assert.equal(fs.existsSync(manifest.active.path), true);
    const oldPart = ({ piAdmissionVersion, piRetiredUnwritten, ...part }) => part;
    await segments.save(f.app, { ...manifest, active: oldPart(manifest.active), segments: manifest.segments.map(oldPart) });
    // The previous release persisted the current native digest and complete
    // snapshot, but no per-source commitments for a frozen logical prefix.
    const store = f.installed.deviceHistory.store, row = await store.get(id);
    const { localFrozenPiSources, digest, savedAt, ...legacyBody } = await store.deviceHistory(id);
    assert.equal((await store.saveDeviceHistory(id, legacyBody, {
      expectedRevision: row.replicaRevision, expectedHistoryDigest: digest, expectedTransferId: '',
    })).ok, true);
    if (protectedOriginal) fs.appendFileSync(file, JSON.stringify({ type: 'custom',
      customType: 'soduwork.task.binding', data: { taskId: 'private-upgrade' } }) + '\n');
    const next = await continueChat();
    assert.equal(next.ok, !protectedOriginal, next.reason);
    if (next.ok) {
      assert.equal(next.sessionId, id);
      await close(next.ref);
    }
    assert.deepEqual(f.turns, [{ adapter: 'pi', text: 'A completed follow-up.' }]);
  });
});

test('later recovery refuses a restored Pi journal from an earlier unsent allocation', async t => {
  const { f, id, record, segments, continueChat, close } = await unstartedPiContinuation(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    const unused = await continueChat();
    assert.equal(unused.ok, true, unused.reason);
    await close(unused.ref);
  }
  const latest = segments.read(f.app, id);
  assert.deepEqual(latest.segments.map(segment => segment.started), [false, false]);
  assert.equal(latest.segments[0].sessionId, record.active.sessionId);
  const { SessionManager } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
  const restored = SessionManager.create(record.cwd, path.dirname(record.active.path), { id: record.active.sessionId });
  restored.appendMessage({ role: 'user', content: 'Previously unaccounted work.', timestamp: Date.now() });
  fs.renameSync(restored.getSessionFile(), record.active.path);
  const bytes = fs.readFileSync(record.active.path);
  const opened = await continueChat();
  assert.equal(opened.ok, false, 'The earlier recovered work must be verified before issuing another native segment.');
  assert.deepEqual(fs.readFileSync(record.active.path), bytes);
  assert.deepEqual(f.turns, []);
});

test('the first recovered Pi send rechecks the desktop account and workspace after the admission write', async t => {
  for (const change of ['account', 'workspace']) await t.test(change, async t => {
    const { f, record, admissions, segments, continueChat, close } = await unstartedPiContinuation(t, false);
    const resumed = await continueChat();
    assert.equal(resumed.ok, true, resumed.reason);
    const handle = f.bridge.get(resumed.ref), save = segments.save;
    let pause, release;
    const started = new Promise(resolve => { pause = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    t.mock.method(segments, 'save', async function (...args) {
      if (args[1]?.active?.sessionId === handle.nativeSessionId && args[1].active.started === true) {
        pause();
        await wait;
      }
      return save(...args);
    });
    const pending = f.send(handle, 'Do not dispatch to a changed account or workspace.', f.event);
    try {
      await Promise.race([started, pending.then(() => { throw Error('Expected a pending admission write'); })]);
      if (change === 'account') assert.equal((await f.login()).ok, true);
      else { fs.renameSync(record.cwd, record.cwd + '-original'); fs.mkdirSync(record.cwd); }
    } finally { release(); }
    const result = await pending;
    assert.equal(result.ok, false);
    assert.deepEqual(admissions, []);
    assert.deepEqual(f.turns, []);
    await close(resumed.ref);
  });
});

test('a started or damaged Pi recovery segment never grants another send based on its frozen prefix', async t => {
  for (const failure of ['started', 'damaged', 'removed-after-allocation', 'unfinished-tool', 'unconfirmed-user',
    'replaced-old-tool', 'late-private-binding']) await t.test(failure, async t => {
    const { f, id, file, archiveBytes, record, segments, openView, continueChat, close } = await unstartedPiContinuation(t);
    if (failure === 'started') await segments.save(f.app, { ...record, active: { ...record.active, started: true } });
    if (failure === 'damaged') fs.writeFileSync(record.active.path, '{"type":"session","id":' + JSON.stringify(record.active.sessionId) + '}\n{"type":');
    if (failure === 'removed-after-allocation' || failure === 'unfinished-tool') {
      const header = { type: 'session', id: record.active.sessionId, cwd: record.cwd, timestamp: new Date().toISOString() };
      const call = { type: 'message', id: 'pending', message: { role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'toolCall', name: 'write', id: 'not-settled', arguments: { path: 'untouched.txt' } }] } };
      fs.writeFileSync(record.active.path, [header, call].map(value => JSON.stringify(value)).join('\n') + '\n');
      if (failure === 'removed-after-allocation') fs.unlinkSync(record.active.path);
    }
    if (failure === 'unconfirmed-user') {
      const row = await f.installed.deviceHistory.store.get(id);
      const written = await f.installed.deviceHistory.store.saveConversationTranscript(id, [
        ...record.prefix.messages, { role: 'user', text: 'This queued turn might already be running.' },
      ], { expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '' });
      assert.equal(written.ok, true, JSON.stringify(written));
    }
    if (failure === 'replaced-old-tool') {
      const changed = archiveBytes.toString('utf8').replace('"id":"write-delivery"', '"id":"wrong-delivery"');
      assert.equal(Buffer.byteLength(changed), archiveBytes.length);
      assert.notEqual(changed, archiveBytes.toString('utf8'));
      fs.writeFileSync(file, changed);
    }
    if (failure === 'late-private-binding') fs.appendFileSync(file, JSON.stringify({
      type: 'custom', customType: 'soduwork.task.binding', data: { taskId: 'new-private-task' },
    }) + '\n');
    const beforeOpen = fs.readFileSync(file);
    const view = await openView();
    if (view.ok) {
      assert.equal(view.snapshot.execution.canContinueOnDevice, false);
      await close(view.ref);
    }
    const resumed = await continueChat();
    assert.equal(resumed.ok, false, 'Uncertain work cannot be silently skipped.');
    assert.deepEqual(f.turns, []);
    assert.deepEqual(fs.readFileSync(file), beforeOpen);
  });
});
