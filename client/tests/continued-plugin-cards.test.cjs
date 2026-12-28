'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const project = require('../main/conversation/device-history-artifacts.cjs');
const versions = require('../main/conversation/runtime-artifacts.cjs');
const runtime = require('../main/conversation/artifact-runtime');
const drafts = require('../main/pi-session/plugin-draft');
const generated = require('../e2e/fixtures/created-plugin-history.cjs');

function replace(file) {
  const next = file + '.replacement';
  fs.copyFileSync(file, next);
  fs.renameSync(next, file);
}

function journal(cwd, turnId, paths) {
  return { cwd, turnId, files: paths.map(name => {
    const bytes = fs.readFileSync(path.join(cwd, name));
    return { path: name, action: 'modified', after: { exists: true, path: name, size: bytes.length,
      hash: crypto.createHash('sha256').update(bytes).digest('hex') } };
  }) };
}

function authoringFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-authoring-history-')));
  const id = 'builder-history', cwd = path.join(root, 'temp', 'chat-abcdef-1234'), relative = drafts.DRAFT_NAME;
  const file = path.join(cwd, relative), archive = path.join(root, 'pi-agent', 'sessions', id + '.jsonl');
  const app = { getPath: () => root }, actor = require('./helpers/platform-session-fixture.cjs').identity();
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  const row = { id, cwd, adapterId: 'pi', path: archive, count: 2,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(actor), creator: { account: 'one', hub: actor.hub } };
  const messages = [{ role: 'user', content: 'Build a plugin' }, { role: 'assistant', stopReason: 'stop', content: 'Done' }];
  fs.writeFileSync(archive, [{ type: 'session', id, cwd }, ...messages.map(message => ({ type: 'message', message }))]
    .map(entry => JSON.stringify(entry)).join('\n'));
  const session = { historyEntry: async () => ({ ok: true, entry: row }), archivedConversation: async () => null, findBySessionId: () => null };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'history.sqlite'));
  const history = require('../main/conversation/shared-history.cjs').create({ app, session, store, identityOf: () => actor, workRoot: () => root });
  t.after(async () => {
    await history.close();
    await require('../main/app-resource-cache.cjs').close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const gate = require('../main/pi-session/plugin-generation-gate.cjs');
  const handle = { cwd, sessionId: id, adapterId: 'pi', historyRow: () => row,
    snapshot: () => ({ messages, tools: [] }), outputSnapshot: () => ({ files: [{ path: file }], pluginValidation: gate.records(handle) }) };
  const body = { template: 'app', key: 'gallery', name: 'Gallery', description: 'View images', instructions: 'View images.',
    version: '1.0.0', ui: { contributions: [{ id: 'main', title: 'Gallery', slot: 'workspace.navigation',
      source: { type: 'external', url: 'https://example.invalid' } }] } };
  return { root, id, cwd, relative, file, archive, app, actor, row, store, history, gate, handle, body };
}

test('a Plugin Developer rejection follows only the reviewed revision through install, device replay and continuation', async t => {
  const { root, id, cwd, relative, file, archive, app, actor, row, store, history, gate, handle, body } = authoringFixture(t);
  const turn = await gate.begin({ handle, app, selectedPluginIds: ['local:plugin-builder'] });
  fs.writeFileSync(file, JSON.stringify(body));
  handle.fileChanges = journal(cwd, 'build', [relative]);
  assert.equal((await turn.finish({ ok: true })).failureKind, 'plugin-validation');
  const [receipt] = gate.records(handle);
  assert.equal(receipt.authoring, 'plugin');
  const entries = [];
  const manager = { appendCustomEntry: (customType, data) => entries.push({ type: 'custom', customType, data }) };
  gate.persistRejections(handle, manager);
  gate.persistRejections(handle, manager);
  assert.equal(entries.length, 1, 'repeated snapshots do not grow the native archive');
  assert.deepEqual(entries[0].data.revisions, [[relative, receipt.revision]]);
  const resumed = { cwd, sessionId: id, outputSnapshot: () => ({ files: [{ path: file }] }) };
  gate.restoreRejections(resumed, entries);
  assert.equal((await drafts.readRecentAsync([resumed], app)).ok, false, 'native resume before device history binding');
  const view = require('../main/agent-runtime/switchable-conversation').create({ raw: handle, options: { app } });
  const denied = async target => {
    const card = (await runtime.snapshotAsync(target)).items.find(item => item.pluginDraft);
    assert.equal(card.pluginValidation.state, 'invalid');
    assert.equal(card.pluginRevision, receipt.revision);
    assert.equal((await drafts.readSessionAsync(target, card.artifactId, app, () => actor, card.pluginRevision)).ok, false);
  };
  await denied(view);
  const isolated = { cwd, sessionId: id, pluginValidationRecords: () => [],
    outputSnapshot: () => ({ files: [{ path: file }] }), outputSnapshotAsync: async () => handle.outputSnapshot() };
  assert.equal((await drafts.readRecentAsync([isolated], app)).ok, false,
    'the first recent-draft lookup uses the worker receipt before any artifact card is rendered');
  const { createPublisher } = require('../main/agent-runtime/process-projection');
  const publisher = createPublisher(Object.assign(handle, { status: () => 'idle', inFlight: () => false,
    goalView: () => ({}), resumeLocation: () => archive }), () => {});
  const { rejectedPluginRevisions } = publisher.capture().data.properties;
  assert.deepEqual(rejectedPluginRevisions, [[relative, receipt.revision]]);
  assert.equal(drafts.readRecent([{ ...isolated, rejectedPluginRevisions }], app).ok, false);
  assert.equal(drafts.readSession({ ...isolated, rejectedPluginRevisions }, file).ok, false);
  await denied(isolated);
  assert.equal(drafts.readSession(isolated, file).ok, false, 'isolated Pi retains the inspected worker rejection');
  assert.equal(drafts.readSession(view, file).ok, false);
  assert.equal(drafts.readRecent([view], app).ok, false);
  assert.equal((await drafts.readRecentAsync([view], app)).ok, false);
  const switched = { cwd, sessionId: id, artifactHistory: versions.capture(cwd, await runtime.snapshotAsync(view)),
    outputSnapshot: () => ({ files: [{ path: file }] }) };
  await denied(switched);
  assert.equal((await drafts.readRecentAsync([switched], app)).ok, false);
  await history.capture(view, actor);
  const saved = store.deviceHistory(id).localArtifactHistory;
  assert.equal(saved.items.find(item => item.metadata.relative === relative).metadata.rejectedPluginRevision, receipt.revision);
  await denied({ sessionId: id, historyArtifacts: project.view(cwd, saved, () => {}) });
  const backup = require('../main/conversation/device-artifact-archive.cjs').projection(root, id, saved);
  await denied({ sessionId: id, historyArtifacts: project.view(backup.root, backup, () => {}) });
  await denied({ cwd, sessionId: id, artifactHistory: versions.forContinuation(cwd, saved), outputSnapshot: () => ({ files: [] }) });
  // The exact same app remains valid outside this authoring turn.
  const other = { cwd, sessionId: 'app-author', outputSnapshot: () => ({ files: [{ path: file }] }) };
  assert.equal((await drafts.readRecentAsync([other], app)).ok, true);
  const repaired = await gate.begin({ handle, app, selectedPluginIds: ['local:plugin-builder'] });
  fs.writeFileSync(file, JSON.stringify({ ...body, template: 'method', ui: undefined, inputs: [{ key: 'title', type: 'text' }] }));
  assert.equal((await repaired.finish({ ok: true })).ok, true);
  gate.persistRejections(handle, manager);
  assert.deepEqual(entries.at(-1).data.revisions, [], 'a validated replacement clears the saved rejection');
  gate.restoreRejections(resumed, entries);
  assert.deepEqual(gate.records(resumed), []);
  assert.equal((await drafts.readRecentAsync([handle], app)).ok, true);
  assert.equal((await drafts.readRecentAsync([switched], app)).ok, true);
  const updated = await project.capture({ row, previous: saved, journal: journal(cwd, 'repair', [relative]) });
  const reviewed = await project.view(cwd, updated, () => {}).snapshotAsync();
  assert.equal(reviewed.items.find(item => item.pluginDraft).pluginValidation.state, 'ready');
});

test('a live paused revision supersedes an older hold at the same historical path', () => {
  const relative = drafts.DRAFT_NAME, revision = 'b'.repeat(64);
  const artifactHistory = { items: [{ metadata: { relative,
    pendingPluginCheck: { revision: 'a'.repeat(64), authoring: 'plugin' } } }] };
  const handle = { artifactHistory, pendingPluginRevisions: [[relative, revision, 'app']] };
  assert.deepEqual(versions.historyPluginChecks(handle).pendingPlugins.get(relative), { revision, authoring: 'app' });
});

for (const authoring of ['app', 'plugin']) for (const valid of [true, false]) test(
  'device history rechecks the exact paused ' + authoring + ' revision and ' + (valid ? 'releases' : 'rejects') + ' it', async t => {
    const { root, id, cwd, relative, file, app, actor, row, store, history, gate, handle, body } = authoringFixture(t);
    const pluginId = authoring === 'app' ? 'local:app-developer' : 'local:plugin-builder';
    const turn = await gate.begin({ handle, app, selectedPluginIds: [pluginId] });
    const method = { ...body, template: 'method', ui: undefined };
    fs.writeFileSync(file, JSON.stringify(valid === (authoring === 'app') ? body : method));
    handle.fileChanges = journal(cwd, 'pause', [relative]);
    assert.equal((await turn.finish({ ok: true, paused: true })).paused, true);
    const [receipt] = gate.records(handle);
    assert.equal(receipt.state, 'pending');
    const check = { revision: receipt.revision, authoring };
    const view = require('../main/agent-runtime/switchable-conversation').create({ raw: handle, options: { app } });
    await history.capture(view, actor);
    const saved = store.deviceHistory(id).localArtifactHistory;
    assert.deepEqual(saved.items.find(item => item.metadata.relative === relative).metadata.pendingPluginCheck, check);
    const verify = async target => {
      const card = (await runtime.snapshotAsync(target)).items.find(item => item.pluginDraft);
      assert.equal(card.pluginValidation.authoring, authoring);
      assert.equal(card.pluginValidation.state, valid ? 'ready' : 'invalid');
      assert.equal(card.pluginRevision, check.revision);
      assert.equal(Boolean(card.pluginValidation.checksum), valid);
      assert.equal((await drafts.readSessionAsync(target, card.artifactId, app, () => actor, card.pluginRevision)).ok, valid);
    };
    const backup = require('../main/conversation/device-artifact-archive.cjs').projection(root, id, saved);
    for (const data of [saved, backup]) {
      await verify({ sessionId: id, historyArtifacts: project.view(data.root, data, () => {}) });
    }
    await verify({ cwd, sessionId: id, artifactHistory: versions.forContinuation(cwd, saved), outputSnapshot: () => ({ files: [] }) });
    const capture = versions.capture(cwd, runtime.snapshot(handle));
    const resumed = { cwd, sessionId: id, artifactHistory: capture, outputSnapshot: () => ({ files: [{ path: file }] }) };
    const target = capture.items.find(item => item.metadata.relative === relative).metadata.artifactId;
    assert.equal(drafts.readSession(resumed, target).ok, false);
    assert.equal(drafts.readRecent([resumed]).ok, false);
    await verify(resumed);
    const resolved = drafts.readSession(resumed, target);
    assert.equal(resolved.ok, valid, resolved.reason);
    assert.equal(drafts.readRecent([resumed]).ok, valid);
    // The same filename with another revision does not inherit an old constraint.
    fs.writeFileSync(file, JSON.stringify({ ...(authoring === 'app' ? method : body), version: '2.0.0' }));
    const updated = await project.capture({ row, previous: saved, journal: journal(cwd, 'new', [relative]),
      ...versions.historyPluginChecks(handle) });
    const current = (await project.view(cwd, updated, () => {}).snapshotAsync()).items.find(item => item.pluginDraft);
    assert.notEqual(current.pluginRevision, check.revision);
    assert.equal(current.pluginValidation.state, 'ready');
    assert.equal(current.pluginValidation.authoring, undefined);
  });

for (const id of generated.chats) {
  test('continuing ' + id + ' preserves the recorded install scope across segments', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'continued-plugin-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.after(() => require('../main/app-resource-cache.cjs').close());
    const cwd = path.join(root, 'workspace'), app = { getPath: () => path.join(root, 'profile') };
    fs.mkdirSync(cwd);
    const row = { cwd, id, adapterId: 'pi' }, paths = await generated.write(root, row);
    const captured = await project.capture({ row, journal: journal(cwd, 'original', paths) });
    const preview = project.view(cwd, captured, () => {});
    const old = (await preview.snapshotAsync()).items.find(item => item.pluginDraft);
    assert.ok(old);
    const scanned = { files: [], since: Date.now() + 60000 };
    const handle = { cwd, sessionId: 'resumed', artifactHistory: versions.forContinuation(cwd, captured),
      outputSnapshot: () => scanned };
    const card = async () => (await runtime.snapshotAsync(handle)).items.find(item => item.artifactId === old.artifactId && item.pluginDraft);
    if (id === 'history-unrecorded') {
      assert.equal((await card())?.pluginValidation.state, 'invalid');
      assert.equal((await drafts.readSessionAsync(handle, old.artifactId, app)).ok, false);
      return;
    }
    assert.equal((await card())?.pluginValidation.state, 'ready');
    const read = await drafts.readSessionAsync(handle, old.artifactId, app);
    assert.equal(read.ok, true, read.reason);
    assert.equal(read.body.key, id);
    const indexed = await runtime.snapshotAsync(handle);
    handle.artifactHistory = versions.capture(cwd, indexed, { sessionId: 'next' }, versions.continuedPlugins(handle).receipt);
    assert.equal((await card())?.pluginValidation.state, 'ready');
    const selected = id === 'history-app' ? 'delivery/ui/app.js'
      : id === 'history-method' ? 'delivery/templates/review.md' : old.relative;
    const file = path.join(cwd, selected);
    replace(file);
    // Include the old manifest in the active scan to exercise both discovery paths.
    scanned.since = 0;
    scanned.files.push({ path: path.join(cwd, paths[0]) });
    assert.notEqual((await card())?.pluginValidation.state, 'ready');
    assert.equal((await drafts.readSessionAsync(handle, old.artifactId, app)).ok, false);
    assert.equal(drafts.readSession(handle, path.join(cwd, paths[0])).ok, false);
    assert.equal((await drafts.readRecentAsync([handle], app)).ok, false);
    scanned.fileChanges = journal(cwd, 'regenerated', [selected]);
    assert.equal((await card())?.pluginValidation.state, 'ready');
    assert.equal((await drafts.readSessionAsync(handle, old.artifactId, app)).ok, true);
    replace(file);
    scanned.fileChanges = structuredClone(scanned.fileChanges);
    assert.notEqual((await card())?.pluginValidation.state, 'ready', 'a repeated turn receipt cannot authorize a later replacement');
    if (id === 'history-app') {
      const second = 'delivery/ui/soduwork-app.js';
      const other = path.join(cwd, second);
      replace(other);
      const continued = versions.continuedPlugins(handle);
      await Promise.all([continued.refresh(journal(cwd, 'first-repair', [selected])),
        continued.refresh(journal(cwd, 'second-repair', [second]))]);
      assert.equal((await card())?.pluginValidation.state, 'ready', 'concurrent journals for distinct resources must both survive');
      const retained = versions.capture(cwd, await runtime.snapshotAsync(handle), { sessionId: 'another' }, continued.receipt);
      handle.artifactHistory = versions.forContinuation(cwd, captured, retained);
      assert.equal((await card())?.pluginValidation.state, 'ready', 'an older index cannot override newer verified resource versions');
    }
  });
}
