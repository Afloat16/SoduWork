'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const project = require('../main/conversation/device-history-artifacts.cjs');
const runtime = require('../main/conversation/artifact-runtime');
const native = require('../main/conversation/device-history-native.cjs');
const { setTimeout: delay } = require('node:timers/promises');

test('Pi passive receipts wait for a settled final answer rather than a successful write', () => {
  const evidence = require('../main/conversation/pi-history-artifacts.cjs').evidence;
  const cwd = path.resolve(os.tmpdir(), 'chat-native-1234'), row = { id: 'pi', cwd, ref: 'chat-native-1234' };
  const timestamp = new Date(Date.now() - 1000).toISOString();
  const message = value => ({ type: 'message', timestamp, message: value });
  const user = message({ role: 'user', content: 'create a website' });
  const calls = [message({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'write',
    name: 'write', arguments: { path: 'index.html', content: '<style>body{}' } }] }),
  message({ role: 'toolResult', toolCallId: 'write', toolName: 'write', isError: false })];
  const head = [{ type: 'session', cwd, timestamp }, user, ...calls];
  const turns = new Map([[user, { turnId: 'one', userMessageIndex: 0 }]]);
  const final = stopReason => message({ role: 'assistant', stopReason, content: [{ type: 'text', text: 'done' }] });
  for (const tail of [[], [final('aborted')], [final('length')], [final('error')],
    [message({ role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', id: 'pending', name: 'bash' }] })],
    [message({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'pending', name: 'bash' }] }), final('stop')],
    [final('stop'), { type: 'custom', customType: 'soduwork.turn.outcome', data: { kind: 'interrupted' } }],
    [{ type: 'custom', customType: 'soduwork.workspace.moved', data: { version: 1, cwd } }, final('stop')]]) {
    const pending = evidence([...head, ...tail], row, 'revision', turns);
    assert.ok(!pending.localJournal || pending.localJournal.files.every(file => file.piPendingTurn && !file.piTurn));
    assert.equal(pending.localWorkspace, undefined);
  }
  const complete = evidence([...head, final('stop')], row, 'revision', turns);
  assert.deepEqual(complete.localJournal.files[0].piTurn, { turnId: 'one', userMessageIndex: 0 });
  assert.ok(complete.localWorkspace);
  const next = message({ role: 'user', content: 'continue' });
  const repair = message({ role: 'user', content: require('../main/conversation/goal-quality').REPAIR_MARKER });
  const active = { deferCurrentTurn: true };
  const busy = evidence([...head, final('stop'), repair], row, 'revision', turns, active);
  assert.equal(busy.localJournal.files[0].piPendingTurn, true);
  assert.equal(busy.localJournal.files[0].piTurn, undefined);
  const loop = require('../main/conversation/goal-loop');
  const prompt = loop.cyclePrompt(loop.compile({ objective: 'create a website' }));
  for (const submissionId of ['one', 'different', undefined]) {
    const cycle = message({ role: 'user', content: prompt, submissionId });
    const repaired = evidence([...head, final('stop'), cycle, ...calls, final('stop')], row, 'revision', turns);
    assert.equal(repaired.localJournal.piCompletedWrites?.length || 0, submissionId === 'one' ? 1 : 0);
  }
  turns.set(next, { turnId: 'two', userMessageIndex: 2 });
  const previous = evidence([...head, final('stop'), next], row, 'revision', turns, active);
  assert.deepEqual(previous.localJournal.files[0].piTurn, turns.get(user));
});

test('a Pi webpage written in pieces freezes its completed bytes and retains completed-turn immutability', async t => {
  const f = fixture(t), row = { ...f.row, adapterId: 'pi' };
  const journal = require('../main/conversation/file-change-journal');
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  const evidence = require('../main/conversation/pi-history-artifacts.cjs').evidence;
  const before = await journal.snapshot(f.cwd), partial = '<title>DESCENT</title><style>body{color:red}';
  f.write('index.html', partial);
  const user = { type: 'message', message: { role: 'user', content: 'make a webpage' } };
  const entries = [{ type: 'session', cwd: f.cwd }, user,
    { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'index.html', content: partial } }] } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'write', toolName: 'write', isError: false } }];
  const passive = evidence(entries, row, 'running', new Map([[user, { turnId: 'one', userMessageIndex: 0 }]]));
  const pending = await project.capture({ row, journal: passive.localJournal, nativePiEvidence: true });
  assert.equal(pending.items[0].source.pendingTurn, true);
  const backup = await archive.preserve(f.workRoot, row.id, pending, undefined, () => {}, { pinLegacyDeliveries: true });
  assert.deepEqual(backup.archive.versions || [], []);
  const terminal = evidence([...entries, { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [] } }],
    row, 'settled', new Map([[user, { turnId: 'one', userMessageIndex: 0 }]]));
  const unchanged = await project.capture({ row, previous: backup, journal: terminal.localJournal, nativePiEvidence: true });
  assert.equal(unchanged.items[0].source.turnId, 'one');
  assert.equal(unchanged.items[0].source.pendingTurn, undefined);
  const html = partial + '</style><body><h1>Completed webpage</h1></body>';
  f.write('index.html', html);
  const receipt = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'one' });
  receipt.userMessageIndex = 0;
  const collected = await project.capture({ row, previous: backup, journal: receipt, verifiedTurn: true });
  const saved = await archive.preserve(f.workRoot, row.id, collected, backup, () => {}, { pinLegacyDeliveries: true });
  const version = saved.archive.versions.find(file => file.relative === 'index.html');
  assert.equal(version.source.completedTurn, true);
  runtime.bindTurnArchives(row, () => require('../main/conversation/artifact-versions.cjs').readers(f.workRoot, row.id, saved.archive, () => {}));
  t.after(() => runtime.closeRef('pieces'));
  const preview = await runtime.preview(row, 'pieces', 'version:' + version.versionId);
  assert.equal(await (await fetch(preview.url)).text(), html);
  f.write('index.html', '<body>A later edit</body>');
  const later = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'one' });
  const updated = await archive.preserve(f.workRoot, row.id,
    await project.capture({ row, previous: saved, journal: later, verifiedTurn: true }), saved, () => {});
  assert.equal(updated.archive.versions.find(file => file.turnId === 'one').versionId, version.versionId);
});

function fixture(t, close) {
  const workRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'history-artifacts-')));
  const taskId = 'chat-abcdef-1234', cwd = path.join(workRoot, 'temp', taskId);
  fs.mkdirSync(cwd, { recursive: true });
  t.after(async () => {
    await close?.();
    fs.rmSync(workRoot, { recursive: true, force: true });
  });
  const row = { id: 'runner-native-ref', adapterId: 'opencode', cwd };
  const write = (name, bytes) => {
    const target = path.join(cwd, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    return target;
  };
  return { workRoot, row, write, cwd, taskId };
}

test('large artifact archives bound ownership scans and recheck access before publishing', async t => {
  const { workRoot, row, cwd, write } = fixture(t);
  const storage = require('../main/conversation/device-artifact-archive.cjs');
  const { stamp } = require('../main/conversation/runtime-artifacts.cjs');
  const items = Array.from({ length: 64 }, (_, i) => {
    const relative = 'report-' + i + '.txt', file = write(relative, 'delivered');
    return { metadata: { relative, size: 9 }, stamp: stamp(fs.lstatSync(file, { bigint: true })) };
  });
  const history = { root: cwd, items };
  let checks = 0;
  const guard = () => { checks++; };
  const first = await storage.preserve(workRoot, row.id, history, null, guard);
  assert.equal(first.archive.files.length, items.length);
  assert.ok(checks > 2 && checks < items.length, 'archive in bounded batches, got ' + checks + ' scans');
  const initialChecks = checks;
  checks = 0;
  const second = await storage.preserve(workRoot, row.id, history, first, guard);
  assert.equal(second.archive.generation, first.archive.generation);
  assert.ok(checks > 1 && checks < items.length, 'reuse without repeated full scans, got ' + checks);
  const generation = storage.location(workRoot, row.id, first.archive);
  checks = 0;
  await assert.rejects(storage.preserve(workRoot, row.id, history, null, () => {
    if (++checks === initialChecks) throw Error('access revoked');
  }), /access revoked/);
  assert.deepEqual(fs.readdirSync(path.dirname(generation)), [first.archive.generation]);
  write('report-50.txt', 'replacement');
  const stale = await storage.preserve(workRoot, row.id, history, null, guard);
  assert.equal(stale.archive.omitted, 1);
  assert.ok(!stale.archive.files.some(file => file.relative === 'report-50.txt'));
});

async function legacyPartialPi(t, close, withDependencies = false) {
  const f = fixture(t, close), journal = require('../main/conversation/file-change-journal');
  const storage = require('../main/conversation/device-artifact-archive.cjs');
  const versions = require('../main/conversation/runtime-artifacts.cjs');
  const now = Date.now(), startedAt = now - 10000, writeAt = now - 8000, completedAt = now - 2000;
  const id = 'legacy-pi-pieces', turnId = 'first-pieces', row = { id, sessionId: id, adapterId: 'pi', cwd: f.cwd, ref: f.taskId };
  const before = await journal.snapshot(f.cwd), partial = '<title>DESCENT</title>' +
    (withDependencies ? '<link rel="stylesheet" href="page.css">' : '') + '<style>body{color:red}';
  const target = f.write('index.html', partial);
  fs.utimesSync(target, writeAt / 1000, writeAt / 1000);
  if (withDependencies) fs.utimesSync(f.write('page.css', 'body{background:red}'), writeAt / 1000, writeAt / 1000);
  async function collect(previous) {
    const changes = journal.compare(before, await journal.snapshot(f.cwd), { turnId });
    changes.userMessageIndex = 0;
    const captured = await project.capture({ row, previous, journal: changes, verifiedTurn: true });
    // Emulate the old host receipts, which predate terminal provenance.
    for (const item of [...captured.items, ...captured.resources]) delete item.source.completedTurn;
    return storage.preserve(f.workRoot, id, captured, previous, () => {});
  }
  const first = await collect();
  const earlyRoot = storage.location(f.workRoot, id, first.archive);
  for (const file of first.archive.files) {
    const frozen = path.join(earlyRoot, file.relative);
    fs.utimesSync(frozen, (now - 6000) / 1000, (now - 6000) / 1000);
    const earlyStamp = versions.stamp(fs.lstatSync(frozen, { bigint: true }));
    file.stamp = earlyStamp;
    first.archive.versions.find(version => version.relative === file.relative).stamp = earlyStamp;
  }
  const html = partial + '</style><body><h1>Completed webpage</h1></body>';
  f.write('index.html', html);
  fs.utimesSync(target, (now - 3000) / 1000, (now - 3000) / 1000);
  if (withDependencies) fs.utimesSync(f.write('page.css', 'body{background:blue}'), (now - 3000) / 1000, (now - 3000) / 1000);
  const saved = await collect(first);
  const msg = (at, message) => ({ type: 'message', timestamp: new Date(at).toISOString(), message });
  const user = msg(startedAt, { role: 'user', content: [{ type: 'text', text: 'make a webpage' }], submissionId: turnId });
  const entries = [{ type: 'session', id, cwd: f.cwd, timestamp: new Date(startedAt).toISOString() }, user,
    msg(writeAt - 10, { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'index.html', content: partial } }] }),
    msg(writeAt, { role: 'toolResult', toolCallId: 'write', toolName: 'write', isError: false, content: [] }),
    msg(now - 4000, { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'append', name: 'bash', arguments: { command: 'cat >> index.html' } }] }),
    msg(now - 3000, { role: 'toolResult', toolCallId: 'append', toolName: 'bash', isError: false, content: [] }),
    msg(completedAt, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Completed `index.html`.' }] })];
  const nativeJournal = require('../main/conversation/pi-history-artifacts.cjs').evidence(entries, row, 'final',
    new Map([[user, { turnId, userMessageIndex: 0 }]])).localJournal;
  return { ...f, row, saved, nativeJournal, partial, html, entries,
    early: first.archive.versions.find(version => version.relative === 'index.html') };
}

test('legacy Pi repair needs a completed native turn and its matching final archive receipt', async t => {
  const f = await legacyPartialPi(t), versions = require('../main/conversation/artifact-versions.cjs');
  const repair = (history = f.saved, journal = f.nativeJournal) =>
    versions.repairEarlyPiVersions(f.workRoot, f.row.id, history, journal, () => {});
  for (const mutate of [
    data => { data.items[0].source.turnId = 'another-turn'; },
    data => { data.archive.versions[0].source.completedTurn = true; },
    data => { data.archive.versions[0].stamp[3] = data.archive.files[0].stamp[3]; },
    data => { data.items[0].stamp = ['changed']; },
    data => { data.transferId = 'imported-copy'; },
  ]) {
    const data = structuredClone(f.saved); mutate(data);
    assert.equal(await repair(data), data);
  }
  assert.equal(await repair(f.saved, { ...f.nativeJournal, piCompletedWrites: [] }), f.saved);
  const wrongHash = structuredClone(f.nativeJournal); wrongHash.piCompletedWrites[0].sha256 = '0'.repeat(64);
  assert.equal(await repair(f.saved, wrongHash), f.saved);
  for (const cwd of [path.dirname(f.cwd), f.cwd + path.sep + '..' + path.sep + path.basename(f.cwd)])
    assert.equal(await repair(f.saved, { ...f.nativeJournal, cwd }), f.saved);
  const linkedRoot = path.join(f.workRoot, 'linked-native-root');
  fs.symlinkSync(f.cwd, linkedRoot, 'junction');
  assert.equal(await repair(f.saved, { ...f.nativeJournal, cwd: linkedRoot }), f.saved);
  // Native Windows paths can expand an 8.3 journal spelling. A trailing
  // separator exercises the same identity-vs-string distinction on every OS.
  const sameRoot = await repair(f.saved, { ...f.nativeJournal, cwd: f.cwd + path.sep });
  assert.equal(sameRoot.archive.versions.length, 2);
  // A subsequent workspace edit is not an alternate source for the correction.
  f.write('index.html', '<body>Unrelated later edit</body>');
  const fixed = await repair();
  assert.equal(fixed.archive.versions.length, 2);
  const corrected = fixed.archive.versions.find(version => version.supersedesVersionId === f.early.versionId);
  assert.equal(fixed.archive.versions[0].supersededBy, corrected.versionId);
  assert.deepEqual(versions.list(fixed.archive).map(version => version.versionId), [corrected.versionId]);
  assert.equal(await repair(fixed), fixed);
  // The corrected page can also have an older native replay receipt. Both
  // metadata paths must survive: hide superseded bytes and deduplicate replay.
  const replayTurnId = 'pi-history:' + f.row.id + ':repaired';
  const replay = { ...corrected, turnId: replayTurnId,
    versionId: crypto.createHash('sha256').update(JSON.stringify([replayTurnId, corrected.relative, corrected.sha256])).digest('hex'),
    source: { ...corrected.source, turnId: replayTurnId } };
  fixed.archive.versions.push(replay);
  runtime.bindTurnArchives(f.row, () => versions.readers(f.workRoot, f.row.id, fixed.archive, () => {}));
  t.after(() => runtime.closeRef('repaired'));
  const index = await runtime.viewSnapshotAsync(f.row);
  assert.deepEqual(index.items.map(item => item.versionId), [corrected.versionId]);
  assert.deepEqual(index.items[0].piTurnReceipt, { sessionId: f.row.id, index: 0, replay: false });
  for (const [version, html] of [[corrected, f.html], [f.early, f.partial], [replay, f.html]]) {
    const preview = await runtime.preview(f.row, 'repaired', 'version:' + version.versionId);
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(await (await fetch(preview.url)).text(), html);
    const bundle = await require('../main/conversation/delivery-package-worker').prepare(f.row, ['version:' + version.versionId]);
    assert.equal(bundle.bytes.toString(), html);
    const copy = await versions.exportCopy({ profile: f.workRoot, id: f.row.id, archive: fixed.archive,
      workspace: f.workRoot, workspaceKey: crypto.randomUUID(), versionId: version.versionId, guard() {} });
    assert.equal(fs.readFileSync(copy.path, 'utf8'), html);
  }
});

test('a corrected Pi page keeps each edition with its own dependencies and rejects a sealed dependency conflict', async t => {
  const f = await legacyPartialPi(t, undefined, true), versions = require('../main/conversation/artifact-versions.cjs');
  const conflict = structuredClone(f.saved);
  conflict.archive.versions.find(version => version.relative === 'page.css').source.completedTurn = true;
  assert.equal(await versions.repairEarlyPiVersions(f.workRoot, f.row.id, conflict, f.nativeJournal, () => {}), conflict);
  const fixed = await versions.repairEarlyPiVersions(f.workRoot, f.row.id, f.saved, f.nativeJournal, () => {});
  const corrected = fixed.archive.versions.find(version => version.supersedesVersionId === f.early.versionId);
  assert.ok(corrected);
  runtime.bindTurnArchives(f.row, () => versions.readers(f.workRoot, f.row.id, fixed.archive, () => {}));
  t.after(() => runtime.closeRef('repaired-css'));
  const oldCss = fixed.archive.versions.find(version => version.relative === 'page.css' && version.supersededBy);
  await assert.rejects(require('../main/conversation/delivery-package-worker').prepare(f.row,
    ['version:' + f.early.versionId, 'version:' + oldCss.versionId]), /原件不可用/);
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  for (const [version, html, css] of [[corrected, f.html, 'body{background:blue}'], [f.early, f.partial, 'body{background:red}']]) {
    const preview = await runtime.preview(f.row, 'repaired-css', 'version:' + version.versionId);
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(await (await fetch(preview.url)).text(), html);
    assert.equal(await (await fetch(new URL('page.css', preview.url))).text(), css);
    const bundle = await require('../main/conversation/delivery-package-worker').prepare(f.row, ['version:' + version.versionId]);
    assert.deepEqual(new Map(bundle.manifest.files.map(file => [file.path, file.sha256])),
      new Map([['index.html', hash(html)], ['page.css', hash(css)]]));
    const copy = await versions.exportCopy({ profile: f.workRoot, id: f.row.id, archive: fixed.archive,
      workspace: f.workRoot, workspaceKey: crypto.randomUUID(), versionId: version.versionId, guard() {} });
    assert.equal(fs.readFileSync(path.join(path.dirname(copy.path), 'page.css'), 'utf8'), css);
  }
});

for (const evidenceVersion of [2, 4]) test(
  `opening a recorded version-${evidenceVersion} Pi history refreshes and repairs an early frozen website`, async t => {
  let history;
  const f = await legacyPartialPi(t, () => history?.close()), app = { getPath: () => f.workRoot };
  if (evidenceVersion === 4) {
    // The first provider stop froze the draft before the same submission continued.
    const { continuationPrompt } = require('../main/pi-session/output-continuation');
    const write = f.entries.findIndex(entry => entry.message?.toolCallId === 'write');
    const at = offset => new Date(Date.parse(f.entries[write].timestamp) + offset).toISOString();
    f.entries.splice(write + 1, 0,
      { type: 'message', timestamp: at(1000), message: { role: 'assistant', stopReason: 'stop',
        content: [{ type: 'text', text: 'Next I will check the interactions.' }] } },
      { type: 'message', timestamp: at(3000), message: { role: 'user', submissionId: f.early.turnId,
        content: [{ type: 'text', text: continuationPrompt(1, 'semantic') }] } });
    f.saved.items[0].source.completedTurn = true;
    assert.equal(f.early.source.completedTurn, undefined);
  }
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const file = path.join(f.workRoot, 'pi-agent/sessions', f.row.id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, f.entries.map(entry => JSON.stringify(entry)).join('\n'));
  const row = { ...f.row, path: file, count: 3, workOwner: require('../main/platform-connections/runtime.cjs').scope(identity),
    creator: { account: 'one', hub: identity.hub } };
  const session = { historyEntry: async () => ({ ok: true, entry: row }), archivedConversation: async () => null, findBySessionId: () => null };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  history = require('../main/conversation/shared-history.cjs').create({ app, session, store, identityOf: () => identity, workRoot: () => f.workRoot });
  const [registered] = await history.register([row]);
  const data = await native.read({ app, session, row, guard() {} });
  data.coverage.sources[0].artifactEvidenceVersion = evidenceVersion;
  const expected = { expectedRevision: registered.replicaRevision, expectedCatalogRevision: registered.revision };
  await store.saveDeviceHistory(row.id, { snapshot: data.snapshot, coverage: data.coverage, localArtifactHistory: f.saved }, expected);
  await store.saveConversationTranscript(row.id, data.snapshot.messages, expected);
  const view = await history.open(row.id, { historyPreview: true });
  const index = await runtime.viewSnapshotAsync(view);
  const pages = index.items.filter(item => item.kind === 'website' && item.versionId);
  assert.equal(pages.length, 1);
  assert.notEqual(pages[0].versionId, f.early.versionId);
  t.after(() => runtime.closeRef(view.ref));
  for (const [id, html] of [[pages[0].artifactId, f.html], ['version:' + f.early.versionId, f.partial]]) {
    const preview = await runtime.preview(view, view.ref, id);
    assert.ok(preview.ok, preview.reason);
    assert.equal(await (await fetch(preview.url)).text(), html);
  }
  const updated = await store.deviceHistory(row.id);
  assert.equal(updated.coverage.sources[0].artifactEvidenceVersion, 5);
  const early = updated.localArtifactHistory.archive.versions.find(version => version.versionId === f.early.versionId);
  assert.equal(early.supersededBy, pages[0].versionId);
});

function completedRunWindow(t, files) {
  // Windows filesystem timestamps may be ahead of the current Date.now() tick.
  // Replay a completed run whose window contains the original file revisions.
  const stamps = files.flatMap(file => {
    const { ctimeMs, mtimeMs } = fs.statSync(file);
    return [ctimeMs, mtimeMs];
  });
  const start = Math.floor(Math.min(...stamps)) - 1;
  const end = Math.ceil(Math.max(...stamps)) + 1;
  t.mock.method(Date, 'now', () => end + 1000);
  return { start, end };
}

for (const { adapterId, status, workspaceOnly, validating = false } of [
  { adapterId: 'opencode', status: 'running' },
  { adapterId: 'codex', status: 'done', workspaceOnly: true },
  { adapterId: 'claude-acp', status: 'done', validating: true },
]) {
  test(`a live ${adapterId} checkpoint before host validation does not freeze a draft website`, async t => {
    let store, active = true;
    const f = fixture(t, () => store?.close()), app = { getPath: () => f.workRoot };
    store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
    const [row] = store.register([{ ...f.row, adapterId }]);
    const journal = require('../main/conversation/file-change-journal');
    const versions = require('../main/conversation/artifact-versions.cjs');
    const turnId = 'website-turn', before = await journal.snapshot(f.cwd);
    const file = f.write('index.html', '<title>Website</title>draft');
    const { start, end } = completedRunWindow(t, [file]);
    // A direct validation can outlive the native run without a queued turn.
    const handle = { adapterId, sessionId: row.id, inFlight: () => active && !validating,
      snapshot: () => ({ execution: { running: active && validating } }),
      fileChanges: workspaceOnly ? null : journal.compare(before, await journal.snapshot(f.cwd), { turnId }) };
    const events = [{ seq: 1, kind: 'user', text: 'Make a website', submissionId: turnId },
      { seq: 2, kind: 'say', text: 'Created index.html' }];
    const history = require('../main/conversation/device-history.cjs').create({ app, store,
      session: { findBySessionId: id => id === row.id ? handle : null },
      workRoot: () => f.workRoot, resolve: id => store.get(id), register: rows => store.register(rows),
      guard: () => () => {}, allowsArtifacts: () => true,
      runtime: { rpc: async () => ({ ok: true, data: { ref: row.id, taskId: f.taskId, workDir: f.cwd,
        seq: events.length, items: events, status: active ? status : 'done',
        firstStarted: start / 1000, ended: end / 1000 } }) } });
    const { snapshot, localArtifactHistory: draft } = await history.refresh(row.id, { journal: handle.fileChanges });
    // A native completion can still be followed by a repair in the same queued user turn.
    const html = '<title>Website</title>complete';
    fs.writeFileSync(file, html);
    handle.fileChanges = journal.compare(before, await journal.snapshot(f.cwd), { turnId });
    await history.captureTurn(row.id, { ref: f.taskId, snapshot, journal: { ...handle.fileChanges, userMessageIndex: 0 } });
    active = false;
    const { localArtifactHistory: saved } = await history.refresh(row.id, { journal: handle.fileChanges });
    const view = { sessionId: row.id, historyPreview: true,
      historyArtifacts: project.archivedView(f.workRoot, row.id, f.cwd, saved, () => {}, () => {}) };
    runtime.bindTurnArchives(view, () => versions.readers(f.workRoot, row.id, saved.archive, () => {}));
    const { items } = await runtime.viewSnapshotAsync(view, { historyFirst: true });
    const pages = items.filter(item => item.versionId && item.primary && item.kind === 'website');
    assert.deepEqual(pages.map(item => item.turnId), [turnId]);
    assert.equal(fs.readFileSync(pages[0].path, 'utf8'), html);
    assert.equal(draft?.archive?.versions?.length || 0, 0);
  });
}

test('old Runner results recover from an allocated scratch window with no manifest or output events', async t => {
  const f = fixture(t);
  const old = f.write('prior.txt', 'older');
  fs.utimesSync(old, 1, 1);
  const turnFiles = [
    f.write('index.html', '<link rel="stylesheet" href="site.css">'),
    f.write('shots/example.png', Buffer.from([137,80,78,71])),
    f.write('site.css', 'body{}'),
    f.write('credentials.json', 'excluded'),
  ];
  fs.utimesSync(f.write('outside-window.txt', 'older'), 1, 1);
  fs.symlinkSync(old, path.join(f.cwd, 'linked.txt'));
  fs.linkSync(old, path.join(f.cwd, 'hard.txt'));
  const { start, end } = completedRunWindow(t, turnFiles);
  const data = await native.read({ app: { getPath: () => f.workRoot }, row: f.row, session: {}, guard() {},
    runtime: { rpc: async () => ({ ok: true, data: { ok: true, seq: 1, ref: f.row.id, taskId: f.taskId, workDir: f.cwd,
      status: 'done', firstStarted: start / 1000, ended: end / 1000, items: [{ seq: 1, kind: 'say', text: 'complete' }] } }) } });
  assert.equal(data.localWorkspace.cwd, f.cwd);
  const args = { ...f, workspace: data.localWorkspace };
  const indexed = await project.capture(args);
  assert.deepEqual(indexed.items.map(row => row.metadata.relative).sort(), ['index.html', 'shots/example.png']);
  assert.deepEqual(indexed.resources.map(row => row.metadata.relative), ['site.css']);
  assert.equal(indexed.items.find(item => item.metadata.relative === 'index.html').metadata.primary, true);
  assert.equal(await project.capture({ ...args, workspace: { ...data.localWorkspace, taskId: 'different' } }), null);
  assert.equal(await project.capture({ ...args, workspace: { ...data.localWorkspace, id: 'different' } }), null);
  assert.equal(await project.capture({ ...args, workRoot: os.tmpdir() }), null);
  let active = true;
  const session = { historyArtifacts: project.view(f.cwd, indexed, () => { if (!active) throw Error('scope changed'); }) };
  const index = await runtime.snapshotAsync(session), artifact = index.items.find(row => row.kind === 'website');
  const image = index.items.find(row => row.kind === 'image');
  assert.equal(index.delivery.items.length, 1);
  assert.deepEqual(index.got.files, []);
  assert.equal((await runtime.action(session, 'history', image.artifactId, 'image-full', {})).data, 'iVBORw==');
  assert.equal((await runtime.action(session, 'history', artifact.artifactId, 'share-related', {})).ok, false);
  f.write('later.txt', 'unrelated');
  const exportMate = require('../main/conversation/mate-output.cjs').prepare;
  const expected = { listedAt: Date.now(), at: artifact.at };
  const shared = await exportMate({ ...session, sessionId: 'old-run' }, artifact.artifactId, expected);
  const entries = require('../main/plugin-package-reader.cjs')._readEntries(Buffer.from(shared.data, 'base64'));
  assert.deepEqual([...entries.keys()].sort(), ['index.html', 'site.css']);

  const ref = 'device-history-artifacts-test'; t.after(() => runtime.closeRef(ref));
  const opened = await runtime.preview(session, ref, artifact.artifactId);
  assert.equal(opened.ok, true);
  const get = relative => fetch(new URL(relative, opened.url));
  assert.equal(await (await get('site.css')).text(), 'body{}');
  assert.equal((await get('later.txt')).status, 404);
  assert.equal((await get('linked.txt')).status, 404);
  assert.equal((await get('credentials.json')).status, 404);
  f.write('site.css', 'new stuff');
  f.write('shots/example.png', 'replacement');
  assert.equal((await get('site.css')).status, 404);
  assert.equal((await runtime.action(session, ref, image.artifactId, 'image', {})).ok, false);
  const reloaded = await project.capture({ ...args, previous: indexed });
  assert.equal(project.view(f.cwd, reloaded, () => {}).snapshot().items.some(row => row.kind === 'image'), false);
  active = false;
  assert.equal((await get('index.html')).status, 404);
  await assert.rejects(runtime.snapshotAsync(session), /scope changed/);
});

test('legacy manifests keep preview evidence accessible beside the actual deliveries', async t => {
  const f = fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/askAAAAASUVORK5CYII=', 'base64');
  const reserved = '.soduwork/evidence/site.png';
  const files = [reserved, 'diagnostics.png', 'trace.png', 'poster.png'].map(name => f.write(name, png));
  files.push(f.write('index.html', '<title>Page</title>'));
  const manifest = f.write('.soduwork/delivery.json', JSON.stringify({
    schemaVersion: 1, processFiles: ['diagnostics.png'], deliverables: [
      { path: 'index.html' }, { path: 'poster.png' }, { path: reserved },
      { path: 'trace.png', primary: true, role: 'verification' }, { path: 'diagnostics.png' },
    ],
  }));
  const { start, end } = completedRunWindow(t, [...files, manifest]);
  const history = await project.capture({ ...f, workspace: { id: f.row.id, taskId: f.taskId,
    cwd: f.cwd, started: start, ended: end } });
  // Old records could mark a capture primary even with the evidence directory or role present.
  for (const row of history.items) {
    if (row.metadata.relative === reserved || row.metadata.relative === 'trace.png') {
      row.metadata.primary = true;
      delete row.metadata.processEvidence;
      if (row.metadata.relative === 'trace.png') row.metadata.role = 'verification';
    }
  }
  const view = project.view(f.cwd, history, () => {});
  const { delivery, items } = view.snapshot();
  assert.deepEqual(delivery.items.map(item => item.relative).sort(), ['index.html', 'poster.png']);
  for (const name of [reserved, 'diagnostics.png', 'trace.png']) {
    const image = items.find(item => item.relative === name);
    assert.equal(image.processEvidence, true);
    assert.equal((await runtime.action({ cwd: f.cwd, historyArtifacts: view }, 'legacy-evidence', image.artifactId, 'image-full', {})).ok, true);
  }
});

test('current-turn receipts distinguish a preview from a replacement illustration and a requested screenshot file', async t => {
  const f = fixture(t), journal = require('../main/conversation/file-change-journal');
  const snapshot = { messages: [], tools: [] };
  let previous;
  async function turn(id, request, answer, filename, content, declared) {
    const before = await journal.snapshot(f.cwd);
    snapshot.startedAt = Date.now() - 10;
    snapshot.messages.push({ role: 'user', text: request }, { role: 'assistant', text: answer, done: true });
    f.write(filename, content);
    if (declared) f.write('.soduwork/delivery.json', JSON.stringify({ schemaVersion: 1, deliverables: [{ path: filename }] }));
    else fs.rmSync(path.join(f.cwd, '.soduwork/delivery.json'), { force: true });
    const changes = journal.compare(before, await journal.snapshot(f.cwd), { turnId: id });
    previous = await project.capture({ row: f.row, previous, snapshot, journal: changes, verifiedTurn: true });
    return previous.items.find(row => row.metadata.relative === filename).metadata;
  }
  snapshot.tools.push({ name: 'browser_screenshot', state: 'done', after: 1, args: { filename: 'cover.png' } });
  const preview = await turn('first', '做个网页并展示截图', '[截图](cover.png)', 'cover.png', 'website capture', true);
  assert.equal(preview.processEvidence, true);
  const cover = await turn('second', '重新设计封面插画', '[封面](cover.png)', 'cover.png', 'new artwork', true);
  assert.equal(cover.processEvidence, false);
  assert.equal(cover.primary, true);
  const requested = await turn('third', '单独交付网页截图文件', '[截图](screenshot.png)', 'screenshot.png', 'requested screenshot');
  assert.equal(requested.processEvidence, false);
  assert.equal(requested.primary, true);
  const linked = await turn('fourth', '制作新版封面', '[封面](cover.png)', 'cover.png', 'linked replacement');
  assert.equal(linked.processEvidence, false);
  assert.equal(linked.primary, true, 'the verified replacement remains a delivery without a fresh manifest');
});

test('Pi scratch screenshots keep both verified revisions across runtime handles and reject hidden or relinked files', async t => {
  let store;
  const f = fixture(t, () => store?.close()), app = { getPath: () => f.workRoot };
  const bindings = require('../main/conversation/workspace-binding.cjs');
  const journal = require('../main/conversation/file-change-journal');
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  const opts = { scratchWorkRoot: f.workRoot, workspaceBinding: { ...bindings.capture(f.cwd), scratchRef: f.taskId } };
  store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  const [row] = store.register([{ ...f.row, adapterId: 'pi' }]);
  bindings.write(app, row.id, opts.workspaceBinding, null);
  const history = require('../main/conversation/device-history.cjs').create({ app, store, session: {},
    resolve: id => store.get(id), workRoot: () => f.workRoot, allowsArtifacts: () => true, guard: () => () => {} });
  const shot = '.soduwork/evidence/桌面.png', tmp = '.soduwork/tmp/桌面.png';
  const output = [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4kMIAAAOcAVU8rex0AAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgSPkAAAG8AVWgOB44AAAAAElFTkSuQmCC',
  ].map(value => Buffer.from(value, 'base64'));
  const messages = [];
  for (const [index, bytes] of output.entries()) {
    const turnId = 'shot-' + index, ref = index ? 'chat-reopened-4321' : f.taskId;
    messages.push({ role: 'user', text: 'Show the page', submissionId: turnId });
    const handle = { captureArtifactTurn: receipt => history.captureTurn(row.id, { ref, journal: receipt,
      snapshot: { messages, tools: [] } }) };
    const events = require('../main/pi-session/session-events').create({ opts, shared: { fileChangeJournal: journal },
      run: { startedAt: Date.now() - 1000 }, handle, acc: { state: { messages } }, effectiveCwd: f.cwd, _emit() {} });
    await events.beginTurnJournal({ submissionId: turnId });
    f.write(shot, bytes);
    const privateFile = f.write(tmp, bytes);
    if (!index) {
      fs.linkSync(privateFile, path.join(f.cwd, '.soduwork/evidence/hard.png'));
      try { fs.symlinkSync(privateFile, path.join(f.cwd, '.soduwork/evidence/linked.png')); }
      catch (error) { if (process.platform !== 'win32' || error.code !== 'EPERM') throw error; }
    }
    messages.push({ role: 'assistant', done: true, text: `[Preview](${shot}) [Private](${tmp})` });
    await events.finishTurnJournal({ ok: true });
    assert.deepEqual(handle.fileChanges.files.map(file => file.path), [shot]);
    const saved = store.deviceHistory(row.id)?.localArtifactHistory?.archive;
    assert.equal(saved?.versions.length, index + 1, handle.artifactCaptureWarning);
    for (const [i, version] of saved.versions.entries()) {
      assert.equal(version.relative, shot);
      assert.equal(version.turnId, 'shot-' + i);
      assert.equal(version.metadata.processEvidence, true);
      assert.equal(version.metadata.primary, false);
      const dir = archive.location(f.workRoot, row.id, { version: 1, generation: version.generation });
      assert.deepEqual(fs.readFileSync(path.join(dir, shot)), output[i]);
    }
  }
  fs.renameSync(f.cwd, f.cwd + '-original');
  f.write(shot, output[0]);
  assert.equal(bindings.ownsScratch(opts.workspaceBinding, f.workRoot, f.cwd), false);
  assert.deepEqual(Object.keys((await journal.snapshot(f.cwd, opts)).files), []);
  const unstamped = { scratchWorkRoot: f.workRoot, workspaceBinding: bindings.capture(f.cwd) };
  assert.deepEqual(Object.keys((await journal.snapshot(f.cwd, unstamped)).files), []);
});

test('Pi archives an explicitly delivered image only with a manifest from its verified turn', async t => {
  const fileChangeJournal = require('../main/conversation/file-change-journal');
  const { create } = require('../main/pi-session/session-events');
  const imageName = 'verification-top.png';
  for (const manifestTime of ['current', 'previous', 'after-capture']) {
    const f = fixture(t);
    f.write('older.pdf', '%PDF-1.4');
    const messages = [{ role: 'user', text: 'Create an illustration' }, { role: 'assistant', text: 'The file is ready.', done: true }];
    let history;
    const handle = {
      async captureArtifactTurn(journal) {
        if (manifestTime === 'after-capture') {
          const later = new Date(journal.capturedAt + 2000);
          fs.utimesSync(manifest, later, later);
        }
        history = await project.capture({ row: { ...f.row, adapterId: 'pi' }, journal, verifiedTurn: true,
          snapshot: { messages, tools: [] } });
      },
    };
    const startedAt = Date.now() - 2000;
    const events = create({ shared: { fileChangeJournal }, run: { startedAt },
      handle, acc: { state: { messages } }, effectiveCwd: f.cwd, _emit() {} });
    await events.beginTurnJournal({ submissionId: 'captured-pi-turn' });
    f.write(imageName, Buffer.from([137, 80, 78, 71]));
    const manifest = f.write('.soduwork/delivery.json', JSON.stringify({ schemaVersion: 1,
      deliverables: [{ path: imageName }, { path: 'older.pdf' }] }));
    const modified = new Date(manifestTime === 'previous' ? startedAt - 2000 : startedAt + 1000);
    fs.utimesSync(manifest, modified, modified);
    await events.finishTurnJournal({ ok: true });
    assert.deepEqual(history.items.map(item => item.metadata.relative), [imageName]);
    const [entry] = history.items;
    assert.equal(entry.source.turnId, 'captured-pi-turn');
    assert.equal(entry.metadata.primary, manifestTime === 'current', manifestTime);
    assert.equal(entry.metadata.processEvidence, manifestTime !== 'current', manifestTime);
  }
});

test('a verified Pi manifest corrects only same-turn passive filename evidence', async t => {
  const f = fixture(t), row = { ...f.row, adapterId: 'pi' };
  const journal = require('../main/conversation/file-change-journal');
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/askAAAAASUVORK5CYII=', 'base64');
  const illustration = 'verification-top.png', protocol = 'verification-bottom.png';
  const explicit = 'verification-mobile.png', older = 'verification-desktop.png';
  const legacy = 'verification-shot-2.png', reserved = '.soduwork/evidence/site.png';
  const names = [illustration, protocol, explicit, older, legacy, reserved];
  const before = await journal.snapshot(f.cwd, { includeEvidence: true });
  const startedAt = Date.now() - 2000;
  for (const name of names) f.write(name, png);
  const manifest = f.write('.soduwork/delivery.json', JSON.stringify({ schemaVersion: 1,
    deliverables: names.map(name => ({ path: name, ...(name === explicit ? { role: 'verification' } : {}) })) }));
  const modified = new Date(startedAt + 1000);
  fs.utimesSync(manifest, modified, modified);
  const receipt = journal.compare(before, await journal.snapshot(f.cwd, { includeEvidence: true }), { turnId: 'current-turn' });

  const previous = await project.capture({ row, journal: { ...receipt, turnId: 'older-turn',
    files: receipt.files.filter(file => file.path === older) } });
  const passive = await project.capture({ row, previous, journal: receipt });
  assert.equal(passive.items.find(file => file.metadata.relative === illustration).inferredEvidenceTurnId, 'current-turn');
  assert.equal(passive.items.find(file => file.metadata.relative === older).inferredEvidenceTurnId, 'older-turn');
  // Older indexes have only processEvidence and cannot identify its origin.
  delete passive.items.find(file => file.metadata.relative === legacy).inferredEvidenceTurnId;
  const recorded = await archive.preserve(f.workRoot, row.id, passive, undefined, () => {});
  assert.deepEqual(recorded.items.filter(file => file.metadata.primary), []);

  const snapshot = { messages: [
    { role: 'user', text: 'Create an illustration and preview the page' },
    { role: 'assistant', text: 'The files are ready.', done: true },
  ], tools: [{ name: 'browser_screenshot', state: 'done', after: 1, args: { filename: protocol } }] };
  const terminal = await project.capture({ row, previous: recorded, journal: { ...receipt, startedAt }, verifiedTurn: true, snapshot });
  assert.deepEqual(terminal.items.filter(file => file.metadata.primary).map(file => file.metadata.relative), [illustration]);
  assert.deepEqual(terminal.items.filter(file => file.metadata.processEvidence).map(file => file.metadata.relative).sort(),
    names.filter(name => name !== illustration).sort());
  assert.equal(terminal.items.find(file => file.metadata.relative === illustration).source.turnId, 'current-turn');
});

test('old Pi scratch allocations recover shell-generated files only with the original local ref and terminal archive window', async t => {
  const f = fixture(t), id = 'pi-generated', archive = path.join(f.workRoot, 'pi-agent', 'sessions', id + '.jsonl');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  const window = completedRunWindow(t, [f.write('report.pdf', '%PDF-1.4')]);
  const start = new Date(window.start).toISOString();
  const end = new Date(window.end).toISOString();
  const entries = [
    { type: 'session', id, cwd: f.cwd, timestamp: start },
    { type: 'message', message: { role: 'user', content: 'make a PDF' }, timestamp: start },
    { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'completed' }] }, timestamp: end },
  ];
  fs.writeFileSync(archive, entries.map(e => JSON.stringify(e)).join('\n'));
  const row = { id, ref: f.taskId, cwd: f.cwd, adapterId: 'pi' };
  const app = { getPath: () => f.workRoot }, session = { historyEntry: async () => ({ ok: true, entry: { ...row, path: archive } }) };
  async function recover(candidate) {
    const result = await native.read({ app, row: candidate, session, guard() {} });
    return project.capture({ row: candidate, workRoot: f.workRoot, workspace: result.localWorkspace });
  }
  const saved = await recover(row);
  assert.deepEqual(saved.items.map(item => item.metadata.relative), ['report.pdf']);
  assert.equal(await recover({ ...row, ref: 'different' }), null);
  entries.push({ type: 'message', message: { role: 'user', content: 'continue' } });
  fs.writeFileSync(archive, entries.map(e => JSON.stringify(e)).join('\n'));
  assert.equal(await recover(row), null);
});

for (const adapterId of ['pi', 'opencode']) test(adapterId + ': a verified legacy allocation archives new evidence without adopting old temporary images', async t => {
  let store;
  const f = fixture(t, () => store?.close()), app = { getPath: () => f.workRoot };
  const bindings = require('../main/conversation/workspace-binding.cjs'), journal = require('../main/conversation/file-change-journal');
  const id = adapterId === 'pi' ? 'legacy-pi' : require('../main/agent-runtime/runner-adapter').runnerRefForDispatch('chat:' + f.taskId + ':' + adapterId);
  const row = { id, adapterId, cwd: f.cwd, ref: f.taskId };
  store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  store.register([row]);
  const initial = bindings.write(app, id, bindings.capture(f.cwd), null);
  if (process.platform === 'darwin' && adapterId === 'pi') {
    const dir = path.join(f.workRoot, 'conversation-workspaces'), file = path.join(dir, fs.readdirSync(dir)[0]);
    const [dev, ino, birth] = initial.identity.split(':');
    fs.writeFileSync(file, JSON.stringify({ ...initial, identity: [BigInt(dev) + 1n, ino, birth].join(':') }));
  }
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4kMIAAAOcAVU8rex0AAAAAElFTkSuQmCC', 'base64');
  f.write('index.html', '<title>Legacy page</title>');
  f.write('.soduwork/tmp/screen.png', png);
  const start = Date.now() - 2000, end = start + 4000;
  const userAt = end - 500;
  t.mock.method(Date, 'now', () => end + 1000);
  const archive = path.join(f.workRoot, 'pi-agent', 'sessions', 'legacy.jsonl');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, [
      { type: 'session', id, cwd: f.cwd, timestamp: new Date(start) },
      { type: 'message', message: { role: 'user', content: 'Build a page' }, timestamp: new Date(userAt) },
      { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Ready' }] }, timestamp: new Date(end) },
  ].map(line => JSON.stringify(line)).join('\n'));
  const session = { historyEntry: async () => ({ ok: true, entry: { ...row, path: archive } }) };
  const runtime = { rpc: async () => ({ ok: true, data: { ref: id, taskId: f.taskId, workDir: f.cwd, seq: 2,
    status: 'done', firstStarted: start / 1000, ended: end / 1000, items: [
      { seq: 1, kind: 'user', text: 'Build a page', at: new Date(userAt).toISOString() }, { seq: 2, kind: 'say', text: 'Ready' }] } }) };
  const history = require('../main/conversation/device-history.cjs').create({ app, session, store, runtime, workRoot: () => f.workRoot,
    resolve: async () => ({ ...store.get(id), ref: f.taskId }), register: rows => store.register(rows),
    guard: () => () => {}, allowsArtifacts: () => true });
  const original = await native.read({ app, row, session, runtime, guard() {} });
  assert.ok(original.localWorkspace.firstTurnAt);
  if (adapterId === 'opencode') {
    const second = Math.floor(userAt / 1000) * 1000;
    for (const [first, latest, expected] of [
      [second + 400, second + 500, second + 400],
      [second + 400, second + 400, second],
      [second - 50, second + 500, second],
    ]) {
      const rounded = { rpc: async () => {
        const reply = await runtime.rpc();
        Object.assign(reply.data, { firstStarted: first / 1000, started: latest / 1000 });
        reply.data.items[0].at = new Date(second).toISOString().replace('.000Z', 'Z');
        return reply;
      } };
      const result = await native.read({ app, row, session, runtime: rounded, guard() {} });
      assert.equal(result.localWorkspace.firstTurnAt, expected);
    }
  }
  bindings.recoverScratch(app, row, f.workRoot, { ...original.localWorkspace, firstTurnAt: start }, adapterId);
  assert.equal(bindings.read(app, id).scratchRef, undefined, 'A binding observed after the first turn cannot attest to the allocation');
  const foreign = { ...row, id: id + '-other' };
  bindings.write(app, foreign.id, bindings.capture(f.cwd), null);
  bindings.recoverScratch(app, foreign, f.workRoot, original.localWorkspace, adapterId);
  if (adapterId === 'opencode') bindings.recoverScratch(app, foreign, f.workRoot, { ...original.localWorkspace, id: foreign.id }, adapterId);
  assert.equal(bindings.read(app, foreign.id).scratchRef, undefined);
  await history.refresh(id);
  const opts = { scratchWorkRoot: f.workRoot, workspaceBinding: bindings.read(app, id) };
  assert.equal(opts.workspaceBinding.scratchRef, f.taskId);
  assert.equal(opts.workspaceBinding.identity, initial.identity);
  const before = await journal.snapshot(f.cwd, opts), shot = '.soduwork/evidence/screen.png';
  f.write(shot, png);
  const proof = journal.compare(before, await journal.snapshot(f.cwd, opts), { turnId: 'new-turn' });
  await history.captureTurn(id, { ref: 'chat-resumed-4321', journal: proof,
    snapshot: { messages: [{ role: 'user', text: 'Show a new screenshot', submissionId: proof.turnId }] } });
  const saved = store.deviceHistory(id).localArtifactHistory.archive;
  assert.deepEqual(saved.files.map(file => file.relative).sort(), [shot, 'index.html']);
  assert.equal(saved.versions.find(file => file.relative === shot)?.turnId, proof.turnId);
});

test('first open migrates a legacy Pi write from the native archive and previews its verified bytes', async t => {
  let history;
  const f = fixture(t, () => history?.close()), app = { getPath: () => f.workRoot };
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const id = 'old-pi', archive = path.join(f.workRoot, 'pi-agent', 'sessions', id + '.jsonl');
  const html = '<link rel="stylesheet" href="site.css">', css = 'body{}';
  const entries = [{ type: 'session', id, cwd: f.cwd }, { type: 'message', message: { role: 'user', content: 'make a website' } }];
  const push = message => entries.push({ type: 'message', message });
  function write(target, content, result = {}) {
    const callId = 'call-' + entries.length;
    push({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: callId, name: 'write', arguments: { path: target, content } }] });
    push({ role: 'toolResult', toolCallId: callId, toolName: 'write', isError: false, content: [], ...result });
  }
  f.write('index.html', html); write('@index.html', html);
  f.write('site.css', css); write(path.join(f.cwd, 'site.css'), css);
  f.write('changed.md', 'new'); write('changed.md', 'old');
  f.write('failed.md', 'failed'); write('failed.md', 'failed', { isError: true });
  f.write('cancelled.md', 'cancelled'); write('cancelled.md', 'cancelled', { details: { soduWorkAccessChange: { state: 'cancelled' } } });
  const unrelated = f.write('other.md', 'other');
  fs.symlinkSync(unrelated, path.join(f.cwd, 'linked.md')); write('linked.md', 'other');
  write('../' + f.taskId + '/other.md', 'other');
  const published = '会话成果/' + crypto.randomUUID() + '/sibling.md';
  f.write(published, 'sibling'); write(published, 'sibling');
  push({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'index.html is ready. other.md' }] });
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, entries.map(e => JSON.stringify(e)).join('\n'));
  const row = { id, cwd: f.cwd, adapterId: 'pi', path: archive, count: entries.length - 1,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(identity), creator: { account: 'one', hub: identity.hub } };
  let currentIdentity = identity, duringNativeRead;
  const session = { historyEntry: async () => {
    await duringNativeRead?.();
    return { ok: true, entry: row };
  }, archivedConversation: async () => null, findBySessionId: () => null };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  history = require('../main/conversation/shared-history.cjs').create({ app, session, store, identityOf: () => currentIdentity, workRoot: () => f.workRoot });
  const [registered] = await history.register([row]);
  const { snapshot, coverage, localJournal } = await native.read({ app, session, row, guard() {} });
  assert.deepEqual(localJournal.files.find(change => change.path === 'index.html').piTurn,
    { turnId: 'pi-history:old-pi:1', userMessageIndex: 0 });
  delete coverage.sources[0].artifactEvidenceVersion;
  const guard = { expectedRevision: registered.replicaRevision, expectedCatalogRevision: registered.revision };
  await store.saveDeviceHistory(id, { snapshot, coverage }, guard);
  await store.saveConversationTranscript(id, snapshot.messages, guard);
  const view = await history.open(id, { historyPreview: true });
  const index = await runtime.snapshotAsync(view);
  assert.deepEqual(index.items.map(i => i.relative), ['index.html']);
  // The recovered backup still opens after the original directory is gone.
  fs.rmSync(f.cwd, { recursive: true });
  const opened = await runtime.preview(view, view.ref, index.items[0].artifactId);
  try {
    assert.equal(opened.ok, true);
    assert.equal(await (await fetch(opened.url)).text(), html);
    assert.equal(await (await fetch(new URL('site.css', opened.url))).text(), css);
    assert.equal((await fetch(new URL('other.md', opened.url))).status, 404);
    await t.test('rechecks catalog ownership changed during a native lookup before serving bytes', async () => {
      duringNativeRead = async () => {
        duringNativeRead = null;
        await history.register([{ ...row, historyProtection: 'account' }]);
      };
      const denied = await fetch(opened.url);
      assert.equal(denied.status, 404);
      assert.equal((await denied.text()).includes(html), false);
      assert.equal((await fetch(opened.url)).status, 404);
      await history.register([{ ...row, historyProtection: null }]);
      assert.equal(await (await fetch(opened.url)).text(), html);
    });
    await t.test('switching accounts during a native lookup invalidates the original preview', async () => {
      duringNativeRead = () => {
        duringNativeRead = null;
        currentIdentity = require('./helpers/platform-session-fixture.cjs').identity('two');
      };
      assert.equal((await fetch(opened.url)).status, 404);
      currentIdentity = identity;
      assert.equal((await fetch(opened.url)).status, 404);
    });
  } finally { runtime.closeRef(view.ref); await view.close(); }
});

test('retired Pi writes retain their original turn and bytes beside a newer same-name archive', async t => {
  let history;
  const f = fixture(t, () => history?.close()), app = { getPath: () => f.workRoot };
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const segments = require('../main/conversation/runtime-segments');
  const id = crypto.randomUUID(), next = crypto.randomUUID(), currentRoot = path.join(f.workRoot, 'temp', 'chat-abcdef-9876');
  const nativeDir = path.join(f.workRoot, 'pi-agent', 'sessions');
  fs.mkdirSync(nativeDir, { recursive: true }); fs.mkdirSync(currentRoot);
  function save(id, cwd, messages) {
    const file = path.join(nativeDir, id + '.jsonl');
    const entries = [{ type: 'session', id, cwd }, ...messages.map((message, i) => ({ type: 'message', id: 'm' + i, message }))];
    fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n'));
    return { id, cwd, adapterId: 'pi', path: file };
  }
  const ask = text => ({ role: 'user', content: text });
  const reply = text => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] });
  function write(callId, file, content) {
    return [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'write', arguments: { path: file, content } }] },
      { role: 'toolResult', toolCallId: callId, toolName: 'write', isError: false, content: [] }];
  }
  f.write('index.html', 'original'); f.write('notes.md', 'first');
  fs.writeFileSync(path.join(currentRoot, 'index.html'), 'latest');
  const old = save(id, f.cwd, [ask('create notes'), ...write('call', 'notes.md', 'first'), reply('done'),
    { ...ask('make a website'), submissionId: 'old-website' }, ...write('call', 'index.html', 'original'), reply('done')]);
  const active = save(next, currentRoot, [ask('continue'), reply('latest')]);
  let reads = 0, restriction;
  const session = { historyEntry: async (_, wanted) => {
    if (wanted === id) reads++;
    const row = wanted === id ? old : active;
    return fs.existsSync(row.path) ? { ok: true, entry: { ...row, ...(wanted === id ? restriction : {}) } } : { ok: false, notFound: true };
  }, findBySessionId: () => null };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  history = require('../main/conversation/shared-history.cjs').create({ app, session, store, identityOf: () => identity, workRoot: () => f.workRoot });
  const { snapshot, localJournal } = await native.read({ app, session, row: old, guard() {} });
  const websiteIndex = snapshot.messages.findIndex(m => m.submissionId === 'old-website');
  assert.ok(websiteIndex > 1);
  assert.deepEqual(localJournal.files.map(change => change.piTurn),
    [{ turnId: 'pi-history:' + id + ':m0', userMessageIndex: 0 }, { turnId: 'old-website', userMessageIndex: websiteIndex }]);
  const record = { version: 1, id, originAdapter: 'pi', segments: [], prefix: snapshot, deviceHistoryComplete: true,
    active: { sessionId: next, adapterId: 'pi', ref: path.basename(currentRoot) }, cwd: currentRoot, owner: segments.scope(identity) };
  await segments.save(app, record);
  const row = { ...old, cwd: currentRoot, ref: path.basename(currentRoot), workOwner: record.owner, creator: { account: 'one', hub: identity.hub } };
  const [registered] = await history.register([row]);
  const body = await native.read({ app, session, row, guard() {} });
  const journal = { cwd: currentRoot, turnId: 'new-website', userMessageIndex: snapshot.messages.length, files: [
    { action: 'created', path: 'index.html', after: { path: 'index.html', exists: true, size: 6,
      hash: crypto.createHash('sha256').update('latest').digest('hex') } }] };
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  const collected = await project.capture({ row, journal, verifiedTurn: true });
  const prior = await archive.preserve(f.workRoot, id, collected, null, () => {});
  await store.saveDeviceHistory(id, { ...body, localArtifactHistory: prior }, { expectedRevision: registered.replicaRevision });
  fs.renameSync(old.path, old.path + '.gone');
  const missing = await history.prepareContinuation(id, { refresh: true });
  assert.equal(missing.artifactHistory.archive.generation, prior.archive.generation);
  fs.renameSync(old.path + '.gone', old.path);
  restriction = { historyProtection: 'account' };
  await assert.rejects(native.originalPiJournal({ app, session, row, record, guard: entry => {
    if (entry?.historyProtection) throw Object.assign(Error('restricted original'), { historyAccessFailure: true });
  } }), /restricted original/);
  restriction = null;
  const diverged = structuredClone(record);
  diverged.prefix.tools.find(tool => tool.name === 'write').args.content = 'a different receipt';
  assert.equal(await native.originalPiJournal({ app, session, row, record: diverged, guard() {} }), null);
  const restored = await history.prepareContinuation(id, { refresh: true });
  assert.equal(restored.artifactHistory.archive.generation, prior.archive.generation);
  const versions = restored.artifactHistory.archive.versions;
  for (const [turn, content] of [['old-website', 'original'], ['new-website', 'latest']]) {
    const version = versions.find(item => item.turnId === turn && item.relative === 'index.html');
    assert.ok(version);
    const directory = archive.location(f.workRoot, id, { version: 1, generation: version.generation });
    assert.equal(fs.readFileSync(path.join(directory, version.relative), 'utf8'), content);
  }
  const after = reads;
  await history.prepareContinuation(id, { refresh: true });
  assert.equal(reads, after);
});

test('explicit workspaces require a matching local change receipt or a retained file version', async t => {
  const f = fixture(t), name = 'report.md', target = f.write(name, 'completed result');
  f.write('notes.md', 'unrelated');
  const bytes = fs.readFileSync(target), digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const journal = { cwd: f.cwd, turnId: 'one', files: [{ path: name, action: 'created',
    after: { path: name, exists: true, hash: digest, size: bytes.length } }] };
  const index = await project.capture({ ...f, journal });
  assert.deepEqual(index.items.map(item => item.metadata.relative), [name]);
  const directorySpelling = await project.capture({ ...f, journal: { ...journal, cwd: f.cwd + path.sep } });
  assert.deepEqual(directorySpelling.items, index.items);
  const kept = await project.capture({ ...f, retained: index });
  assert.equal(kept.items.length, 1);
  const alias = path.join(f.workRoot, 'linked-temp');
  fs.symlinkSync(path.dirname(f.cwd), alias, 'junction');
  assert.equal(await project.capture({ ...f, journal: { ...journal, cwd: path.join(alias, f.taskId) } }), null);
  assert.equal(await project.capture({ ...f, journal: { ...journal, cwd: f.workRoot } }), null);
  assert.equal(await project.capture({ ...f, journal: { ...journal, truncated: true } }), null);
  const previousStat = fs.statSync(target);
  f.write(name, 'different result');
  assert.equal(await project.capture({ ...f, journal }), null);
  // Equal-length writes can share a timestamp on Windows. Explicitly change
  // the version stamp for the retained-file check after rejecting the old hash.
  fs.utimesSync(target, previousStat.atime, new Date(previousStat.mtimeMs + 2000));
  assert.deepEqual(project.view(f.cwd, kept, () => {}).snapshot().items, []);
  const nextBytes = fs.readFileSync(target);
  const next = await project.capture({ ...f, journal: { ...journal, turnId: 'two', files: [{ ...journal.files[0],
    after: { ...journal.files[0].after, size: nextBytes.length, hash: crypto.createHash('sha256').update(nextBytes).digest('hex') } }] } });
  const updated = await project.capture({ ...f, previous: index, retained: next });
  assert.equal(project.view(f.cwd, updated, () => {}).snapshot().items.length, 1);
});

test('selected transfer outputs larger than a workspace journal entry receive a fresh local file receipt', async t => {
  const f = fixture(t), name = 'large.pdf', target = f.write(name, '');
  const block = Buffer.alloc(1024 * 1024), size = 32 * block.length + 1;
  fs.truncateSync(target, size);
  const hash = crypto.createHash('sha256');
  for (let i = 0; i < 32; i++) hash.update(block);
  const journal = { cwd: f.cwd, turnId: 'peer-transfer', files: [{ path: name, action: 'created',
    after: { path: name, exists: true, hash: hash.update(block.subarray(0, 1)).digest('hex'), size } }] };
  assert.equal(await project.capture({ ...f, journal }), null);
  const received = await project.capture({ ...f, journal, verifiedTransfer: true });
  assert.deepEqual(received.items.map(item => item.metadata.relative), [name]);
  journal.files[0].after.hash = 'a'.repeat(64);
  assert.equal(await project.capture({ ...f, journal, verifiedTransfer: true }), null);
});

test('history publishes independent files while a single package inspection is pending', async t => {
  const f = fixture(t), handlers = new Map(), ref = 'history-gallery';
  const plugin = 'app/soduwork-plugin-draft.json';
  const files = ['report.md', 'report.html', '.soduwork/evidence/shot.png', plugin, 'app/ui/index.html'];
  const journal = { cwd: f.cwd, turnId: 'finished', files: files.map(name => {
    const bytes = Buffer.from(name === plugin ? '{}' : 'fixture');
    f.write(name, bytes);
    return { path: name, action: 'created', after: { path: name, exists: true, size: bytes.length,
      hash: crypto.createHash('sha256').update(bytes).digest('hex') } };
  }) };
  const saved = await project.capture({ ...f, journal });
  let release, inspections = 0, deny = false;
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(release);
  const worker = require('../main/app-resource-cache.cjs');
  const request = worker.request;
  t.mock.method(worker, 'request', async input => {
    if (input.action === 'history-package-cards') { inspections++; await blocked; }
    return request(input);
  });
  const handle = { historyArtifacts: project.view(f.cwd, saved, () => { if (deny) throw Error('expired'); }) };
  require('../main/pi-session/artifact-ipc').install({ app: { getPath: () => f.workRoot },
    BrowserWindow: {}, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    session: new Map([[ref, handle]]), workDir: () => f.workRoot });
  const list = historyFirst => handlers.get('pi-session-outputs')({}, ref, { replyFiles: true, historyFirst });
  const first = await Promise.race([list(true), delay(1500, null, { ref: false })]);
  assert.equal(first?.pendingPackages, true, first?.reason || 'gallery waited for the package worker');
  assert.deepEqual(first.artifacts.map(file => file.relative).sort(), files.slice(0, 3).sort());
  assert.ok(first.deliverables.every(file => !file.relative.startsWith('app/')));
  const complete = list(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inspections, 1);
  release();
  const final = await complete;
  assert.equal(final.ok, true, final.reason);
  assert.equal(final.artifacts.find(file => file.relative === plugin)?.pluginValidation?.state, 'invalid');
  assert.equal((await list(true)).pendingPackages, undefined);
  assert.equal(inspections, 1);
  deny = true;
  assert.equal((await list(true)).ok, false);
});

test('device history restores the installed checksum of a generated app on its card', async t => {
  const f = fixture(t), personal = require('../main/personal-plugins');
  const body = { template: 'app', key: 'gallery', name: 'Gallery', description: 'View images',
    instructions: 'Open the gallery.', version: '1.0.0',
    ui: { contributions: [{ id: 'main', title: 'Gallery', slot: 'workspace.navigation',
      source: { type: 'package', entry: 'ui/index.html' } }] },
    resources: [{ path: 'ui/index.html', kind: 'ui', encoding: 'utf8', content: '<p>Gallery</p>' }] };
  const relative = 'soduwork-plugin-draft.json', bytes = Buffer.from(JSON.stringify(body));
  f.write(relative, bytes);
  const files = [{ path: relative, action: 'created', after: { path: relative, exists: true, size: bytes.length,
    hash: crypto.createHash('sha256').update(bytes).digest('hex') } }];
  const saved = await project.capture({ ...f, journal: { cwd: f.cwd, turnId: 'finished', files } });
  const installed = personal.create({ getPath: () => f.workRoot }, body).plugin;
  const view = project.view(f.cwd, saved, () => {});
  const card = runtime.decorate('preview', await view.snapshotAsync()).find(row => row.pluginDraft);
  assert.equal(card.pluginValidation.state, 'ready');
  assert.equal(card.pluginValidation.checksum, installed.checksum);
});

test('legacy receipts restore only the current verified skill revision as an installable card', async t => {
  const f = fixture(t);
  const bytes = require('../main/conversation/zip-archive').createEntriesSync([{ name: 'SKILL.md',
    bytes: Buffer.from('---\nname: history-example\ndescription: Local test skill\n---\n# Example\n') }]);
  const files = [];
  for (const [relative, content] of [['v1/demo.skill', bytes], ['v2/demo.skill', bytes],
    ['delivery/portable.zip', bytes], ['delivery/invalid.skill', Buffer.from('invalid')]]) {
    const target = f.write(relative, content);
    fs.utimesSync(target, 1000 + files.length, 1000 + files.length);
    files.push({ path: relative, action: 'created', after: { path: relative, exists: true, size: content.length,
      hash: crypto.createHash('sha256').update(content).digest('hex') } });
  }
  f.write('unrelated.skill', bytes);
  const saved = await project.capture({ ...f, journal: { cwd: f.cwd, turnId: 'finished', files } });
  assert.ok(saved.items.every(record => !record.metadata.pluginDraft));
  const view = project.view(f.cwd, saved, () => {});
  const results = runtime.decorate('preview', await view.snapshotAsync());
  const current = results.find(item => item.relative === 'v2/demo.skill');
  assert.equal(current.pluginName, 'history-example');
  assert.equal(current.pluginInstallable, true);
  assert.equal(current.pluginIdentity, 'skill:history-example');
  const store = require('../main/conversation/personal-skills.cjs').create({
    app: { getPath: () => f.workRoot }, identity: require('./helpers/platform-session-fixture.cjs').identity(),
  });
  const reviewed = store.preflight(bytes, 'demo.skill').skill;
  assert.equal(current.pluginValidation.checksum, reviewed.checksum);
  assert.equal(results.find(item => item.relative === 'v1/demo.skill').pluginSuperseded, true);
  assert.equal(results.find(item => item.relative.endsWith('.zip')).pluginDraft, undefined);
  assert.equal(results.find(item => item.relative.endsWith('invalid.skill')).pluginValidation.state, 'invalid');
  assert.equal(results.some(item => item.relative === 'unrelated.skill'), false);
  const resumed = { cwd: f.cwd, sessionId: 'resumed', outputSnapshot: () => ({ files: [] }),
    artifactHistory: require('../main/conversation/runtime-artifacts.cjs').forContinuation(f.cwd, saved) };
  const active = (await runtime.snapshotAsync(resumed)).items.filter(item => item.path === path.join(f.cwd, current.relative));
  assert.equal(active.length, 1);
  assert.equal(active[0].artifactId, current.artifactId);
  assert.equal(active[0].pluginValidation?.state, 'ready');
  assert.equal(active[0].pluginValidation.checksum, reviewed.checksum);
  f.write('v2/demo.skill', bytes);
  assert.ok(!(await view.snapshotAsync()).items.some(item => item.relative === 'v2/demo.skill'));
});

test('an opened skill card authorizes its displayed package after another message, and rejects a replaced package', async t => {
  let history;
  const f = fixture(t, () => history?.close()), app = { getPath: () => f.workRoot };
  const actor = require('./helpers/platform-session-fixture.cjs').identity();
  const pathName = path.join(f.workRoot, 'pi-agent', 'sessions', 'skill.jsonl');
  fs.mkdirSync(path.dirname(pathName), { recursive: true });
  fs.writeFileSync(pathName, [
    { type: 'session', id: 'skill', cwd: f.cwd },
    { type: 'message', message: { role: 'user', content: 'Create a skill' } },
    { type: 'message', message: { role: 'assistant', content: 'Created demo.skill' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const row = { id: 'skill', adapterId: 'pi', cwd: f.cwd, path: pathName, count: 2,
    creator: { account: 'one', hub: actor.hub } };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  history = require('../main/conversation/shared-history.cjs').create({ app, store, identityOf: () => actor,
    workRoot: () => f.workRoot, session: { findBySessionId: () => null,
      historyEntry: async () => ({ ok: true, entry: row }), archivedConversation: async () => null } });
  const bytes = require('../main/conversation/zip-archive').createEntriesSync([{ name: 'SKILL.md',
    bytes: Buffer.from('---\nname: history-example\ndescription: Local test skill\n---\n# Example\n') }]);
  f.write('demo.skill', bytes);
  await history.register([row]);
  await history.backfill(row.id, { journal: { cwd: f.cwd, turnId: 'one', files: [{ path: 'demo.skill', action: 'created',
    after: { path: 'demo.skill', exists: true, size: bytes.length, hash: crypto.createHash('sha256').update(bytes).digest('hex') } }] } });
  const view = await history.open(row.id, { historyPreview: true });
  const early = await runtime.viewSnapshotAsync(view, { historyFirst: true });
  assert.equal(early.pendingPackages, true, 'the opened preview forwards the first-paint request');
  assert.ok(!early.items.some(item => item.pluginDraft), 'no install action before inspection');
  const card = (await runtime.snapshotAsync(view)).items.find(item => item.pluginDraft);
  assert.ok(card, 'A verified skill has an install action');
  const { digest, savedAt, ...original } = await store.deviceHistory(row.id);
  const index = await store.get(row.id);
  const updated = { ...original, snapshot: { ...original.snapshot, messages: [...original.snapshot.messages,
    { role: 'user', text: 'A separate question' }] } };
  assert.equal((await store.saveDeviceHistory(row.id, updated, { expectedRevision: index.replicaRevision, expectedHistoryDigest: digest })).ok, true);
  const drafts = require('../main/pi-session/plugin-draft');
  assert.equal((await drafts.readSessionAsync(view, card.artifactId, app, () => actor, 'old-rendered-card')).ok, false);
  const installed = await drafts.readSessionAsync(view, card.artifactId, app, () => actor, card.pluginRevision);
  assert.equal(installed.ok, true, installed.reason);
  assert.equal(installed.kind, 'skill');
  const replacement = require('../main/conversation/zip-archive').createEntriesSync([{ name: 'SKILL.md',
    bytes: Buffer.from('---\nname: history-example\ndescription: Changed example\n---\n# Replacement\n') }]);
  f.write('demo.skill', replacement);
  await history.backfill(row.id, { journal: { cwd: f.cwd, turnId: 'two', files: [{ path: 'demo.skill', action: 'modified',
    after: { path: 'demo.skill', exists: true, size: replacement.length,
      hash: crypto.createHash('sha256').update(replacement).digest('hex') } }] } });
  assert.equal((await drafts.readSessionAsync(view, card.artifactId, app, () => actor)).ok, false);
  await store.saveDeviceHistory(row.id, { ...updated, localArtifactHistory: { ...updated.localArtifactHistory, items: [] } },
    { expectedRevision: index.replicaRevision });
  const removed = await drafts.readSessionAsync(view, card.artifactId, app, () => actor);
  assert.equal(removed.ok, false);
  await view.close();
});
test('SQLite history opened by a second local account keeps verified outputs after native cleanup', async t => {
  let history;
  const f = fixture(t, () => history?.close()), app = { getPath: () => f.workRoot }, { identity } = require('./helpers/platform-session-fixture.cjs');
  const a = identity(), b = identity('two'); let current = a;
  const archive = path.join(f.workRoot, 'pi-agent', 'sessions', 'one.jsonl');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, [
    { type: 'session', id: 'one', cwd: f.cwd },
    { type: 'message', message: { role: 'user', content: 'Synthetic task' } },
    { type: 'message', message: { role: 'assistant', content: 'Synthetic answer' } },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  const row = { id: 'one', adapterId: 'pi', path: archive, cwd: f.cwd, count: 2,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(a), creator: { account: 'one', hub: a.hub } };
  const session = { historyEntry: async () => fs.existsSync(archive) ? { ok: true, entry: row } : { ok: false, notFound: true },
    archivedConversation: async () => null, findBySessionId: () => null };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot, 'history.sqlite'));
  history = require('../main/conversation/shared-history.cjs').create({ app, session, store, identityOf: () => current });
  await history.register([row]);
  const target = f.write('report.md', 'result'), name = path.basename(target), bytes = fs.readFileSync(target);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  await history.backfill(row.id, { journal: { cwd: f.cwd, turnId: 'one', files: [{ path: name, action: 'created',
    after: { path: name, exists: true, size: bytes.length, hash: digest } }] } });
  const local = (await store.deviceHistory(row.id)).localArtifactHistory;
  assert.equal(local.items.length, 1);
  assert.equal(local.archive.files.length, 1);
  assert.equal(JSON.stringify(await history.exportPortable(row.id)).includes('localArtifactHistory'), false);
  // Simulate an upgrade from a receipts-only replica after native history cleanup.
  const stored = await store.deviceHistory(row.id), catalog = await store.get(row.id);
  const { archive: formerArchive, ...legacy } = stored.localArtifactHistory;
  const { digest: formerDigest, savedAt, ...prior } = stored;
  await store.saveDeviceHistory(row.id, { ...prior, localArtifactHistory: legacy }, {
    expectedRevision: catalog.replicaRevision, expectedHistoryDigest: formerDigest });
  await require('../main/conversation/device-artifact-archive.cjs').discard(f.workRoot, row.id, formerArchive.generation);
  fs.unlinkSync(archive); current = b;
  await history.projectRows([]);
  const deadline = Date.now() + 5000;
  while (!(await store.deviceHistory(row.id)).localArtifactHistory.archive && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok((await store.deviceHistory(row.id)).localArtifactHistory.archive, 'Opening the history list upgrades old receipts');
  fs.rmSync(f.cwd, { recursive: true });
  const view = await history.open(row.id, { historyPreview: true, allowContinuation: true });
  assert.equal(view.cwd, undefined);
  const index = await runtime.snapshotAsync(view), id = index.items[0].artifactId;
  assert.equal((await runtime.action(view, view.ref, id, 'read', {})).text, 'result');
  const recovery = await history.prepareContinuation(row.id);
  assert.equal(recovery.artifactHistory.items[0].metadata.relative, name);
  // A continued segment may have a fresh workspace after the original was cleaned.
  const nextCwd = path.join(f.workRoot, 'new-workspace');
  fs.mkdirSync(nextCwd);
  const currentFile = path.join(nextCwd, 'new.txt');
  fs.writeFileSync(currentFile, 'new result');
  const live = { cwd: nextCwd, outputs: () => [{ path: currentFile, name: 'new.txt', size: 10, at: Date.now() }] };
  history.bindContinuationArtifacts(live, recovery, () => {});
  const display = await runtime.viewSnapshotAsync(live);
  const old = display.items.find(item => item.artifactId === id);
  assert.equal(old.relative, name);
  assert.equal(old.primary, false);
  assert.equal(old.changedInTurn, false);
  assert.equal(runtime.decorate('active', { items: [old] })[0].archivedReadOnly, true);
  assert.equal(display.delivery.items.some(item => item.artifactId === id), false);
  assert.equal(display.got.files.some(item => item.path === old.path), false);
  assert.equal((await runtime.snapshotAsync(live)).items.some(item => item.artifactId === id), false);
  assert.equal((await runtime.action(live, 'active', id, 'read', {})).text, 'result');
  assert.equal((await runtime.action(live, 'active', id, 'share', {})).ok, false);
  assert.equal((await runtime.action(live, 'active', id, 'reveal', {})).ok, false);
  assert.equal((await runtime.resolveAsync(live, id)).ok, false);
  const newFile = display.items.find(item => item.relative === 'new.txt');
  assert.equal((await runtime.action(live, 'active', newFile.artifactId, 'read', {})).text, 'new result');
  const colliding = path.join(nextCwd, name);
  fs.writeFileSync(colliding, 'later');
  live.outputs = () => [{ path: colliding, name, size: 5, at: Date.now() }];
  assert.equal((await runtime.viewSnapshotAsync(live)).items.filter(item => item.artifactId === id).length, 1);
  assert.equal((await runtime.action(live, 'active', id, 'read', {})).text, 'later');
  live.outputs = () => [];
  assert.equal((await history.open(row.id)).historyArtifacts, undefined);
  current = a;
  await assert.rejects(runtime.action(live, 'active', id, 'read', {}), /账号|会话/);
  await assert.rejects(runtime.action(view, view.ref, id, 'read', {}), /账号|会话/);
  const next = await history.open(row.id, { historyPreview: true });
  assert.equal((await runtime.snapshotAsync(next)).items.length, 1);
  const saved = await store.deviceHistory(row.id), latest = await store.get(row.id);
  const { digest: unchangedDigest, savedAt: checkpoint, ...unchangedArtifacts } = saved;
  assert.equal((await store.saveDeviceHistory(row.id, { ...unchangedArtifacts,
    snapshot: { ...saved.snapshot, messages: [...saved.snapshot.messages, { role: 'user', text: 'Unrelated follow-up' }] } },
    { expectedRevision: latest.replicaRevision, expectedHistoryDigest: unchangedDigest })).ok, true);
  assert.equal((await runtime.action(next, next.ref, id, 'read', {})).text, 'result');
  await store.saveDeviceHistory(row.id, { snapshot: saved.snapshot, coverage: saved.coverage, historyProtection: 'account' },
    { expectedRevision: latest.replicaRevision });
  await assert.rejects(runtime.snapshotAsync(next), /版本|归属/);
});

test('an older file inventory can add a package and its private resource receipts from the original journal', async t => {
  const f = fixture(t);
  const archive = 'export/example.soduwork-plugin', script = 'author/scripts/check.py';
  const files = [archive, script, 'report.md'].map(relative => {
    const bytes = Buffer.from('Synthetic fixture');
    f.write(relative, bytes);
    return { path: relative, action: 'created', after: { exists: true, path: relative, size: bytes.length,
      hash: crypto.createHash('sha256').update(bytes).digest('hex') } };
  });
  const journal = { cwd: f.cwd, turnId: 'done', files };
  const old = await project.capture({ ...f, journal: { ...journal, files: files.slice(2) } });
  delete old.packageRecordedUntil;
  delete old.packageTurnId;
  const unchanged = await project.capture({ ...f, previous: old });
  assert.deepEqual(unchanged.items.map(row => row.metadata.relative), ['report.md']);
  const updated = await project.capture({ ...f, previous: unchanged, journal });
  assert.ok(updated.items.some(row => row.metadata.relative === archive));
  assert.ok(updated.resources.some(row => row.metadata.relative === script));
  const reader = project.view(f.cwd, updated, () => {});
  assert.equal(reader.verify(path.join(f.cwd, script)), false);
  assert.equal(reader.snapshot().items.some(item => item.relative === script), false);
});

function archiveSetup(t) {
  const f = fixture(t), storage = require('../main/conversation/device-artifact-archive.cjs');
  const fileStamp = require('../main/conversation/runtime-artifacts.cjs').stamp;
  const row = (relative, content) => {
    const target = f.write(relative, content), stat = fs.lstatSync(target, { bigint: true });
    return { metadata: { relative, size: Number(stat.size) }, stamp: fileStamp(stat) };
  };
  const save = (items, previous, guard = () => {}) => storage.preserve(f.workRoot, f.row.id,
    { root: f.cwd, items, resources: [] }, previous, guard);
  const root = history => storage.projection(f.workRoot, f.row.id, history).root;
  return { ...f, row, save, root, storage };
}

for (const change of ['final timestamp', 'replaced file', 'modified bytes']) {
  test('archive verifies the closed writer after ' + change, async t => {
    const f = archiveSetup(t), row = f.row('result.txt', 'original');
    const promises = require('node:fs/promises'), open = promises.open.bind(promises);
    t.mock.method(promises, 'open', async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (flags !== 'wx' || path.basename(file) !== 'result.txt') return handle;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        if (change === 'replaced file') {
          await promises.rename(file, file + '.old');
          await promises.writeFile(file, 'original');
        }
        if (change === 'modified bytes') await promises.writeFile(file, 'tampered');
        // Windows can finalize the last-write timestamp when the writer closes.
        await promises.utimes(file, 1000, 1000);
      };
      return handle;
    });
    if (change !== 'final timestamp') {
      await assert.rejects(f.save([row]), /Artifact archive file changed/);
      return;
    }
    const history = await f.save([row]);
    const archived = history.archive.files[0], root = f.root(history);
    assert.equal((await f.storage.readVersion(root, archived.relative, archived.stamp))?.toString(), 'original');
  });
}

test('archived history uses the canonical profile path and rejects links inside the generation', async t => {
  const f = archiveSetup(t), source = f.row('result.txt', 'archived');
  const profile = path.join(f.workRoot, 'profile');
  fs.mkdirSync(profile);
  const saved = await f.storage.preserve(profile, 'one',
    { version: 1, root: f.cwd, items: [{ ...source, metadata: { ...source.metadata,
      artifactId: 'output', kind: 'document' } }], resources: [] }, null, () => {});
  fs.rmSync(f.cwd, { recursive: true });
  // TEMP on Windows can use an 8.3 spelling. A trusted ancestor alias exercises
  // the same distinction between a profile's spelling and its native realpath.
  const aliasRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-profile-alias-'));
  t.after(() => fs.rmSync(aliasRoot, { recursive: true, force: true }));
  const alias = path.join(aliasRoot, 'ancestor');
  fs.symlinkSync(f.workRoot, alias, 'junction');
  const throughAlias = path.join(alias, 'profile');
  const archived = project.archivedView(throughAlias, 'one', f.cwd, saved, () => {}, () => {});
  assert.deepEqual(archived.snapshot().items.map(item => fs.readFileSync(item.path, 'utf8')), ['archived']);
  const generation = f.storage.projection(profile, 'one', saved).root;
  fs.renameSync(generation, generation + '-outside');
  fs.symlinkSync(generation + '-outside', generation, 'junction');
  assert.equal(f.storage.projection(throughAlias, 'one', saved), null);
});

test('archive repairs missing and changed files from their exact workspace receipts', async t => {
  const f = archiveSetup(t), rows = [f.row('shots/menu.png', 'pixels'), f.row('index.html', 'site')];
  const first = await f.save(rows);
  fs.unlinkSync(path.join(f.root(first), 'shots/menu.png'));
  fs.writeFileSync(path.join(f.root(first), 'index.html'), 'oops');
  const restored = await f.save(rows, first);
  assert.notEqual(restored.archive.generation, first.archive.generation);
  assert.equal(fs.readFileSync(path.join(f.root(restored), 'shots/menu.png'), 'utf8'), 'pixels');
  assert.equal(fs.readFileSync(path.join(f.root(restored), 'index.html'), 'utf8'), 'site');
});

test('archive still consults the original when a previous receipt disappeared during extension', async t => {
  const f = archiveSetup(t), firstRow = f.row('a.txt', 'a');
  const first = await f.save([firstRow]);
  fs.unlinkSync(path.join(f.root(first), 'a.txt'));
  const restored = await f.save([firstRow, f.row('b.txt', 'b')], first);
  assert.deepEqual(restored.archive.files.map(row => row.relative), ['a.txt', 'b.txt']);
});

test('publication and cleanup refuse a replaced generation', async t => {
  const f = archiveSetup(t), rows = [f.row('a.txt', 'a')];
  const storage = path.join(f.workRoot, 'conversation-artifacts');
  let foreign;
  function swap() {
    if (foreign || !fs.existsSync(storage)) return;
    const base = path.join(storage, fs.readdirSync(storage)[0]);
    const name = fs.readdirSync(base)[0];
    if (!name) return;
    const current = path.join(base, name);
    if (!fs.existsSync(path.join(current, 'a.txt'))) return;
    fs.renameSync(current, current + '.replaced');
    fs.mkdirSync(current);
    foreign = path.join(current, 'foreign.txt');
    fs.writeFileSync(foreign, 'preserve replacement');
  }
  await assert.rejects(f.save(rows, null, swap));
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'preserve replacement');
});

test('archive limits use actual recorded bytes even when a metadata size is stale', async t => {
  const f = archiveSetup(t), wrong = f.row('wrong.txt', '123456');
  wrong.metadata.size = 0;
  const archived = await f.save([wrong, f.row('right.txt', 'ok')]);
  assert.deepEqual(archived.archive.files.map(row => row.relative), ['right.txt']);
  assert.equal(archived.archive.omitted, 1);
});

test('archive keeps committed output when another file has disappeared from both sources', async t => {
  const f = archiveSetup(t), rows = [f.row('shots/menu.png', 'image'), f.row('index.html', 'site')];
  const prior = await f.save(rows), old = f.root(prior);
  fs.unlinkSync(path.join(f.cwd, 'shots/menu.png'));
  fs.unlinkSync(path.join(old, 'shots/menu.png'));
  fs.unlinkSync(path.join(f.cwd, 'index.html'));
  const recovered = await f.save(rows, prior);
  assert.equal(recovered.archive.omitted, 1);
  assert.equal(recovered.archive.generation, prior.archive.generation);
  assert.equal(recovered.archivePending, true);
  assert.deepEqual(recovered.archive.files.filter(row => fs.existsSync(path.join(old, row.relative))).map(row => row.relative), ['index.html']);
  assert.equal(recovered.archive.files.find(row => row.relative === 'shots/menu.png').sha256,
    prior.archive.files.find(row => row.relative === 'shots/menu.png').sha256);
  assert.equal(fs.readFileSync(path.join(f.root(recovered), 'index.html'), 'utf8'), 'site');
});

test('a directory flush failure cannot publish or delete a previous generation', { skip: process.platform === 'win32' }, async t => {
  const f = archiveSetup(t), row = f.row('a.txt', 'a'), prior = await f.save([row]);
  const old = f.root(prior);
  const promises = require('node:fs/promises'), open = promises.open.bind(promises);
  t.mock.method(promises, 'open', async (...args) => {
    if (typeof args[1] === 'number' && (args[1] & fs.constants.O_DIRECTORY))
      return { sync: async () => { throw Error('simulated directory flush failure'); }, close: async () => {} };
    return open(...args);
  });
  await assert.rejects(f.save([row, f.row('nested/b.txt', 'b')], prior), /simulated directory flush failure/);
  assert.equal(fs.readFileSync(path.join(old, 'a.txt'), 'utf8'), 'a');
  assert.deepEqual(fs.readdirSync(path.dirname(old)), [prior.archive.generation]);
});

test('cleanup failures preserve the original scope or storage error', async t => {
  const f = archiveSetup(t), row = f.row('a.txt', 'a');
  const promises = require('node:fs/promises');
  const denial = Object.assign(Error('account changed'), { historyAccessFailure: true });
  t.mock.method(promises, 'rm', async () => { throw Object.assign(Error('busy'), { code: 'EBUSY' }); });
  await assert.rejects(f.save([row], null, () => {
    if (fs.existsSync(path.join(f.workRoot, 'conversation-artifacts'))) throw denial;
  }), error => {
    assert.equal(error, denial);
    assert.equal(error.cleanupFailure, 'EBUSY');
    return true;
  });
});

test('moving to a new work directory preserves old archived outputs without granting access there', async t => {
  const f = fixture(t), archive = require('../main/conversation/device-artifact-archive.cjs');
  const next = path.join(f.workRoot, 'another-project');
  fs.mkdirSync(next);
  async function capture(cwd, relative, data, previous) {
    fs.writeFileSync(path.join(cwd, relative), data);
    const journal = { cwd, turnId: crypto.randomUUID(), files: [{ action: 'created', path: relative,
      after: { exists: true, path: relative, size: Buffer.byteLength(data), hash: crypto.createHash('sha256').update(data).digest('hex') } }] };
    const current = await project.capture({ row: { ...f.row, cwd }, journal, previous });
    return archive.preserve(f.workRoot, f.row.id, archive.retain(previous, current), previous, () => {});
  }
  const first = await capture(f.cwd, 'history.txt', 'first');
  fs.rmSync(f.cwd, { recursive: true });
  fs.writeFileSync(path.join(next, 'history.txt'), 'other project file');
  const latest = await capture(next, 'second.txt', 'second', first);
  const live = project.view(next, latest, () => {});
  assert.equal(live.verify(path.join(next, 'history.txt')), false);
  const archived = project.archivedView(f.workRoot, f.row.id, next, latest, () => {}, () => {});
  assert.deepEqual(archived.snapshot().items.map(item => fs.readFileSync(item.path, 'utf8')).sort(), ['first', 'second']);
});

test('a continued website serves only verified historical resources and revokes its running preview on scope change', async t => {
  const f = fixture(t), storage = require('../main/conversation/device-artifact-archive.cjs');
  const files = [['site/index.html', '<link rel="stylesheet" href="style.css">'], ['site/style.css', 'body{}'],
    ['site/shot.png', Buffer.from([137, 80, 78, 71])]].map(([name, content]) => {
    const bytes = Buffer.from(content);
    f.write(name, bytes);
    return { action: 'created', path: name, after: { exists: true, path: name, size: bytes.length,
      hash: crypto.createHash('sha256').update(bytes).digest('hex') } };
  });
  const indexed = await project.capture({ ...f, journal: { cwd: f.cwd, turnId: 'previous', files } });
  const archived = await storage.preserve(f.workRoot, f.row.id, indexed, null, () => {});
  const saved = storage.projection(f.workRoot, f.row.id, archived);
  let active = true;
  const guard = () => { if (!active) throw Error('scope changed'); };
  const reader = project.view(saved.root, saved, guard);
  fs.rmSync(f.cwd, { recursive: true });
  fs.writeFileSync(path.join(saved.root, 'site', 'not-recorded.txt'), 'private');
  const replacement = path.join(f.workRoot, 'next');
  fs.mkdirSync(replacement);
  const handle = { cwd: replacement, outputs: () => [] };
  runtime.bindContinuationArchive(handle, async () => reader);
  const result = await runtime.viewSnapshotAsync(handle);
  assert.equal(result.delivery.items.length, 0);
  const website = result.items.find(item => item.kind === 'website');
  const shot = result.items.find(item => item.kind === 'image');
  assert.equal((await runtime.decorateForSharing('stable', { items: [website] }))[0].websiteDirectoryId, undefined);
  assert.equal((await runtime.action(handle, 'stable', shot.artifactId, 'image-full', {})).data, 'iVBORw==');
  const ref = 'active-history-archive'; t.after(() => runtime.closeRef(ref));
  const preview = await runtime.preview(handle, ref, website.artifactId);
  assert.equal(preview.ok, true);
  assert.equal(await (await fetch(new URL('style.css', preview.url))).text(), 'body{}');
  assert.equal((await fetch(new URL('not-recorded.txt', preview.url))).status, 404);
  assert.equal((await runtime.action(handle, ref, website.artifactId, 'share-related', {})).ok, false);
  active = false;
  assert.equal((await fetch(preview.url)).status, 404);
});

test('deleting an archived chat detaches only its files and reclaims interrupted deletions', async t => {
  const f = fixture(t), storage = require('../main/conversation/device-artifact-archive.cjs');
  const first = archiveSetup(t), previous = await first.save([first.row('notes.txt', 'keep')]);
  const keep = first.root(previous);
  const store = path.join(f.workRoot, 'conversation-artifacts');
  const session = 'deleted-chat';
  const directory = path.join(store, crypto.createHash('sha256').update(session).digest('hex'));
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'synthetic'), '');
  const interrupted = path.join(store, 'removed-' + crypto.randomUUID());
  fs.mkdirSync(interrupted);
  await storage.detach(f.workRoot, session);
  assert.equal(fs.existsSync(directory), false);
  await storage.reclaim(f.workRoot);
  assert.equal(fs.existsSync(interrupted), false);
  assert.ok(fs.existsSync(path.join(keep, 'notes.txt')));
});

test('existing recoverable bytes take priority over later receipts at the file-count limit', async t => {
  const f = archiveSetup(t), old = f.row('last.txt', 'saved'), prior = await f.save([old]);
  fs.unlinkSync(path.join(f.cwd, 'last.txt'));
  const newRows = Array.from({ length: 4000 }, (_, i) => ({ ...old,
    metadata: { ...old.metadata, relative: 'new-' + i + '.txt' } }));
  const after = await f.save([...newRows, old], prior);
  assert.equal(after.archive.generation, prior.archive.generation);
  assert.equal(after.archive.omitted, 4000);
  assert.equal(fs.readFileSync(path.join(f.root(after), 'last.txt'), 'utf8'), 'saved');
});

test('a missing replacement keeps its older archived revision and can later publish the new bytes', async t => {
  const f = archiveSetup(t), old = f.row('result.txt', 'old saved bytes'), prior = await f.save([old]);
  const updated = f.row('result.txt', 'new bytes'), held = path.join(f.cwd, 'held.txt');
  fs.renameSync(path.join(f.cwd, 'result.txt'), held);
  const missing = await f.save([updated, f.row('other.txt', 'other')], prior);
  assert.equal(missing.archive.omitted, 1);
  assert.equal(fs.readFileSync(path.join(f.root(missing), 'result.txt'), 'utf8'), 'old saved bytes');
  assert.ok(missing.items.some(row => row.archiveOnly && row.metadata.relative === 'result.txt'));
  assert.ok(missing.items.some(row => !row.archiveOnly && row.metadata.relative === 'result.txt'));
  const back = f.row('result.txt', 'restored version'), recovered = await f.save([back], missing);
  assert.equal(recovered.archive.omitted, 0);
  assert.ok(!recovered.items.some(row => row.archiveOnly && row.metadata.relative === 'result.txt'));
  assert.equal(fs.readFileSync(path.join(f.root(recovered), 'result.txt'), 'utf8'), 'restored version');
});

test('an unchanged unavailable source keeps the current generation until more bytes are verifiable', async t => {
  const f = archiveSetup(t);
  const rows = [f.row('report.txt', 'report'), f.row('missing.txt', 'missing')];
  fs.unlinkSync(path.join(f.cwd, 'missing.txt'));
  const first = await f.save(rows);
  const second = await f.save(rows, first);
  assert.equal(second.archive.generation, first.archive.generation);
  assert.equal(second.archive.omitted, 1);
  const latest = await f.save([rows[0], f.row('missing.txt', 'replacement')], second);
  assert.notEqual(latest.archive.generation, first.archive.generation);
  assert.equal(latest.archive.omitted, 0);
});

test('four retained sparse 128 MiB files reserve the byte budget ahead of a new one-byte output', async t => {
  const f = archiveSetup(t), initial = await f.save([f.row('stub.txt', 'stub')]);
  const copyRoot = f.root(initial), rows = [], files = [], size = 128 * 1024 * 1024;
  const stamp = require('../main/conversation/runtime-artifacts.cjs').stamp;
  const hash = crypto.createHash('sha256'), block = Buffer.alloc(1024 * 1024);
  for (let n = 0; n < 128; n++) hash.update(block);
  const sha256 = hash.digest('hex');
  for (let n = 0; n < 4; n++) {
    const relative = 'archived-' + n + '.txt';
    const file = path.join(copyRoot, relative), original = path.join(f.cwd, relative);
    for (const target of [file, original]) {
      const fd = fs.openSync(target, 'wx');
      try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); }
    }
    const sourceStamp = stamp(fs.statSync(original, { bigint: true }));
    files.push({ relative, sha256, sourceStamp, stamp: stamp(fs.statSync(file, { bigint: true })) });
    rows.push({ metadata: { relative, size }, stamp: sourceStamp, archiveOnly: true });
    fs.unlinkSync(original);
  }
  const prior = { ...initial, items: rows, archive: { ...initial.archive, files } };
  const fresh = f.row('new.txt', 'x');
  const latest = await f.save([fresh, ...rows], prior);
  assert.equal(latest.archive.generation, prior.archive.generation);
  assert.deepEqual(latest.archive.files.map(row => row.relative), files.map(row => row.relative));
  assert.equal(latest.archive.omitted, 1);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'new.txt'), 'utf8'), 'x');
  fs.unlinkSync(path.join(copyRoot, files[0].relative));
  const offline = await f.save([fresh, ...rows], latest);
  assert.equal(offline.archive.generation, prior.archive.generation);
  assert.equal(offline.archivePending, true);
  assert.equal(offline.archive.omitted, 2);
});

async function legacyReportHistory(t, complete) {
  let history;
  const f = fixture(t, () => history?.close()), app = { getPath: () => f.workRoot };
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const row = { id: 'legacy-report', adapterId: 'opencode', cwd: f.cwd, count: 2,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(identity),
    creator: { account: 'one', hub: identity.hub } };
  const name = 'guide.html', html = '<title>Travel guide</title><h1>Original</h1>';
  f.write(name, html);
  const receipts = await project.capture({ row, journal: { cwd: f.cwd, turnId: 'legacy-scan',
    files: [{ path: name, action: 'created', after: { exists: true, path: name,
      size: Buffer.byteLength(html), hash: crypto.createHash('sha256').update(html).digest('hex') } }] } });
  history = require('../main/conversation/shared-history.cjs').create({ app, identityOf: () => identity,
    session: { historyEntry: async () => ({ ok: false, notFound: true }), archivedConversation: async () => null,
      findBySessionId: () => null }, store: require('../main/conversation/replica-store.cjs')
      .createWorker(path.join(f.workRoot, 'conversation-replicas', 'history.sqlite')) });
  const [entry] = await history.register([row]);
  const snapshot = { messages: [{ role: 'assistant', text: 'guide.html' }], tools: [] };
  await history.store.saveDeviceHistory(row.id, { localArtifactHistory: receipts,
    snapshot, coverage: { complete, sources: [] } },
  { expectedRevision: entry.replicaRevision });
  return { f, history, row, name, html, snapshot };
}

test('partial legacy conversation text does not hide a locally verified single-file delivery', async t => {
  const { f, history, row, name, html } = await legacyReportHistory(t, false);
  const view = await history.open(row.id, { historyPreview: true });
  const index = await runtime.viewSnapshotAsync(view);
  const pinned = index.items.filter(item => item.versionId);
  assert.equal(pinned.length, 1);
  assert.equal(pinned[0].relative, name);
  f.write(name, '<title>Replacement</title>');
  const original = await require('../main/conversation/delivery-package-worker').prepare(view, [pinned[0].artifactId]);
  assert.equal(original.bytes.toString(), html);
  await view.close();
});

test('backfilling a file on a partial native read preserves the complete committed transcript', async t => {
  const { history, row, snapshot } = await legacyReportHistory(t, true);
  const messages = [...snapshot.messages, { role: 'assistant', text: 'partial native addition' }];
  t.mock.method(native, 'read', async () => { throw Object.assign(Error('native segment unavailable'), {
    code: 'NATIVE_SEGMENT_UNAVAILABLE', history: { snapshot: { ...snapshot, messages }, coverage: { complete: false, sources: [] } },
  }); });
  const view = await history.open(row.id, { historyPreview: true, allowContinuation: true });
  try {
    assert.equal(view.snapshot().execution.canContinueOnDevice, false);
    assert.deepEqual(view.snapshot().messages.map(message => message.text), messages.map(message => message.text));
    const saved = await history.store.deviceHistory(row.id);
    assert.ok(saved.localArtifactHistory.archive?.files.length);
    assert.deepEqual(saved.snapshot, snapshot);
    assert.deepEqual(saved.coverage, { complete: true, sources: [] });
    assert.equal(saved.nativeReadError, undefined);
  } finally { await view.close(); }
});

test('a rejected backfill retires its unpublished files without overwriting the existing body', async t => {
  const { f, history, row } = await legacyReportHistory(t, false);
  const stored = await history.store.deviceHistory(row.id);
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  let generation, failWrite = true;
  t.mock.method(history.store, 'saveDeviceHistory', async (id, body, expected) => {
    assert.equal(expected.expectedHistoryDigest, stored.digest);
    generation = archive.location(f.workRoot, id, body.localArtifactHistory.archive);
    assert.ok(fs.existsSync(generation));
    if (failWrite) throw Error('SQLite write failed');
    return { ok: false, stale: true };
  });
  for (const failure of [/SQLite write failed/, { code: 'HISTORY_CONCURRENT_UPDATE' }]) {
    await assert.rejects(history.open(row.id, { historyPreview: true }), failure);
    assert.equal(fs.existsSync(generation), false);
    assert.deepEqual(await history.store.deviceHistory(row.id), stored);
    failWrite = false;
  }
});

test('a partial legacy archive can finish after restart when the original receipt becomes readable again', async t => {
  let history;
  const f = fixture(t, () => history?.close()), app = { getPath: () => f.workRoot };
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const row = { id: 'legacy-partial', adapterId: 'pi', cwd: f.cwd, count: 1,
    workOwner: require('../main/platform-connections/runtime.cjs').scope(identity),
    creator: { account: 'one', hub: identity.hub } };
  const open = () => require('../main/conversation/shared-history.cjs').create({ app, identityOf: () => identity,
    session: { historyEntry: async () => ({ ok: false, notFound: true }), archivedConversation: async () => null,
      findBySessionId: () => null }, store: require('../main/conversation/replica-store.cjs')
      .createWorker(path.join(f.workRoot, 'conversation-replicas', 'history.sqlite')) });
  const names = ['first.md', 'volume/second.md'];
  const files = names.map(name => {
    f.write(name, name);
    return { action: 'created', path: name, after: { exists: true, path: name, size: Buffer.byteLength(name),
      hash: crypto.createHash('sha256').update(name).digest('hex') } };
  });
  const receipts = await project.capture({ row, journal: { cwd: f.cwd, turnId: 'legacy-turn', files } });
  history = open();
  const [entry] = await history.register([row]);
  await history.store.saveDeviceHistory(row.id, { localArtifactHistory: receipts,
    snapshot: { messages: [{ role: 'user', text: 'Keep my outputs' }], tools: [] }, coverage: { complete: true, sources: [] } },
  { expectedRevision: entry.replicaRevision });
  const mounted = path.join(f.cwd, 'volume'), unmounted = path.join(f.workRoot, 'disconnected');
  fs.renameSync(mounted, unmounted);
  async function awaitArchived(count) {
    const end = Date.now() + 5000;
    let files;
    do {
      files = (await history.store.deviceHistory(row.id)).localArtifactHistory.archive?.files || [];
      if (files.length === count) break;
      await delay(10);
    } while (Date.now() < end);
    return files.map(item => item.relative).sort();
  }
  await history.projectRows([]);
  assert.deepEqual(await awaitArchived(1), [names[0]]);
  await history.close();
  fs.renameSync(unmounted, mounted);
  fs.unlinkSync(path.join(f.cwd, names[0]));
  history = open();
  await history.projectRows([]);
  assert.deepEqual(await awaitArchived(2), names);
  fs.rmSync(f.cwd, { recursive: true });
  const view = await history.open(row.id, { historyPreview: true });
  const result = await runtime.snapshotAsync(view);
  for (const name of names) {
    const item = result.items.find(item => item.relative === name);
    assert.equal((await runtime.action(view, view.ref, item.artifactId, 'read', {})).text, name);
  }
  await view.close();
});

test('new progress retains an unavailable prior generation until its original bytes can be authenticated again', async t => {
  const f = archiveSetup(t), store = require('../main/conversation/device-artifact-archive.cjs');
  const a = f.row('first.txt', 'first'), b = f.row('missing.txt', 'recoverable');
  const prior = await f.save([a, b]), old = f.root(prior), missing = path.join(old, b.metadata.relative);
  fs.unlinkSync(missing);
  fs.unlinkSync(path.join(f.cwd, b.metadata.relative));
  const added = f.row('later.txt', 'new'), next = await f.save([a, b, added], prior);
  assert.notEqual(next.archive.generation, prior.archive.generation);
  assert.equal(next.archive.pendingFiles[0].generation, prior.archive.generation);
  assert.equal(next.archive.pendingFiles[0].sha256, prior.archive.files.find(file => file.relative === b.metadata.relative).sha256);
  await store.retire(f.workRoot, 'runner-native-ref', prior.archive, next.archive, true);
  assert.ok(fs.existsSync(old));
  fs.rmSync(f.cwd, { recursive: true });
  fs.writeFileSync(missing, 'untrusted!!');
  const stale = await store.preserve(f.workRoot, 'runner-native-ref', next, next, () => {}, { readWorkspace: false });
  assert.equal(stale.archive.generation, next.archive.generation);
  fs.writeFileSync(missing, 'recoverable');
  const fixed = await store.preserve(f.workRoot, 'runner-native-ref', next, next, () => {}, { readWorkspace: false });
  assert.equal(fixed.archive.omitted, 0);
  assert.equal(fixed.archive.pendingFiles, undefined);
  assert.equal(fs.readFileSync(path.join(f.root(fixed), b.metadata.relative), 'utf8'), 'recoverable');
  await store.retire(f.workRoot, 'runner-native-ref', next.archive, fixed.archive, true);
  assert.ok(!fs.existsSync(old));
  assert.ok(!fs.existsSync(f.root(next)));
  assert.ok(fs.existsSync(f.root(fixed)));
});

test('owner requirement screenshots use the same browser receipt live and cold, including older sets of more than 60', async t => {
  const f = fixture(t);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
  const names = Array.from({length: 61}, (_, index) => 'verify/view' + index + '.png');
  const files = names.map(name => f.write(name, bytes));
  files.push(f.write('unverified.png', bytes));
  const { start, end } = completedRunWindow(t, files);
  const output = 'Command: node /skills/browser.mjs shot page verify/view0.png\nDirectory: (root)\nOutput: ' +
    names.map(name => '已截图：' + name).join('\n') + '\nError: (none)\nExit Code: 0';
  const ref = 'runner-ref', turnId = 'submission', toolId = ref + ':tool';
  const snapshot = { messages: [{ id: 'user', role: 'user', sentAt: start, submissionId: turnId, text: 'Make a website' }],
    tools: [{ id: toolId, after: 0, state: 'done', name: 'Shell', result: output }], taskId: 'task' };
  const app = { getPath: () => f.workRoot };
  const meta = path.join(f.workRoot, 'runner/data/local-runs', ref, 'meta.json');
  fs.mkdirSync(path.dirname(meta), {recursive:true});
  fs.writeFileSync(meta, JSON.stringify({ref, state:'done', ws:fs.realpathSync.native(f.cwd), firstStarted:start / 1000, ended:end/1000}));
  const body = { snapshot, coverage: { sources: [{ id:ref, adapterId:'qwen' }] } };
  const options = { row: { ...f.row, taskIds:['task'] }, profile: f.workRoot, workRoot: f.workRoot, journals: [] };
  const projectRequirement = require('../main/conversation/requirement-history-artifacts.cjs').project;
  const historical = projectRequirement(body, options);
  assert.deepEqual(historical.items.map(row => row.metadata.relative), names);
  const mixed = projectRequirement({...body,localArtifactHistory:{...historical,items:historical.items.slice(0,1),archive:{files:[]}}},options);
  assert.deepEqual(mixed.items.map(row=>row.metadata.relative),names);
  assert.deepEqual(projectRequirement(body, {...options, workRoot: f.cwd}).items, []);
  // Only a configured ancestor may supply another spelling for this allocation.
  const ancestor = path.join(f.workRoot, 'ancestor');
  fs.symlinkSync(path.dirname(f.workRoot), ancestor, 'junction');
  const configured = path.join(ancestor, path.basename(f.workRoot));
  const alternate = { ...options.row, cwd: path.join(configured, 'temp', f.taskId) };
  assert.deepEqual(projectRequirement(body, { ...options, workRoot: configured, row: alternate }).items.map(row => row.metadata.relative), names);
  assert.deepEqual(projectRequirement(body, { ...options, row: alternate }).items, []);
  const linked = path.join(f.workRoot, 'linked-root');
  fs.symlinkSync(f.workRoot, linked, 'junction');
  assert.deepEqual(projectRequirement(body, { ...options, workRoot: linked, row: { ...alternate, cwd: path.join(linked, 'temp', f.taskId) } }).items, []);
  const reader = project.view(f.cwd, historical, () => {});
  const [file] = runtime.decorate('cold', reader.snapshot(), { requirementPreview:{}, historyArtifacts:reader });
  assert.equal(file.requirementScreenshot, true); assert.equal(file.turnId, turnId);
  assert.equal(file.userMessageIndex, 0); assert.equal(file.evidenceToolId, toolId);
  const target = path.join(f.cwd,names[0]), stat = fs.statSync(target);
  const changes = { cwd:fs.realpathSync.native(f.cwd), turnId:'runner-turn', capturedAt:Date.now(), files:[{path:names[0],action:'created',
    after:{path:names[0],exists:true,size:stat.size,mtimeMs:stat.mtimeMs,hash:crypto.createHash('sha256').update(bytes).digest('hex')} }] };
  const handle = {cwd:f.cwd + path.sep,sessionId:f.row.id,taskIds:['task'], snapshot:() => snapshot,
    outputSnapshot:() => ({files:[{path:target,name:'view0.png',size:stat.size,at:Math.round(stat.mtimeMs)}],fileChanges:changes})};
  const live = runtime.decorate('live', await runtime.viewSnapshotAsync(handle), handle);
  assert.equal(live.find(file => file.relative===names[0]).requirementScreenshot,true);
  assert.equal(live.find(file => file.relative===names[0]).evidenceToolId,toolId);
  fs.writeFileSync(target,Buffer.concat([bytes,bytes])); assert.equal(reader.verify(target),false);
});

test('requirement business output verifies its content lazily before first use', async t => {
  const f = fixture(t), name = 'index.html', file = f.write(name, 'hello');
  const row = { ...f.row, taskIds: ['t'] };
  const body = { snapshot:{ messages:[], tools:[] }, coverage:{ sources:[] } };
  const projectRequirement = require('../main/conversation/requirement-history-artifacts.cjs').project;
  for (const [hash, permitted] of [[crypto.createHash('sha256').update('hello').digest('hex'),true],['a'.repeat(64),false]]) {
    const receipts = {tasks: {t:[{filename:name, category:'primary',size:5,sha256:hash,evidenceMeta:{identifier:'turn'}}]}};
    const data = projectRequirement(body,{row,receipts});
    const reader = project.view(f.cwd,data,()=>{});
    assert.equal(reader.snapshot().items.length,1);
    assert.equal(reader.verify(file),false);
    assert.equal(await reader.prepare(file),permitted);
    assert.equal(reader.verify(file),permitted);
  }
});

test('a requirement terminal receipt archives owner-only files and a later transcript refresh retains those bytes', async t => {
  let store, current = true;
  const f = fixture(t, () => store?.close());
  store = require('../main/conversation/replica-store.cjs').create(path.join(f.workRoot,'history.sqlite'));
  const [row] = store.register([{ ...f.row, adapterId:'qwen', taskId:'task', historyProtection:'account' }]);
  const name = 'verify/shot.png', bytes = Buffer.from('synthetic recorded bytes');
  f.write(name,bytes);
  const history = require('../main/conversation/device-history.cjs').create({ app:{getPath:()=>f.workRoot},session:{},store,
    workRoot:()=>f.workRoot,resolve:async id=>store.get(id), identityOf:()=>({}), register:async()=>{},
    guard:()=>()=>{assert.equal(current,true);},authorize:()=>{assert.equal(current,true);},
    runtime:{rpc: async () => ({ok:true,data:{ok:true,ref:row.id,seq:1,status:'done',items:[{seq:1,kind:'say',text:'complete'}]}})} });
  const capture = (cwd = f.cwd + path.sep, ref = f.taskId, turnId = 'turn') => history.captureTurn(row.id,{ref, journal:{cwd,turnId,userMessageIndex:0,
    files:[{path:name,action:'created',after:{exists:true,path:name,size:bytes.length,
      hash:crypto.createHash('sha256').update(bytes).digest('hex')}}]},snapshot:{messages:[{role:'user',text:'Build a page'}], tools:[]}});
  const linked = path.join(f.workRoot, 'linked');
  fs.symlinkSync(f.cwd, linked, 'junction');
  await capture(linked);
  assert.equal(store.deviceHistory(row.id), null);
  const bindings = require('../main/conversation/workspace-binding.cjs');
  bindings.write({getPath:()=>f.workRoot}, row.id, {...bindings.capture(f.cwd), scratchRef:f.taskId}, null);
  await capture(f.cwd, 'new-runtime-ref', 'resumed-turn');
  assert.ok(store.deviceHistory(row.id)?.localArtifactHistory?.archive?.versions.some(item => item.turnId === 'resumed-turn'));
  await capture();
  const original = store.deviceHistory(row.id);
  assert.equal(original.historyProtection,'account');
  assert.ok(original.localArtifactHistory.archive.versions.some(item=>item.relative===name && item.turnId==='turn'));
  await history.refresh(row.id);
  assert.deepEqual(store.deviceHistory(row.id).localArtifactHistory,original.localArtifactHistory);
  current=false;
  await assert.rejects(capture);
});

test('Pi and Runner bind mixed final file references to current bytes in live and immutable history', async t => {
  const journal = require('../main/conversation/file-change-journal');
  const outputs = require('../main/pi-session/outputs');
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  for (const adapterId of ['pi', 'opencode']) {
    const f = fixture(t), row = { ...f.row, adapterId };
    const image = '小女孩.png', pdf = 'report.pdf', sheet = '表 格.xlsx', media = 'voice.wav';
    const custom = 'model.stl', unchanged = 'earlier.png', helper = 'paint.py', shot = 'browser.png';
    const excludes = ['assets/portrait.png', 'intermediate.png', 'other.png', 'suffix.png', 'quoted.png', 'example.png', shot];
    const since = Date.now() - 2000;
    f.write(unchanged, 'prior');
    const before = await journal.snapshot(f.cwd);
    const files = [image, pdf, sheet, media, custom, helper, ...excludes, 'slides.pptx'];
    for (const name of files) f.write(name, name);
    f.write('index.html', '<img src="assets/portrait.png">');
    const proof = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'current-turn' });
    const state = { startedAt: since, messages: [
      { role: 'user', text: 'Generate the files', submissionId: proof.turnId },
      { role: 'assistant', stopReason: 'toolUse', blocks: [{ kind: 'text', text: 'See `intermediate.png`.' }, { kind: 'toolcall' }] },
      { role: 'assistant', done: true, blocks: [{ kind: 'text', text: [
        '已生成图片，保存为 `小女孩.png`（PNG 格式）。 [Report](report.pdf)',
        '另有：表 格.xlsx、voice.wav 和 `model.stl`。',
        'See `paint.py`, `earlier.png`, `assets/portrait.png`, `browser.png`, wrong/other.png and my-suffix.png.',
        '', '> `quoted.png`', '', '```', 'example.png', '```',
      ].join('\n') }] },
    ], tools: [{ name: 'browser_screenshot', state: 'done', after: 1, args: { filename: shot } }] };
    const scan = await outputs.scanAsync(f.cwd, 0, since, proof);
    const live = await runtime.viewSnapshotAsync({ cwd: f.cwd, sessionId: row.id, adapterId,
      snapshot: () => state, outputSnapshotAsync: () => ({ ...scan, fileChanges: proof }) });
    const wanted = [image, pdf, sheet, media, custom, 'slides.pptx', 'index.html'].sort();
    assert.deepEqual(live.delivery.items.map(file => file.relative).sort(), wanted, adapterId);
    const captured = await project.capture({ row, journal: proof, verifiedTurn: true, snapshot: state });
    assert.deepEqual(captured.items.filter(file => file.metadata.primary).map(file => file.metadata.relative).sort(), wanted, adapterId);
    assert.equal(captured.items.some(file => file.metadata.relative === helper), false);
    assert.ok(captured.items.filter(file => file.metadata.primary).every(file => file.source.turnId === proof.turnId));
    const saved = await archive.preserve(f.workRoot, row.id, captured, undefined, () => {});
    const first = saved.archive.versions.find(file => file.relative === image && file.turnId === proof.turnId);
    assert.equal(first.metadata.primary, true);
    assert.equal(first.sha256, crypto.createHash('sha256').update(image).digest('hex'));
    const customRow = saved.archive.versions.find(file => file.relative === custom && file.turnId === proof.turnId);
    assert.equal(customRow.metadata.kind, 'file');
    const next = await journal.snapshot(f.cwd);
    f.write(image, 'a new illustration');
    const updated = journal.compare(next, await journal.snapshot(f.cwd), { turnId: 'new-turn' });
    state.messages.push({ role: 'user', text: 'Draw again', submissionId: updated.turnId },
      { role: 'assistant', done: true, text: '已生成：小女孩.png。' });
    const current = await project.capture({ row, previous: saved, journal: updated, verifiedTurn: true, snapshot: state });
    const latest = await archive.preserve(f.workRoot, row.id, current, saved, () => {});
    const twins = latest.archive.versions.filter(file => file.relative === image);
    assert.equal(twins.length, 2);
    assert.deepEqual(twins.map(file => file.turnId).sort(), ['current-turn', 'new-turn']);
    assert.equal(new Set(twins.map(file => file.versionId)).size, 2);
  }
});

test('a named output can supersede only a stale simple manifest in both live and archived turns', async t => {
  const journals = require('../main/conversation/file-change-journal');
  const outputs = require('../main/pi-session/outputs');
  const name = '插画.png', old = 'previous.txt', turnId = 'second-turn';
  const simple = { schemaVersion: 1, deliverables: [{ path: old }] };
  for (const [scenario, spec, stale, acceptsNew] of [
    ['previous list', simple, true, true],
    ['current list', simple, false, false],
    ['previous summary', { ...simple, presentation: 'summary' }, true, false],
    ['previous package', { ...simple, deliverables: [{ path: old, files: ['asset.txt'] }] }, true, false],
    ['previous exclusion', { ...simple, processFiles: [name] }, true, false],
  ]) {
    const f = fixture(t);
    const manifest = f.write('.soduwork/delivery.json', JSON.stringify(spec));
    f.write(old, 'first turn');
    f.write('asset.txt', 'package member');
    const since = Date.now() - 5000;
    const manifestDate = new Date(stale ? 42000 : since + 1000);
    fs.utimesSync(manifest, manifestDate, manifestDate);
    const before = await journals.snapshot(f.cwd);
    f.write(name, 'second turn');
    const proof = { ...journals.compare(before, await journals.snapshot(f.cwd), { turnId }), startedAt: since };
    const state = { startedAt: since, messages: [
      { role: 'user', text: 'Create an illustration', submissionId: turnId, sentAt: since },
      { role: 'assistant', done: true, text: '已生成图片，保存为 `插画.png`。' },
    ] };
    const live = await runtime.viewSnapshotAsync({ cwd: f.cwd, sessionId: f.row.id, snapshot: () => state,
      outputSnapshotAsync: () => outputs.scanAsync(f.cwd, 0, since, proof).then(scan => ({ ...scan, fileChanges: proof })) });
    assert.deepEqual(live.delivery.items.map(file => file.relative),
      acceptsNew ? [name] : spec.presentation === 'summary' ? [] : [old], scenario);
    const history = await project.capture({ row: f.row, journal: proof, verifiedTurn: true, snapshot: state });
    const file = history.items.find(entry => entry.metadata.relative === name);
    assert.equal(file.source.turnId, turnId);
    assert.equal(file.metadata.primary, acceptsNew, scenario);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest)), spec);
  }
});

test('unversioned archived app preview streams the declared media from its retained generation', async t => {
  const f = fixture(t);
  const profile = path.join(f.workRoot, 'home', 'profile');
  fs.mkdirSync(profile, {recursive:true});
  const alias = path.join(f.workRoot, 'profile-ancestor');
  fs.symlinkSync(path.dirname(profile), alias, 'junction');
  const throughAlias = path.join(alias, 'profile');
  const store = require('../main/conversation/device-artifact-archive.cjs');
  const {stamp} = require('../main/conversation/runtime-artifacts.cjs');
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const latest = crypto.randomUUID(), earlier = crypto.randomUUID(), name = 'shared-media/demo.mp4';
  const media = Buffer.from('verified bytes');
  const body = { template:'app', key:'media-gallery', name:'Media gallery', description:'View a clip',
    instructions:'Open the gallery.', version:'1.0.0', sharedMedia:{[name]:{sha256:hash(media), size:media.length}},
    ui:{contributions:[{id:'main',title:'Gallery',slot:'workspace.navigation',source:{type:'package',entry:'ui/index.html'}}]},
    resources:[{path:'ui/index.html',kind:'ui'}] };
  const history = {version:1,root:f.cwd,items:[],resources:[],archive:{version:1,generation:latest,files:[]}};
  function add(name, bytes, kind, generation) {
    const root = store.location(profile, f.row.id, {version:1,generation});
    const relative = 'demo/' + name, file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, bytes);
    const stat = fs.lstatSync(file, {bigint:true}), proof = stamp(stat);
    const moved = generation !== latest;
    history.archive.files.push({relative, stamp:proof, sourceStamp:proof, sha256:hash(bytes),
      ...(moved ? {sharedMedia:true,generation} : {})});
    history[moved ? 'resources' : 'items'].push({metadata:{relative, kind, artifactId:name, at:1,
      name:path.basename(relative), size:Number(stat.size), primary:true}, stamp:proof, source:{sessionId:f.row.id}});
    return file;
  }
  add('soduwork-plugin-draft.json', JSON.stringify(body), 'file', latest);
  add('ui/index.html', '<video src="/' + name + '"></video>', 'website', latest);
  const saved = add(name, media, 'video', earlier);
  fs.writeFileSync(path.join(path.dirname(saved), 'other.mp4'), 'private');
  fs.rmSync(f.cwd, { recursive:true });
  const session = {cwd:f.cwd, historyArtifacts:project.archivedView(throughAlias, f.row.id, f.cwd, history, () => {}, async () => {})};
  const ref = 'unversioned-frozen-media';
  t.after(() => runtime.closeRef(ref));
  const snapshot = await runtime.snapshotAsync(session);
  const validation = snapshot.items.find(row => row.pluginDraft)?.pluginValidation;
  assert.equal(validation?.state, 'ready', validation?.diagnostic?.message);
  const preview = await runtime.preview(session, ref, 'ui/index.html');
  assert.equal(preview.ok, true, preview.reason);
  const url = new URL('/' + name, preview.url);
  const response = await fetch(url, {headers:{Range:'bytes=-5'}});
  assert.equal(response.status, 206);
  assert.equal(await response.text(), 'bytes');
  assert.equal((await fetch(new URL('/shared-media/other.mp4', preview.url))).status, 404);
  fs.writeFileSync(saved, Buffer.alloc(media.length, 1));
  assert.equal((await fetch(url)).status, 404);
});
