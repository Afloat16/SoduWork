'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const outputs = require('../main/pi-session/outputs');
const runtime = require('../main/conversation/artifact-runtime');
const drafts = require('../main/pi-session/plugin-draft');
const personal = require('../main/personal-plugins');
const candidates = require('../main/pi-session/plugin-draft-candidates');
const gate = require('../main/pi-session/plugin-generation-gate.cjs');

const body = { template: 'method', key: 'weekly-notes', name: '每周工作简报', version: '1.0.0',
  description: '整理资料并生成简报', instructions: '复制随包模板，生成可读的每周工作简报。',
  resources: [{ path: 'templates/report.md', kind: 'template' }] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-draft-discovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'conversation');
  fs.mkdirSync(path.join(cwd, 'templates'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'templates/report.md'), '# {{title}}\n');
  return { root, cwd, app: { getPath: () => path.join(root, 'installed') } };
}

function handle(cwd, since = 0) {
  return { cwd, sessionId: 'selected-conversation', inFlight: () => false,
    outputSnapshot: () => outputs.scan(cwd, since, Date.now() - 1000) };
}

function publicDraft(session) {
  const snapshot = runtime.snapshot(session);
  return runtime.decorate(session.sessionId, { items: snapshot.items }).find(item => item.pluginDraft);
}

test('draft candidates preserve the output inventory millisecond boundary', async t => {
  const { cwd } = fixture(t), file = path.join(cwd, drafts.DRAFT_NAME);
  const since = 1700000000123;
  fs.writeFileSync(file, JSON.stringify(body));
  for (const [offset, included] of [[-0.125, true], [-1, false], [1, true]]) {
    const at = (since + offset) / 1000;
    fs.utimesSync(file, at, at);
    for (const scan of [outputs.scan, outputs.scanAsync]) {
      const snapshot = await scan(cwd, since, since);
      assert.equal(snapshot.files.some(row => row.path === file), included);
      for (const collect of [candidates.collect, candidates.collectAsync]) {
        assert.equal((await collect(cwd, snapshot)).some(row => row.path === file), included);
        // A declared timestamp cannot bring an older on-disk draft into scope.
        const declared = { since: since - 1000, pluginSince: since, files: [{ path: file, at: since + 1000 }] };
        assert.equal((await collect(cwd, declared)).some(row => row.path === file), included);
      }
    }
  }
});

test('only the native edit copy can recover a resource-only update before the manifest time boundary', async t => {
  const { cwd, app } = fixture(t);
  const draft = { ...body, template: 'app', ...JSON.parse(require('../main/plugin-builder-plugin.cjs').packagedUiExample),
    resources: [{ path: 'ui/index.html', kind: 'ui' }] };
  function seed(key) {
    const folder = path.join(cwd, 'jiyong-development', key + '-' + require('node:crypto').randomUUID());
    fs.mkdirSync(path.join(folder, 'ui'), { recursive: true });
    const file = path.join(folder, drafts.DRAFT_NAME);
    fs.writeFileSync(file, JSON.stringify({ ...draft, key }));
    fs.writeFileSync(path.join(folder, 'ui/index.html'), '<p>Initial</p>');
    return file;
  }
  const edit = seed('gallery'), sibling = seed('other');
  const since = Date.now() + 3000;
  const snapshot = { since: 0, pluginSince: since, files: [edit, sibling].map(path => ({ path, at: since + 5000 })) };
  const session = handle(cwd);
  session.outputSnapshotAsync = async () => ({ ...snapshot, appEditDraft: edit });
  for (const collect of [candidates.collect, candidates.collectAsync])
    assert.deepEqual(await collect(cwd, await session.outputSnapshotAsync()), []);
  for (const file of [edit, sibling]) {
    const page = path.join(path.dirname(file), 'ui/index.html');
    fs.writeFileSync(page, '<p>Updated</p>');
    fs.utimesSync(page, new Date(since + 1000), new Date(since + 1000));
  }
  for (const collect of [candidates.collect, candidates.collectAsync]) {
    assert.deepEqual(await collect(cwd, snapshot), [], 'another conversation cannot borrow the edit');
    assert.deepEqual((await collect(cwd, await session.outputSnapshotAsync())).map(item => item.path), [edit]);
    assert.deepEqual((await collect(cwd, { since, files: [], appEditDraft: edit })).map(item => item.path), [edit]);
  }
  const [card] = (await runtime.snapshotAsync(session)).items.filter(item => item.pluginDraft);
  assert.equal(card.pluginValidation.state, 'ready');
  assert.equal((await drafts.readSessionAsync(session, card.artifactId, app, undefined, card.pluginRevision)).ok, true);
  fs.writeFileSync(path.join(path.dirname(edit), 'ui/index.html'), '<p>Replaced</p>');
  assert.equal((await drafts.readSessionAsync(session, card.artifactId, app, undefined, card.pluginRevision)).ok, false);
});

test('a validated nested app survives a slow filesystem clock and two read-only follow-ups in its own session', async t => {
  const { cwd, app } = fixture(t), since = Date.now() - 3000;
  const journal = require('../main/conversation/file-change-journal');
  const history = require('../main/conversation/device-history-artifacts.cjs');
  const session = handle(cwd, since);
  session.snapshot = () => ({ status: 'idle', messages: [
    { role: 'user', text: 'Create an app', submissionId: 'create', sentAt: since },
    { role: 'assistant', text: 'Done', done: true, completedAt: since + 2000 },
  ] });
  const before = await journal.snapshot(cwd);
  // Runner validates changes against the pre-dispatch inventory, independent of file times.
  const generation = await gate.begin({ handle: session, app, outputSnapshot: () => outputs.scanAsync(cwd, 0, since) });
  const folder = path.join(cwd, 'calendar'), oldTime = new Date(since - 1000);
  fs.mkdirSync(path.join(folder, 'ui'), { recursive: true });
  const draft = { ...body, template: 'app', ...JSON.parse(require('../main/plugin-builder-plugin.cjs').packagedUiExample),
    resources: ['ui/app.js', 'ui/index.html'].map(path => ({ path, kind: 'ui' })) };
  for (const [relative, content] of [[drafts.DRAFT_NAME, JSON.stringify(draft)],
    ['ui/app.js', '// first'], ['ui/index.html', '<p>Calendar</p>']]) {
    const file = path.join(folder, relative);
    fs.writeFileSync(file, content);
    fs.utimesSync(file, oldTime, oldTime);
  }
  const result = await generation.finish({ ok: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(gate.records(session)[0]?.state, 'ready');
  let changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'create' });
  session.outputSnapshotAsync = async () => ({ ...await outputs.scanAsync(cwd, since, since, changes),
    pluginValidation: gate.records(session), fileChanges: changes });
  const cards = async view => runtime.decorate('check', await runtime.snapshotAsync(view))
    .filter(file => file.pluginDraft && file.pluginInstallable);
  const saved = await history.capture({ row: { cwd, id: session.sessionId, adapterId: 'pi' },
    journal: changes, verifiedTurn: true, snapshot: session.snapshot() });
  const counts = [(await cards(session)).length];
  for (const turnId of ['check-1', 'check-2']) {
    changes = { ...changes, turnId, files: [] };
    counts.push((await cards(session)).length);
  }
  counts.push((await cards({ cwd, historyArtifacts: history.view(cwd, saved, () => {}) })).length);
  assert.deepEqual(counts, [1, 1, 1, 1], 'creation, two self-checks and history must all offer installation');
  const [card] = await cards(session);
  assert.equal((await drafts.readSessionAsync(session, card.artifactId, app, undefined, card.pluginRevision)).ok, true);
  assert.equal(publicDraft(session)?.artifactId, card.artifactId);
  assert.deepEqual(await cards({ ...session }), [], 'a second handle cannot borrow the first session receipt');
  const member = path.join(folder, 'ui/app.js');
  fs.writeFileSync(member, '// other');
  fs.utimesSync(member, oldTime, oldTime);
  assert.deepEqual(await cards(session), [], 'a same-size resource replacement invalidates the checked revision');
  fs.writeFileSync(member, '// first');
  fs.utimesSync(member, oldTime, oldTime);
  assert.equal((await cards(session)).length, 1, 'restoring the checked bytes recovers the original revision');
  session.deliveryOwner = 'another-account';
  assert.deepEqual(await cards(session), [], 'changing the owner invalidates the session receipt');
});

test('a verified turn journal can surface a backdated draft for its first static check', async t => {
  const { cwd } = fixture(t), since = Date.now(), file = path.join(cwd, drafts.DRAFT_NAME);
  const journal = require('../main/conversation/file-change-journal');
  const before = await journal.snapshot(cwd), session = handle(cwd, since);
  fs.writeFileSync(file, JSON.stringify(body));
  const timestamp = new Date(since - 5000);
  fs.utimesSync(file, timestamp, timestamp);
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'initial' });
  const scan = await outputs.scanAsync(cwd, since, since, changes);
  const resumed = { ...await outputs.scanAsync(cwd, 0, since, changes), pluginSince: since };
  assert.equal((await candidates.collectAsync(cwd, resumed)).length, 1,
    'a resumed Pi conversation keeps the verified write even when its general inventory has no time limit');
  session.outputSnapshotAsync = async () => scan;
  assert.equal(gate.records(session).length, 0);
  const [card] = (await runtime.snapshotAsync(session)).items.filter(file => file.pluginDraft);
  assert.equal(card?.pluginValidation.state, 'ready');
  assert.equal(publicDraft(session)?.artifactId, card.artifactId, 'the verified package remains visible after the journal rotates');
  fs.writeFileSync(file, JSON.stringify({ ...body, version: '2.0.0' }));
  fs.utimesSync(file, timestamp, timestamp);
  assert.equal((await runtime.snapshotAsync(session)).items.some(file => file.pluginDraft), false,
    'stale proof cannot claim a different manifest with identical size and timestamp');
});

test('resource repairs refresh the public revision without changing draft identity or bypassing checksums', t => {
  const { cwd } = fixture(t), file = path.join(cwd, drafts.DRAFT_NAME);
  const expected = require('node:crypto').createHash('sha256').update('corrected resource').digest('hex');
  fs.writeFileSync(file, JSON.stringify({ ...body, resources: [{ ...body.resources[0], sha256: expected }] }));
  const session = handle(cwd), before = publicDraft(session), manifestTime = fs.statSync(file).mtimeMs;
  assert.equal(drafts.readSession(session, before.artifactId).ok, false);
  fs.writeFileSync(path.join(cwd, 'templates/report.md'), 'corrected resource');
  const after = publicDraft(session);
  assert.equal(fs.statSync(file).mtimeMs, manifestTime);
  assert.equal(after.artifactId, before.artifactId);
  assert.notEqual(after.pluginRevision, before.pluginRevision);
  assert.ok(after.pluginRevisionAt >= before.pluginRevisionAt);
  assert.equal(drafts.readSession(session, after.artifactId).ok, true);
  fs.writeFileSync(path.join(cwd, 'unrelated.md'), 'unrelated output');
  assert.equal(publicDraft(session).pluginRevision, after.pluginRevision);
  fs.writeFileSync(path.join(cwd, 'templates/report.md'), 'still invalid');
  assert.equal(drafts.readSession(session, after.artifactId).ok, false);
  assert.equal(publicDraft(handle(cwd, Date.now() + 1000)), undefined, 'resource repair cannot claim an older draft in a new chat');
});

test('large embedded drafts retain bounded metadata without tracking unused adjacent resource bytes', t => {
  const { cwd } = fixture(t);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify({ ...body,
    resources: [{ ...body.resources[0], content: 'a'.repeat(300_000), encoding: 'utf8' }] }));
  const before = publicDraft(handle(cwd));
  assert.equal(before.pluginName, body.name);
  fs.writeFileSync(path.join(cwd, 'templates/report.md'), 'changed external resource');
  const after = publicDraft(handle(cwd));
  assert.equal(after.pluginRevision, before.pluginRevision);
  assert.ok(JSON.stringify(after).length < 2000, 'resource bytes never enter renderer metadata');
});

for (const manifest of ['missing', 'invalid', 'unrelated']) {
  test('real filesystem draft remains installable with ' + manifest + ' delivery manifest', t => {
    const { cwd, app } = fixture(t);
    fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), '\uFEFF' + JSON.stringify(body));
    if (manifest !== 'missing') {
      fs.mkdirSync(path.join(cwd, '.soduwork'));
      fs.writeFileSync(path.join(cwd, '.soduwork/delivery.json'), manifest === 'invalid' ? '{' : JSON.stringify({
        schemaVersion: 1, deliverables: [{ path: 'templates/report.md', kind: 'document' }],
      }));
    }
    const session = handle(cwd);
    const shown = publicDraft(session);
    assert.ok(shown, 'draft is indexed independently of delivery.json');
    assert.equal(shown.pluginName, body.name);
    assert.equal(shown.pluginVersion, body.version);
    assert.equal(shown.relative, drafts.DRAFT_NAME);
    assert.equal(shown.path, undefined, 'renderer receives an opaque artifact ID, not a file reader');
    const read = drafts.readSession(session, shown.artifactId);
    assert.equal(read.ok, true, read.reason);
    const preview = personal.preflight(read.body);
    assert.equal(preview.ok, true);
    assert.equal(personal.catalog(app).some(item => item.key === body.key), false);
    const installed = personal.create(app, read.body).plugin;
    assert.equal(installed.name, body.name);
    assert.equal(Buffer.from(personal.exportDraft(app, installed.pluginId).resources[0].content, 'base64').toString(), '# {{title}}\n');
  });
}

test('draft identity survives reopened Pi and Runner-style snapshots and later unrelated output', t => {
  const { cwd } = fixture(t);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify(body));
  const first = publicDraft(handle(cwd));
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(cwd, drafts.DRAFT_NAME), past, past);
  fs.writeFileSync(path.join(cwd, 'later-result.md'), '# Later result');
  const reopened = handle(cwd, 0), shown = publicDraft(reopened);
  assert.equal(shown.artifactId, first.artifactId);
  assert.equal(drafts.readSession(reopened, shown.artifactId).ok, true);
});

test('an old install card reads the latest same-key revision in its own conversation', t => {
  const { cwd } = fixture(t);
  const oldPath = path.join(cwd, 'v1', drafts.DRAFT_NAME), newPath = path.join(cwd, 'v2', drafts.DRAFT_NAME);
  fs.mkdirSync(path.dirname(oldPath)); fs.mkdirSync(path.dirname(newPath));
  const inputs = [{ key: 'run_mode', type: 'select', options: [{ value: '每步人工确认（默认）', label: '每步人工确认（默认）' }], default: '每步人工确认' }];
  fs.writeFileSync(oldPath, JSON.stringify({ ...body, resources: [], inputs }));
  const old = new Date(Date.now() - 60000); fs.utimesSync(oldPath, old, old);
  const session = handle(cwd), staleCard = publicDraft(session);
  assert.throws(() => personal.preflight(drafts.readSession(session, staleCard.artifactId).body), /run_mode.*默认值不在选项/);
  inputs[0].default = inputs[0].options[0].value;
  fs.writeFileSync(newPath, JSON.stringify({ ...body, resources: [], version: '1.0.1', inputs }));
  const read = drafts.readSession(session, staleCard.artifactId);
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.body.version, '1.0.1');
  assert.equal(read.source.relative, 'v2/' + drafts.DRAFT_NAME);
  assert.equal(personal.preflight(read.body).ok, true);
  fs.writeFileSync(newPath, JSON.stringify({ ...body, resources: [], key: 'different-plugin', version: '1.0.2' }));
  const separate = drafts.readSession(session, staleCard.artifactId);
  assert.equal(separate.ok, true, separate.reason);
  assert.equal(separate.body.key, body.key, 'a shared display name cannot redirect to another plugin key');
  assert.equal(separate.body.version, '1.0.0');
});

test('a corrected same-path draft is read again from disk even if the caller holds an older snapshot', t => {
  const { cwd } = fixture(t), file = path.join(cwd, drafts.DRAFT_NAME);
  fs.writeFileSync(file, JSON.stringify({ ...body, resources: [], inputs: [{ key: 'run_mode', type: 'select',
    options: [{ value: 'confirm', label: '每步人工确认（默认）' }], default: '每步人工确认' }] }));
  const session = handle(cwd), indexed = runtime.snapshot(session), shown = publicDraft(session);
  assert.throws(() => personal.preflight(drafts.readSession(session, shown.artifactId, indexed).body), /默认值不在选项/);
  const displayedRevision = indexed.items.find(row => row.pluginDraft).pluginRevision;
  const corrected = JSON.parse(fs.readFileSync(file, 'utf8')); corrected.inputs[0].default = 'confirm';
  fs.writeFileSync(file, JSON.stringify(corrected));
  assert.equal(drafts.readSession(session, shown.artifactId, indexed, undefined, displayedRevision).ok, false);
  assert.equal(personal.preflight(drafts.readSession(session, shown.artifactId, indexed).body).ok, true);
});

for (const declared of [false, true]) {
  test('new conversation sharing author cwd does not inherit old draft' + (declared ? ' declared in old manifest' : ''), t => {
    const { cwd } = fixture(t);
    const file = path.join(cwd, drafts.DRAFT_NAME);
    fs.writeFileSync(file, JSON.stringify(body));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    if (declared) {
      fs.mkdirSync(path.join(cwd, '.soduwork'));
      fs.writeFileSync(path.join(cwd, '.soduwork/delivery.json'), JSON.stringify({
        schemaVersion: 1, deliverables: [{ path: drafts.DRAFT_NAME, kind: 'file' }],
      }));
    }
    const original = handle(cwd), originalId = publicDraft(original).artifactId;
    // File mtimes and Date.now() have different precision across platforms.
    // Keep all existing fixture files (including templates) before the new
    // conversation boundary, without relaxing the production ownership check.
    const freshSince = Date.now() + 1000;
    const fresh = handle(cwd, freshSince);
    assert.equal(fresh.outputSnapshot().files.length, 0);
    assert.equal(publicDraft(fresh), undefined);
    assert.equal(runtime.snapshot(fresh).items.some(item => item.name === drafts.DRAFT_NAME), false);
    assert.equal(drafts.readSession(fresh, originalId).ok, false);
    assert.equal(drafts.readRecent([fresh]).ok, false);
    assert.equal(publicDraft(handle(cwd, 0)).artifactId, originalId, 'author history retains its actual draft');
    fs.writeFileSync(file, JSON.stringify({ ...body, version: '1.0.1' }));
    const updated = new Date(freshSince + 1000);
    fs.utimesSync(file, updated, updated);
    assert.ok(publicDraft(fresh), 'newly written draft belongs to the new conversation');
  });
}

test('legacy snapshots without a time boundary never invent an unindexed root draft', t => {
  const { cwd } = fixture(t);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify(body));
  const legacy = { ...handle(cwd), outputSnapshot: () => ({ files: [] }) };
  assert.equal(publicDraft(legacy), undefined);
  assert.equal(drafts.readRecent([legacy]).ok, false);
});

test('plugin history scope prefers persisted session header and falls back to earliest dated message', () => {
  assert.equal(candidates.sessionSince({ getHeader: () => ({ timestamp: '2026-09-30T01:00:00Z' }),
    getEntries: () => [{ type: 'message', timestamp: '2026-09-30T02:00:00Z' }] }), Date.parse('2026-09-30T01:00:00Z'));
  assert.equal(candidates.sessionSince({ getEntries: () => [
    { type: 'message', timestamp: '2026-09-30T02:00:00Z' },
    { type: 'message', message: { timestamp: Date.parse('2026-09-30T01:00:00Z') } },
  ] }), Date.parse('2026-09-30T01:00:00Z'));
  assert.equal(candidates.sessionSince({ getEntries: () => [{ type: 'message', message: {} }] }), 0);
});

test('real Pi archives sharing cwd retain author draft but exclude it from reopened trial history', async t => {
  const { pathToFileURL } = require('node:url');
  const sdk = await import(pathToFileURL(path.join(__dirname, '../node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href);
  const { cwd, root } = fixture(t);
  const archiveDir = path.join(root, 'archives');
  const author = sdk.SessionManager.create(cwd, archiveDir);
  function persist(manager) {
    manager.appendMessage({ role: 'user', content: 'Fixture request', timestamp: Date.now() });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Fixture reply' }],
      api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop' });
  }
  persist(author);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify(body));
  const draftTime = new Date(candidates.sessionSince(author) + 1);
  fs.utimesSync(path.join(cwd, drafts.DRAFT_NAME), draftTime, draftTime);
  await new Promise(resolve => setTimeout(resolve, 10));
  const trial = sdk.SessionManager.create(cwd, archiveDir);
  persist(trial);
  function reopened(manager) {
    const saved = sdk.SessionManager.open(manager.getSessionFile());
    return { ...handle(cwd), outputSnapshot: () => ({ ...outputs.scan(cwd, 0, 0),
      pluginSince: candidates.sessionSince(saved) }) };
  }
  assert.ok(publicDraft(reopened(author)));
  assert.equal(publicDraft(reopened(trial)), undefined);
  fs.writeFileSync(path.join(cwd, 'ordinary-prior-report.md'), '# Other history');
  const old = new Date(Date.now() - 86400000);
  fs.utimesSync(path.join(cwd, 'ordinary-prior-report.md'), old, old);
  assert.ok(runtime.snapshot(reopened(trial)).items.some(item => item.name === 'ordinary-prior-report.md'),
    'general document recovery keeps its prior behavior');
});

for (const placement of ['assets', 'root']) test('canonical root draft survives bounded output scanning with resources in ' + placement, t => {
  const { cwd } = fixture(t);
  fs.mkdirSync(path.join(cwd, 'assets'));
  for (let i = 0; i < 75; i++) fs.writeFileSync(path.join(cwd,
    placement === 'assets' ? 'assets/' + i + '.txt' : 'a-resource-' + i + '.txt'), 'resource');
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify(body));
  const session = handle(cwd);
  assert.equal(session.outputSnapshot().truncated, true);
  // Direct files are now scanned before child resources. Keep a second case
  // that genuinely exhausts the root index, so the canonical fallback is tested.
  assert.equal(session.outputSnapshot().files.some(file => file.name === drafts.DRAFT_NAME), placement === 'assets');
  const shown = publicDraft(session);
  assert.ok(shown);
  assert.equal(drafts.readSession(session, shown.artifactId).ok, true);
  assert.equal(drafts.readRecent([session]).ok, true);
});

test('truncated fresh conversation index still excludes a pre-existing root draft', t => {
  const { cwd } = fixture(t);
  const file = path.join(cwd, drafts.DRAFT_NAME), old = new Date(Date.now() - 60_000);
  fs.writeFileSync(file, JSON.stringify(body));
  fs.utimesSync(file, old, old);
  const since = Date.now() - 1000;
  fs.mkdirSync(path.join(cwd, 'assets'));
  for (let i = 0; i < 75; i++) fs.writeFileSync(path.join(cwd, 'assets', i + '.txt'), 'new resource');
  const fresh = handle(cwd, since);
  assert.equal(fresh.outputSnapshot().truncated, true);
  assert.equal(fresh.outputSnapshot().since, since);
  assert.equal(publicDraft(fresh), undefined);
  assert.equal(drafts.readRecent([fresh]).ok, false);
});

test('only structurally identified plugin.json is indexed; unrelated JSON never becomes installable', t => {
  const { cwd } = fixture(t);
  const file = path.join(cwd, 'plugin.json');
  fs.writeFileSync(file, JSON.stringify({ name: 'regular application configuration' }));
  fs.writeFileSync(path.join(cwd, 'report.json'), JSON.stringify(body));
  assert.equal(publicDraft(handle(cwd)), undefined);
  fs.writeFileSync(file, JSON.stringify(body));
  const shown = publicDraft(handle(cwd));
  assert.equal(shown.relative, 'plugin.json');
  assert.equal(drafts.readSession(handle(cwd), shown.artifactId).ok, true);
});

for (const extension of ['soduwork-plugin', 'soduwork-plugin', 'soduwork-plugin']) {
  test('real exported ' + extension + ' package can be discovered and installed without the Hub', async t => {
    const { cwd, root } = fixture(t);
    const source = { getPath: () => path.join(root, 'source') };
    const target = { getPath: () => path.join(root, 'target') };
    const made = personal.create(source, { ...body, resources: [{ ...body.resources[0],
      encoding: 'utf8', content: '# {{title}}\n' }] }).plugin;
    await personal.exportToFile(source, { showSaveDialog: async () => ({ canceled: false,
      filePath: path.join(cwd, 'weekly.' + extension) }) }, made.pluginId);
    const shown = publicDraft(handle(cwd));
    assert.ok(shown);
    assert.equal(shown.pluginPackage, true);
    const read = drafts.readSession(handle(cwd), shown.artifactId);
    assert.equal(read.ok, true, read.reason);
    const installed = personal.create(target, read.body).plugin;
    assert.equal(installed.checksum, made.checksum);
  });
}

async function readCurrentCard(session, app) {
  const view = await runtime.viewSnapshotAsync(session);
  const cards = runtime.decorate(session.sessionId, view, session).filter(item => item.pluginDraft && !item.pluginSuperseded);
  assert.equal(cards.length, 1);
  const [card] = cards;
  return drafts.readSessionAsync(session, card.artifactId, app, undefined, card.pluginRevision);
}

async function exportInstalled(app, plugin, directory) {
  const archive = path.join(directory, plugin.key + '-' + plugin.version + '.soduwork-plugin');
  await personal.exportToFile(app, { showSaveDialog: async () => ({ canceled: false, filePath: archive }) }, plugin.pluginId);
  assert.ok(fs.statSync(archive).isFile());
  return archive;
}

function assertPage(read, version, html) {
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.body.version, version);
  const page = read.body.resources.find(row => row.path === 'ui/index.html');
  assert.equal(Buffer.from(page.content, 'base64').toString('utf8'), html);
}

for (const scenario of ['title edit', 'missing page', 'repaired page', 'export outside the workspace']) {
  test('installed archive and development manifest: ' + scenario, async t => {
    const { root, cwd, app } = fixture(t);
    const store = require('../main/app-settings-store.cjs');
    store.configure({ app, ownerOf: () => 'test-owner' });
    t.after(() => store.configure(undefined));
    const source = path.join(root, 'source');
    require('../../skills/app-developer/scripts/scaffold.cjs').scaffold({ out: source, key: 'version-selection', name: 'Original title' });
    const file = path.join(source, drafts.DRAFT_NAME);
    const body = require('../main/plugin-resources').collect(JSON.parse(fs.readFileSync(file, 'utf8')), file, source);
    const installed = personal.create(app, body).plugin;
    assert.equal(installed.version, '0.1.0');
    const { draft } = await require('../main/jiyong-edit-source.cjs').prepare({ app, pluginId: installed.pluginId, cwd });
    const before = fs.readFileSync(draft, 'utf8');
    assert.equal(JSON.parse(before).version, '0.1.1');
    const directory = path.dirname(draft);
    await exportInstalled(app, installed, scenario === 'export outside the workspace' ? root : directory);
    const page = path.join(directory, 'ui/index.html');
    const original = fs.readFileSync(page, 'utf8');
    const edited = original.replace('<title>Original title</title>', '<title>Edited title</title>');
    assert.notEqual(edited, original);
    const session = handle(cwd);
    let repairs = 0;
    const repair = async () => {
      repairs++;
      if (scenario === 'repaired page') fs.writeFileSync(page, edited);
      return { ok: true };
    };
    const turn = await gate.begin({ handle: session, app, repair });
    if (scenario === 'missing page' || scenario === 'repaired page') fs.renameSync(page, page + '.renamed');
    else fs.writeFileSync(page, edited);
    const result = await turn.finish({ ok: true });
    const [receipt] = gate.records(session);
    assert.equal(fs.readFileSync(draft, 'utf8'), before);
    const read = await readCurrentCard(session, app);
    if (scenario === 'missing page') {
      assert.equal(result.ok, false, 'the older package cannot satisfy the missing page');
      assert.equal(result.failureKind, 'plugin-validation');
      assert.ok(repairs > 0);
      assert.equal(read.ok, false);
    } else {
      assertPage(read, '0.1.1', edited);
      assert.equal(result.pluginValidation?.state, 'ready');
      assert.equal(repairs, scenario === 'repaired page' ? 1 : 0);
    }
    assert.equal(receipt.relative, path.relative(cwd, draft).split(path.sep).join('/'));
    assert.equal(receipt.revision, candidates.describe(cwd, { path: draft }).pluginRevision);
    assert.equal(receipt.state, scenario === 'missing page' ? 'invalid' : 'ready');
  });
}

for (const [version, tied] of [['1.0.0', false], ['1.1.0', false], ['1.1.0', true]]) {
  test('installed archive and source manifest: exported version ' + version + (tied ? ' with equal timestamps' : ''), async t => {
    const { cwd, app } = fixture(t);
    const page = 'ui/index.html', original = '<title>Source page</title>', updated = '<title>Packaged page</title>';
    fs.mkdirSync(path.join(cwd, 'ui'));
    fs.writeFileSync(path.join(cwd, page), original);
    const manifest = path.join(cwd, drafts.DRAFT_NAME);
    fs.writeFileSync(manifest, JSON.stringify({ ...body, resources: [{ path: page, kind: 'ui' }] }));
    const installed = personal.create(app, { ...body, version, resources: [{ path: page, kind: 'ui', encoding: 'utf8', content: updated }] }).plugin;
    const session = handle(cwd);
    const turn = await gate.begin({ handle: session, app });
    const archive = await exportInstalled(app, installed, cwd);
    if (tied) {
      const timestamp = new Date(1700000000000);
      fs.utimesSync(manifest, timestamp, timestamp);
      fs.utimesSync(archive, timestamp, timestamp);
    }
    const result = await turn.finish({ ok: true });
    assert.equal(result.ok, true, result.reason);
    assertPage(await readCurrentCard(session, app), version, version === body.version ? original : updated);
    if (tied) assertPage(await drafts.readRecentAsync([session], app), version, updated);
    if (version !== body.version) assert.equal(result.pluginValidation?.state, 'ready');
  });
}

test('an old archive card cannot bypass its corrected manifest after candidate merging', async t => {
  const { cwd, root } = fixture(t), source = { getPath: () => path.join(root, 'source') };
  const made = personal.create(source, { ...body, resources: [] }).plugin;
  const name = body.name + '-1.0.0.soduwork-plugin', archive = path.join(cwd, name);
  await personal.exportToFile(source, { showSaveDialog: async () => ({ canceled: false, filePath: archive }) }, made.pluginId);
  fs.mkdirSync(path.join(cwd, '.soduwork'));
  fs.writeFileSync(path.join(cwd, '.soduwork/delivery.json'), JSON.stringify({ schemaVersion: 1,
    deliverables: [{ path: name, kind: 'file', primary: true }] }));
  const session = handle(cwd), old = publicDraft(session);
  assert.equal(drafts.readSession(session, old.artifactId).ok, true);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify({ ...body, resources: [], version: '1.0.1' }));
  const result = drafts.readSession(session, old.artifactId);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.body.key, body.key);
  assert.equal(result.body.version, '1.0.1', 'verified archive key redirects the stale card to its corrected manifest');
});

test('draft access rejects in-progress turns, removed files, junctions and forged artifact IDs', t => {
  const { cwd, root } = fixture(t);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify(body));
  const session = handle(cwd), shown = publicDraft(session);
  assert.equal(drafts.readSession(session, '../' + drafts.DRAFT_NAME).ok, false);
  assert.equal(drafts.readSession({ ...session, inFlight: () => true }, shown.artifactId).ok, false);
  assert.equal(drafts.readRecent([{ ...session, inFlight: () => true }]).ok, false);
  fs.unlinkSync(path.join(cwd, drafts.DRAFT_NAME));
  assert.equal(drafts.readSession(session, shown.artifactId).ok, false);
  const outside = path.join(root, 'other-session');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, drafts.DRAFT_NAME), JSON.stringify(body));
  fs.symlinkSync(outside, path.join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const file = path.join(cwd, 'linked', drafts.DRAFT_NAME);
  const linked = { ...session, outputSnapshot: () => ({ files: [{ path: file, name: drafts.DRAFT_NAME }] }) };
  assert.equal(publicDraft(linked), undefined);
  assert.equal(drafts.readRecent([linked]).ok, false);
});

test('broken canonical drafts stay reachable and return an actionable parse error, not a false success', t => {
  const { cwd } = fixture(t);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), '{');
  const session = handle(cwd), shown = publicDraft(session);
  assert.ok(shown);
  const read = drafts.readSession(session, shown.artifactId);
  assert.equal(read.ok, false);
  assert.match(read.reason, /读取插件草稿失败/);
});

/* ── Plugin identity merge: one install card per plugin, revisions converge ── */

const draftRow = (dir, name, pluginName, at) => ({
  path: path.resolve(dir, name), name, at,
  pluginDraft: true, pluginPackage: /\.soduwork-plugin$/i.test(name),
  pluginName: pluginName || '', pluginVersion: '',
});

test('merge: same-directory archive collapses into its manifest as one candidate', () => {
  const merged = candidates.mergePluginCandidates([
    { path: 'C:\ws\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json', at: 200,
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', pluginVersion: '1.0.0' },
    { path: 'C:\ws\销售数据问答-1.0.0.soduwork-plugin', name: '销售数据问答-1.0.0.soduwork-plugin',
      at: 100, pluginDraft: true, pluginPackage: true, pluginName: '', pluginVersion: '' },
  ]);
  assert.equal(merged.length, 1, 'package beside its manifest never becomes a second card');
  assert.equal(merged[0].pluginName, '销售数据问答');
  assert.equal(merged[0].pluginIdentity, 'name:' + candidates.slugName('销售数据问答'));
  assert.equal(merged[0].pluginSuperseded, undefined);
});

test('merge: package name without its version tail matches the manifest slug', () => {
  assert.equal(candidates.packageSlug({ name: 'sales-qa-1.0.0.soduwork-plugin' }), 'sales-qa');
  assert.equal(candidates.packageSlug({ name: 'sales-qa-v2.3.soduwork-plugin' }), 'sales-qa');
  assert.equal(candidates.packageSlug({ name: '销售数据问答-1.0.0.soduwork-plugin' }), candidates.slugName('销售数据问答'));
});

test('merge: only a verified older archive loses to its colocated manifest', () => {
  const directory = path.resolve('workspace');
  const manifest = { path: path.join(directory, drafts.DRAFT_NAME), pluginKey: 'report', pluginName: 'Report', at: 10 };
  const archive = { path: path.join(directory, 'report.soduwork-plugin'), name: 'report.soduwork-plugin',
    relative: 'report.soduwork-plugin', pluginKey: 'report', pluginPackage: true, at: 20 };
  for (const [draftVersion, archiveVersion, older] of [
    ['0.10.0', '0.9.20', true], ['1.0.0', '1.0.0-rc.10', true],
    ['1.0.0-rc.10', '1.0.0-rc.2', true], ['1.0.0-rc.2', '1.0.0', false],
    ['1.0.0+first', '1.0.0+second', false], ['invalid', '1.0.0', false],
  ]) {
    const source = { ...manifest, pluginVersion: draftVersion };
    const pack = { ...archive, pluginVersion: archiveVersion };
    const current = candidates.mergePluginCandidates([source, pack]).filter(row => !row.pluginSuperseded);
    assert.deepEqual(current, [older ? source : pack], archiveVersion + ' beside ' + draftVersion);
    assert.equal(source.pluginDeliveryPaths, undefined, 'distinct packages do not become delivery aliases');
  }
  const source = { ...manifest, pluginVersion: '1.1.0' };
  const other = { ...archive, pluginKey: 'other', pluginVersion: '1.0.0' };
  assert.deepEqual(candidates.mergePluginCandidates([source, other]).filter(row => !row.pluginSuperseded), [source, other]);
});

test('merge: numeric plugin name remains distinct from its exported version suffix', () => {
  assert.equal(candidates.packageSlug({ name: 'excel-365-1.0.0.soduwork-plugin' }), 'excel-365');
  assert.equal(candidates.packageSlug({ name: 'report-2026-v2.3.soduwork-plugin' }), 'report-2026');
  const merged = candidates.mergePluginCandidates([
    draftRow('workspace', 'soduwork-plugin-draft.json', 'Excel 365', 200),
    draftRow('workspace', 'excel-365-1.0.0.soduwork-plugin', '', 100),
  ]);
  assert.equal(merged.length, 1, 'the numeric name must not produce a duplicate install card');
  assert.equal(merged[0].pluginIdentity, 'name:excel-365');
});

test('merge: unmatched archive in the same directory stays an honest standalone candidate', () => {
  const merged = candidates.mergePluginCandidates([
    { path: 'C:\ws\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', pluginVersion: '1.0.0' },
    { path: 'C:\ws\mystery-tool-2.0.0.soduwork-plugin', name: 'mystery-tool-2.0.0.soduwork-plugin',
      pluginDraft: true, pluginPackage: true, pluginName: '', pluginVersion: '' },
  ]);
  assert.equal(merged.length, 2, 'unrelated package is not silently swallowed');
  assert.ok(merged.every(row => row.pluginIdentity));
});

test('merge: a revision in another directory supersedes the older copy, newest stays current', () => {
  const old = candidates.mergePluginCandidates([
    { path: 'C:\ws\v1\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', pluginVersion: '1.0.0', at: 100 },
    { path: 'C:\ws\v2\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', pluginVersion: '1.1.0', at: 200 },
  ]);
  assert.equal(old.length, 2, 'older copy stays openable in the workspace');
  assert.equal(old.find(row => row.pluginVersion === '1.1.0').pluginSuperseded, undefined);
  assert.equal(old.find(row => row.pluginVersion === '1.0.0').pluginSuperseded, true);
  assert.equal(old[0].pluginIdentity, old[1].pluginIdentity);
});

test('merge: equal timestamps keep scan order so delivery-declared rows stay current', () => {
  const rows = candidates.mergePluginCandidates([
    { path: 'C:\ws\v1\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', at: 100 },
    { path: 'C:\ws\v2\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', pluginVersion: '2.0.0', at: 100 },
  ]);
  assert.equal(rows.filter(row => row.pluginSuperseded).length, 1);
  assert.equal(rows.find(row => !row.pluginSuperseded).path, 'C:\ws\v1\soduwork-plugin-draft.json',
    'first-scanned (delivery items come first) wins the tie');
});

test('merge: three generations collapse to one current and two superseded', () => {
  const rows = candidates.mergePluginCandidates([
    { path: 'C:\ws\v1\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', at: 100 },
    { path: 'C:\ws\v2\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', at: 200 },
    { path: 'C:\ws\v3\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', at: 300 },
  ]);
  assert.equal(rows.filter(row => row.pluginSuperseded).length, 2);
  assert.equal(rows.find(row => !row.pluginSuperseded).at, 300);
});

test('merge: distinct plugin names in different directories never merge', () => {
  const rows = candidates.mergePluginCandidates([
    { path: 'C:\ws\a\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '销售数据问答', at: 100 },
    { path: 'C:\ws\b\soduwork-plugin-draft.json', name: 'soduwork-plugin-draft.json',
      pluginDraft: true, pluginPackage: false, pluginName: '每周工作简报', at: 200 },
  ]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => !row.pluginSuperseded), 'different plugins never supersede each other');
});

test('end-to-end: real archive beside a real manifest is merged before the renderer sees it', t => {
  const { cwd } = fixture(t);
  fs.writeFileSync(path.join(cwd, drafts.DRAFT_NAME), JSON.stringify(body));
  const packaged = path.join(cwd, body.name + '-1.0.0.soduwork-plugin');
  fs.writeFileSync(packaged, 'PK\u0003\u0004 fake archive');
  const snapshot = handle(cwd).outputSnapshot();
  const collected = candidates.collect(cwd, snapshot);
  assert.equal(collected.filter(row => row.pluginPackage).length, 0,
    'same-directory package never reaches the item set as its own draft');
  const shown = publicDraft(handle(cwd));
  assert.ok(shown);
  assert.ok(shown.pluginDeliveryPaths.includes(path.basename(packaged)));
  assert.equal(shown.pluginIdentity, 'key:' + body.key);
  assert.equal(shown.pluginSuperseded, false, 'public artifact carries an explicit, not-undefined flag');
});


test('merge: stable package keys keep different plugins with the same display name separate', () => {
  const rows = candidates.mergePluginCandidates([
    { ...draftRow('one', 'soduwork-plugin-draft.json', 'Weekly report', 100), pluginKey: 'weekly-sales' },
    { ...draftRow('two', 'soduwork-plugin-draft.json', 'Weekly report', 200), pluginKey: 'weekly-finance' },
  ]);
  assert.equal(rows.filter(row => !row.pluginSuperseded).length, 2);
  assert.notEqual(rows[0].pluginIdentity, rows[1].pluginIdentity);
});


test('archive discovery stops inflation at the declared entry size', t => {
  const { cwd } = fixture(t);
  const zlib = require('node:zlib');
  const compressed = zlib.deflateRawSync(Buffer.alloc(1024 * 1024, 65));
  const name = Buffer.from('plugin.json'), header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(1, 22);
  header.writeUInt16LE(name.length, 26);
  const bytes = Buffer.concat([header, name, compressed]);
  assert.throws(() => require('../main/plugin-package-reader.cjs').readPersonalArchive(bytes), /无法解压/);
  const file = path.join(cwd, 'oversized.soduwork-plugin');
  fs.writeFileSync(file, bytes);
  const item = candidates.describe(cwd, { path: file });
  assert.equal(item.pluginName, '');
  assert.equal(item.pluginKey, '', 'invalid metadata cannot merge with another plugin');
});

test('reading a selected draft preserves its discovered manifest and resource revisions', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-read-revision-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const relative = 'ui/index.html';
  const resource = path.join(cwd, relative);
  const file = path.join(cwd, drafts.DRAFT_NAME);
  fs.mkdirSync(path.dirname(resource));
  fs.writeFileSync(resource, '<p>First</p>');
  const body = { template: 'method', name: 'Sample', resources: [{ path: relative, kind: 'ui' }] };
  fs.writeFileSync(file, JSON.stringify(body));
  const select = () => ({ handle: { cwd }, file: candidates.describe(cwd, { path: file }) });
  const selected = select();
  const readSelected = candidate => drafts.readCandidate(candidate, undefined, { verifyRevision: true });
  const read = fs.readSync;
  let saving = true;
  const finalSave = t.mock.method(fs, 'readSync', (...args) => {
    const count = read(...args);
    if (saving && args[1].toString() === '<p>First</p>') {
      saving = false;
      fs.writeFileSync(resource, '<p>Complete</p>');
    }
    return count;
  });
  const busy = readSelected(selected);
  finalSave.mock.restore();
  assert.equal(saving, false);
  assert.equal(busy.code, 'EAGAIN');
  assert.equal(readSelected(selected).ok, false, 'a later stable version still needs a new selection');
  const fresh = select();
  const current = readSelected(fresh);
  assert.equal(current.ok, true, current.reason);
  assert.equal(Buffer.from(current.body.resources[0].content, 'base64').toString(), '<p>Complete</p>');
  fs.writeFileSync(file, JSON.stringify({ ...body, name: 'Changed' }));
  assert.equal(readSelected(fresh).ok, false);
});
