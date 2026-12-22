'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const native = require('../main/conversation/device-history-native.cjs');
const runtime = require('../main/conversation/artifact-runtime');
const { create: createStore } = require('../main/conversation/replica-store.cjs');
const { create } = require('../main/conversation/shared-history.cjs');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check, description) {
  const deadline = Date.now() + 2000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, 'Timed out: ' + description);
    await delay(10);
  }
}

function beforeInitialWindow(t, beforeCreate) {
  const localView = require('../main/conversation/local-history-view.cjs');
  const createView = localView.create, preparations = [];
  t.mock.method(localView, 'create', async options => {
    preparations.push(options);
    // Content, continuation state and artifact metadata have already been
    // prepared. The first window has not sampled its final generation yet.
    await beforeCreate(options, preparations.length);
    return createView(options);
  });
  return preparations;
}

async function publishScheduledArtifacts(f) {
  f.release.resolve();
  await f.replayStarted();
  // Join the actual scheduled native replay, including its final commit.
  await f.history.backfill(f.id);
  await f.indexed();
}

async function fixture(t, { pendingArchive = false, incompleteBackup = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-artifact-refresh-')));
  const cwd = path.join(root, 'temp', 'chat-abcdef-1234');
  const id = 'first-open-pi', file = path.join(root, 'pi-agent', 'sessions', id + '.jsonl');
  const app = { getPath: () => root }, views = [], release = deferred();
  let currentIdentity = identity(), sampledRead = false;
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const html = '<!doctype html><title>Fixture</title><h1>Synthetic website</h1>';
  fs.writeFileSync(path.join(cwd, 'index.html'), html);
  const entries = [
    { type: 'session', id, cwd },
    { type: 'message', message: { role: 'user', content: 'make a website' } },
    { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'index.html', content: html } },
    ] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'write', toolName: 'write', isError: false, content: [] } },
    { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: 'Completed `index.html`.' } },
  ];
  fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n'));
  const row = { id, cwd, adapterId: 'pi', path: file, count: entries.length - 1,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(currentIdentity),
    creator: { account: 'one', hub: currentIdentity.hub } };
  const session = { historyEntry: async () => ({ ok: true, entry: row }),
    archivedConversation: async () => null, findBySessionId: () => null };
  const store = createStore(path.join(root, 'history.sqlite'));
  const readBody = store.deviceHistory.bind(store);
  const history = create({ app, session, store, identityOf: () => currentIdentity, workRoot: () => root });
  t.after(async () => {
    release.resolve();
    for (const view of views) {
      runtime.closeRef(view.ref);
      await view.close();
    }
    await history.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const [registered] = await history.register([row]);
  const { snapshot, coverage } = await native.read({ app, session, row, guard() {} });
  // Text is complete and current; only its independently committed artifact index lags.
  coverage.sources[0].artifactEvidenceVersion = 3;
  let localArtifactHistory;
  const offlineFiles = [];
  if (pendingArchive || incompleteBackup) {
    const evidence = require('../main/conversation/pi-history-artifacts.cjs').evidence(
      entries.slice(0, -1), row, 'pending-write',
      new Map([[entries[1], { turnId: 'pi-history:' + id + ':1', userMessageIndex: 0 }]]));
    const pending = await require('../main/conversation/device-history-artifacts.cjs').capture({
      row, journal: evidence.localJournal, nativePiEvidence: true,
    });
    assert.equal(pending.items[0].source.pendingTurn, true);
    localArtifactHistory = await require('../main/conversation/device-artifact-archive.cjs').preserve(
      root, id, pending, undefined, () => {}, { pinLegacyDeliveries: true });
    assert.equal(localArtifactHistory.archive.versions?.length || 0, 0);
    if (incompleteBackup) {
      const archiveRoot = require('../main/conversation/device-artifact-archive.cjs').location(root, id, localArtifactHistory.archive);
      for (const [index, original] of [path.join(cwd, 'index.html'), path.join(archiveRoot, 'index.html')].entries()) {
        const held = path.join(root, 'offline-' + index + '.html');
        fs.renameSync(original, held);
        offlineFiles.push({ original, held });
      }
    }
  }
  assert.equal((await store.saveDeviceHistory(id, { snapshot, coverage,
    ...(localArtifactHistory ? { localArtifactHistory } : {}) }, {
    expectedRevision: registered.replicaRevision, expectedCatalogRevision: registered.revision,
  })).ok, true);
  const current = store.get(id);
  assert.equal((await store.saveConversationTranscript(id, snapshot.messages, {
    expectedRevision: current.replicaRevision, expectedCatalogRevision: current.revision, expectedTransferId: '',
  })).ok, true);
  const read = native.read;
  t.mock.method(native, 'read', async options => {
    sampledRead = true;
    await release.promise;
    return read(options);
  });
  return { id, root, cwd, store, history, html, release, readBody,
    setIdentity: value => { currentIdentity = value; },
    restoreBackup() { for (const { original, held } of offlineFiles) fs.renameSync(held, original); },
    appendTurn(relative) {
      const content = '<!doctype html><title>Later turn</title><h1>Independent delivery</h1>';
      fs.writeFileSync(path.join(cwd, relative), content);
      const more = [
        { type: 'message', message: { role: 'user', content: 'make another website' } },
        { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'later-write', name: 'write', arguments: { path: relative, content } },
        ] } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'later-write', toolName: 'write', isError: false, content: [] } },
        { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: 'Completed `' + relative + '`.' } },
      ];
      fs.appendFileSync(file, '\n' + more.map(entry => JSON.stringify(entry)).join('\n'));
    },
    appendUnresolvedTurn() {
      const more = [
        { type: 'message', message: { role: 'user', content: 'inspect the next result' } },
        { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'unconfirmed-read', name: 'read', arguments: { path: 'index.html' } },
        ] } },
      ];
      fs.appendFileSync(file, '\n' + more.map(entry => JSON.stringify(entry)).join('\n'));
    },
    async open() {
      const view = await history.open(id, { historyPreview: true, allowContinuation: true });
      views.push(view);
      assert.equal(view.snapshot().execution.canContinueOnDevice, true);
      return view;
    },
    async replayStarted() { await waitFor(() => sampledRead, 'scheduled native replay to start'); },
    async indexed(relative = 'index.html') {
      await waitFor(() => readBody(id)?.localArtifactHistory?.items?.some(item =>
        item.metadata.relative === relative && !item.source?.pendingTurn), 'artifact index publication');
    },
  };
}

test('a settled Pi gallery reopens without decoding the transcript again and still checks each picture', async t => {
  const f = await fixture(t);
  f.release.resolve();
  await f.history.backfill(f.id);
  const storage = require('../main/conversation/device-artifact-archive.cjs');
  const { digest, savedAt, ...body } = f.readBody(f.id);
  const files = ['day.png', 'night.png'].map(name => {
    const bytes = Buffer.from('picture-' + name);
    fs.writeFileSync(path.join(f.cwd, name), bytes);
    return { action: 'created', path: name, after: { exists: true, path: name, size: bytes.length,
      hash: require('node:crypto').createHash('sha256').update(bytes).digest('hex') } };
  });
  const captured = await require('../main/conversation/device-history-artifacts.cjs').capture({
    row: f.store.get(f.id), journal: { cwd: f.cwd, turnId: 'gallery', userMessageIndex: 0, files },
    snapshot: body.snapshot,
  });
  const prior = body.localArtifactHistory;
  body.localArtifactHistory = await storage.preserve(f.root, f.id, storage.retain(prior, captured), prior, () => {});
  assert.equal(f.store.saveDeviceHistory(f.id, body, { expectedHistoryDigest: digest,
    expectedRevision: f.store.get(f.id).replicaRevision }).ok, true);
  await f.history.backfill(f.id);
  await (await f.open()).close();
  await f.history.backfill(f.id);
  const read = t.mock.method(f.store, 'deviceHistory', f.readBody);
  const view = await f.open();
  const { items } = await runtime.viewSnapshotAsync(view);
  const pictures = files.map(file => items.find(item => item.relative === file.path && !item.versionId));
  assert.ok(pictures.every(Boolean));
  assert.equal(read.mock.callCount(), 0, 'reopening and listing a stable archive should use its verified preview');
  const probe = t.mock.method(native, 'probe');
  const load = picture => runtime.action(view, view.ref, picture.artifactId, 'image-full', {});
  const replies = await Promise.all(pictures.map(load));
  assert.deepEqual(replies.map(r => Buffer.from(r.data, 'base64').toString()), ['picture-day.png', 'picture-night.png']);
  assert.equal(probe.mock.callCount(), 1, 'simultaneous reads share the next authorization, never a previous grant');
  fs.writeFileSync(pictures[0].path, 'changed archive bytes');
  fs.writeFileSync(path.join(f.cwd, 'day.png'), 'changed original bytes');
  assert.equal((await load(pictures[0])).ok, false);
  assert.equal(probe.mock.callCount(), 2);
  await view.close();
  const fresh = await f.open();
  assert.ok(read.mock.callCount() > 0, 'an edited archive must fall back to normal recovery');
  const pending = runtime.action(fresh, fresh.ref, pictures[1].artifactId, 'image-full', {});
  f.setIdentity(identity('two'));
  await assert.rejects(pending);
});

test('an artifact commit during the first window retries the complete preview and authorizes its results', async t => {
  const f = await fixture(t), before = f.readBody(f.id);
  const preparations = beforeInitialWindow(t, async (_options, attempt) => {
    if (attempt === 1) await publishScheduledArtifacts(f);
  });
  const view = await f.open();
  assert.equal(preparations.length, 2, 'The full preview is prepared again, not only its message page');
  assert.equal(view.sessionId, f.id);
  const after = f.readBody(f.id);
  assert.notEqual(after.digest, before.digest);
  assert.deepEqual(after.snapshot.messages, before.snapshot.messages);
  assert.deepEqual(after.snapshot.tools, before.snapshot.tools);
  assert.equal(view.snapshot().hasArchivedOutputs, true);
  assert.ok(view.historyArtifacts);
  await view.historyArtifacts.authorize();
  const index = await runtime.viewSnapshotAsync(view);
  assert.ok(index.items.some(item => item.relative === 'index.html' && item.versionId));
});

test('two committed generations during first-window preparation stop after one preview retry', async t => {
  const f = await fixture(t), versions = [f.readBody(f.id).digest];
  const preparations = beforeInitialWindow(t, async (_options, attempt) => {
    assert.ok(attempt <= 2, 'Opening must not spin while history keeps changing');
    if (attempt === 1) await publishScheduledArtifacts(f);
    else {
      // A replay scheduled by the new preparation may already have sampled
      // the previous native bytes. Finish it before publishing another turn.
      await f.history.backfill(f.id);
      f.appendTurn('later.html');
      await f.history.backfill(f.id);
      await f.indexed('later.html');
    }
    versions.push(f.readBody(f.id).digest);
  });
  await assert.rejects(f.open(), error => {
    assert.equal(error.code, 'HISTORY_PREVIEW_VERSION_CHANGED');
    assert.match(error.message, /会话正文已变化，请重新打开历史/);
    return true;
  });
  assert.equal(preparations.length, 2);
  assert.equal(new Set(versions).size, 3, 'Both conflicts come from distinct committed history generations');
});

for (const switched of ['account', 'Hub']) {
  test(`${switched === 'account' ? 'an' : 'a'} ${switched} switch at the first-window conflict cannot retry under the new identity`, async t => {
    const f = await fixture(t);
    const version = f.store.deviceHistoryVersion.bind(f.store);
    let changed = false;
    const preparations = beforeInitialWindow(t, async (_options, attempt) => {
      assert.equal(attempt, 1, 'The captured owner must be checked before preparing another view');
      await publishScheduledArtifacts(f);
      t.mock.method(f.store, 'deviceHistoryVersion', id => {
        const committed = version(id);
        if (!changed) {
          changed = true;
          f.setIdentity(switched === 'account' ? identity('two') : { ...identity(), hub: 'https://other-fixture.invalid' });
        }
        return committed;
      });
    });
    await assert.rejects(f.open(), /账号|服务|连接/);
    assert.equal(changed, true);
    assert.equal(preparations.length, 1);
  });
}

test('a first-window generation conflict outside history preview is not retried', async t => {
  const f = await fixture(t);
  const preparations = beforeInitialWindow(t, async () => publishScheduledArtifacts(f));
  await assert.rejects(f.history.open(f.id, { historyPreview: false }), error => {
    assert.match(error.message, /会话正文已变化，请重新打开历史/);
    assert.equal(error.code, undefined);
    return true;
  });
  assert.equal(preparations.length, 1);
});

test('a later history page does not silently replace the already-open generation', async t => {
  const f = await fixture(t);
  const preparations = beforeInitialWindow(t, async () => {});
  const view = await f.open(), initial = view.snapshot();
  await f.replayStarted();
  // Let the initial artifact reconciliation settle before arming a page read.
  await new Promise(resolve => setImmediate(resolve));
  const version = f.store.deviceHistoryVersion.bind(f.store);
  let checks = 0, committed = false;
  t.mock.method(f.store, 'deviceHistoryVersion', async id => {
    if (!committed && ++checks === 2) {
      // The first check admitted the old borrowed page. Commit before its
      // final generation check, as an asynchronous worker response can do.
      committed = true;
      await publishScheduledArtifacts(f);
    }
    return version(id);
  });
  await assert.rejects(view.loadHistory({ messageLimit: 200, messageEnd: initial.history.messageEnd }), error => {
    assert.match(error.message, /会话正文已变化，请重新打开历史/);
    assert.equal(error.code, undefined);
    return true;
  });
  assert.equal(committed, true);
  assert.equal(preparations.length, 1);
  assert.deepEqual(view.snapshot().messages, initial.messages);
  assert.deepEqual(view.snapshot().history, initial.history);
});

test('a retried preview recalculates continuation when the new generation has unresolved tools', async t => {
  const f = await fixture(t);
  const preparations = beforeInitialWindow(t, async (_options, attempt) => {
    if (attempt !== 1) return;
    f.appendUnresolvedTurn();
    await publishScheduledArtifacts(f);
  });
  // Unlike fixture.open(), this deliberately expects a readable view that
  // cannot advertise continuation from its previously settled generation.
  const view = await f.history.open(f.id, { historyPreview: true, allowContinuation: true });
  try {
    assert.equal(preparations.length, 2);
    assert.equal(preparations[0].allowContinuation, true);
    assert.equal(preparations[1].allowContinuation, false);
    assert.equal(view.sessionId, f.id);
    assert.equal(view.snapshot().execution.canContinueOnDevice, false);
    assert.equal(view.snapshot().historyRecovery.reasonCode, 'HISTORY_UNRESOLVED_TOOLS');
    assert.ok(view.snapshot().tools.some(tool => tool.callId === 'unconfirmed-read' && tool.state === 'unknown'));
  } finally {
    await view.close();
  }
});

test('background artifact indexing refreshes the same ordinary preview without reopening', async t => {
  const f = await fixture(t), view = await f.open();
  const originalMessages = view.snapshot().messages;
  const ref = view.ref, events = [];
  view.on(event => events.push(event));
  assert.equal(view.historyArtifacts, undefined);
  assert.deepEqual((await runtime.viewSnapshotAsync(view)).items, []);
  await f.replayStarted();
  f.release.resolve();
  await f.indexed();
  await waitFor(() => events.some(event => event.kind === 'delivery-sync'), 'same-view delivery refresh');
  assert.equal(view.ref, ref);
  assert.deepEqual(view.snapshot().messages, originalMessages);
  const index = await runtime.viewSnapshotAsync(view);
  assert.ok(index.items.some(item => item.relative === 'index.html'));
  await view.historyArtifacts.authorize();
});

test('background backup completion clears the same preview warning without changing its history page', async t => {
  const f = await fixture(t, { incompleteBackup: true }), view = await f.open(), events = [];
  const initial = view.snapshot();
  assert.equal(initial.artifactBackupIncomplete, true);
  assert.equal(view.uiSnapshot().artifactBackupIncomplete, true);
  view.on((event, snapshot) => events.push({ event, snapshot }));
  await f.replayStarted();
  f.restoreBackup();
  f.release.resolve();
  await f.indexed();
  await waitFor(() => events.some(({ event, snapshot }) => event.kind === 'delivery-sync' &&
    snapshot.artifactBackupIncomplete === false), 'completed backup refresh');
  const refreshed = view.snapshot();
  assert.equal(refreshed.artifactBackupIncomplete, false);
  assert.equal(view.uiSnapshot().artifactBackupIncomplete, false);
  assert.equal(refreshed.messages, initial.messages);
  assert.equal(refreshed.history, initial.history);
  assert.equal(initial.artifactBackupIncomplete, true, 'Published snapshots remain immutable');
  assert.equal(events.filter(({ event }) => event.kind === 'delivery-sync').at(-1).snapshot.artifactBackupIncomplete, false);
  await view.historyArtifacts.authorize();
  assert.ok((await runtime.viewSnapshotAsync(view)).items.some(item => item.relative === 'index.html'));
});

test('closing a preview before background indexing prevents late publication and reads', async t => {
  const f = await fixture(t, { pendingArchive: true }), view = await f.open(), events = [];
  view.on(event => events.push(event));
  assert.ok(view.historyArtifacts);
  await f.replayStarted();
  await view.close();
  f.release.resolve();
  await f.indexed();
  await f.history.close();
  assert.deepEqual(events, []);
  await assert.rejects(runtime.viewSnapshotAsync(view));
});

test('changing account during background indexing cannot publish or authorize stale-view files', async t => {
  const f = await fixture(t, { pendingArchive: true }), view = await f.open(), events = [];
  view.on(event => events.push(event));
  assert.ok(view.historyArtifacts);
  await f.replayStarted();
  f.setIdentity(identity('two'));
  f.release.resolve();
  await f.history.close();
  assert.deepEqual(events, []);
  await assert.rejects(runtime.viewSnapshotAsync(view));
  await assert.rejects(view.historyArtifacts.authorize());
});

test('background completion replaces pending archive authorization without reviving an old reader', async t => {
  const f = await fixture(t, { pendingArchive: true }), view = await f.open(), events = [];
  const originalReader = view.historyArtifacts;
  view.on(event => events.push(event));
  await originalReader.authorize();
  await f.replayStarted();
  f.release.resolve();
  await f.indexed();
  await waitFor(() => events.some(event => event.kind === 'delivery-sync'), 'completed archive refresh');
  const saved = f.store.deviceHistory(f.id).localArtifactHistory;
  assert.ok(saved.archive.versions.some(version => version.relative === 'index.html'));
  await assert.rejects(originalReader.authorize(), 'Old generation must remain invalid');
  await view.historyArtifacts.authorize();
  const index = await runtime.viewSnapshotAsync(view);
  assert.ok(index.items.some(item => item.relative === 'index.html' && item.versionId));
});

test('an artifact commit before UI subscription is visible in the same preview', async t => {
  const f = await fixture(t), view = await f.open(), ref = view.ref;
  assert.deepEqual((await runtime.viewSnapshotAsync(view)).items, []);
  await f.replayStarted();
  f.release.resolve();
  await f.indexed();
  // The renderer has not attached its event listener yet. Its first output
  // pull after subscribing must still observe the completed publication.
  view.on(() => {});
  await waitFor(() => Boolean(view.historyArtifacts), 'artifact catch-up after subscription');
  assert.equal(view.ref, ref);
  assert.ok((await runtime.viewSnapshotAsync(view)).items.some(item => item.relative === 'index.html'));
  await view.historyArtifacts.authorize();
});

test('a new native turn cannot attach its delivery to a preview with older message positions', async t => {
  const f = await fixture(t), view = await f.open(), events = [];
  const originalMessages = view.snapshot().messages;
  view.on(event => events.push(event));
  await f.replayStarted();
  f.appendTurn('later.html');
  f.release.resolve();
  await f.indexed('later.html');
  // Allow the artifact notification to finish its asynchronous ownership read.
  await delay(20);
  assert.deepEqual(events, []);
  assert.deepEqual(view.snapshot().messages, originalMessages);
  assert.deepEqual((await runtime.viewSnapshotAsync(view)).items, []);
  assert.ok(f.readBody(f.id).snapshot.messages.length > originalMessages.length);
});

test('closing while refreshed archive metadata is being read prevents late binding', async t => {
  const f = await fixture(t, { pendingArchive: true }), view = await f.open(), events = [];
  const releaseRead = deferred();
  let paused = false;
  view.on(event => events.push(event));
  t.mock.method(f.store, 'deviceHistory', id => {
    const body = f.readBody(id);
    if (!paused && body?.localArtifactHistory?.archive?.versions?.some(version => version.relative === 'index.html')) {
      paused = true;
      return releaseRead.promise.then(() => body);
    }
    return body;
  });
  try {
    await f.replayStarted();
    f.release.resolve();
    await waitFor(() => paused, 'asynchronous refreshed archive read');
    await view.close();
    releaseRead.resolve();
    await f.indexed();
    await delay(20);
    assert.deepEqual(events, []);
    await assert.rejects(runtime.viewSnapshotAsync(view));
  } finally {
    releaseRead.resolve();
  }
});
