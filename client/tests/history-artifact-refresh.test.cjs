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
  return { id, store, history, html, release, readBody,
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
