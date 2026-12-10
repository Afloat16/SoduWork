'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { archivedPiChat } = require('./fixture/archived-pi-chat.cjs');

async function unstartedPiContinuation(t, legacy = true, { unknownPublication = false } = {}) {
  const chat = await archivedPiChat(t, { unknownPublication });
  const { f, id, segments, continueChat, close } = chat;
  const allocation = await continueChat();
  assert.equal(allocation.ok, true, allocation.reason);
  assert.equal(allocation.sessionId, id);
  await close(allocation.ref);
  let record = segments.read(f.app, id);
  assert.equal(record.deviceHistoryComplete, true);
  assert.deepEqual(record.segments.map(part => part.sessionId), unknownPublication ? [id] : []);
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
