'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const gate = require('../main/pi-session/plugin-generation-gate.cjs');
const outputs = require('../main/pi-session/outputs');
const delivery = require('../main/conversation/delivery-contract');
const cache = require('../main/app-resource-cache.cjs');
const body = { template: 'method', key: 'ideas', name: 'Ideas', version: '1.0.0',
  description: 'Collect ideas', instructions: 'Collect ideas and produce an HTML report.' };
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-authoring-completion-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'soduwork-plugin-draft.json');
  const manifest = path.join(cwd, '.soduwork/delivery.json');
  let reply;
  const handle = { cwd, sessionId: 'synthetic', deliveryOwner: { account: 'fixture' },
    outputSnapshot() {
      const observed = outputs.scan(cwd, 0, Date.now() - 5000);
      return reply ? delivery.fromReply(cwd, reply, observed) : observed;
    } };
  const report = (source = 'manifest', presentation = 'artifacts') => {
    fs.writeFileSync(path.join(cwd, 'report.html'), '<!doctype html><h1>Ideas</h1>');
    if (source === 'conversation') {
      reply = { messages: [{ role: 'user', text: 'Build a plugin' },
        { role: 'assistant', text: '[Preview](report.html)' }] };
      assert.equal(handle.outputSnapshot().delivery.source, 'conversation');
    }
    if (source === 'manifest') {
      fs.mkdirSync(path.dirname(manifest), { recursive: true });
      fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, presentation,
        deliverables: [{ path: 'report.html' }] }));
    }
  };
  return { cwd, file, manifest, handle, report, write: (name = file) => fs.writeFileSync(name, JSON.stringify(body)),
    begin: options => gate.begin({ handle, selectedPluginIds: ['local:plugin-builder'], ...options }) };
}
test.after(() => cache.close());
const appSelection = { selectedPluginIds: ['local:app-developer'] };
function packagePage(f) {
  const entry = 'ui/index.html';
  fs.mkdirSync(path.join(f.cwd, 'ui'), { recursive: true });
  fs.copyFileSync(path.join(f.cwd, 'report.html'), path.join(f.cwd, entry));
  fs.writeFileSync(f.file, JSON.stringify({ ...body, template: 'app',
    ...JSON.parse(require('../main/plugin-builder-plugin.cjs').packagedUiExample),
    resources: [{ path: entry, kind: 'ui' }] }));
}
for (const source of ['manifest', 'inferred', 'conversation']) test(
  'App Developer packages the ' + source + ' HTML follow-up into a revision-checked installation card', async t => {
    const f = fixture(t), repairs = [];
    const options = { ...appSelection, repair: async (prompt, metadata) => {
      repairs.push({ prompt, metadata });
      packagePage(f);
      return { ok: true };
    } };
    const question = await f.begin(options);
    assert.equal((await question.finish({ ok: true })).ok, true);
    assert.equal(repairs.length, 0, 'clarification alone must not create a package');
    // Pi supplies the effective creator ID again when the next message inherits it.
    const turn = await f.begin(options);
    f.report(source);
    const page = fs.readFileSync(path.join(f.cwd, 'report.html'));
    assert.deepEqual(await gate.inspect({ handle: f.handle, snapshot: f.handle.outputSnapshot() }), []);
    assert.equal(repairs.length, 0, 'reading a preview cannot invoke a repair');
    const result = await turn.finish({ ok: true });
    assert.equal(result.ok, true, result.reason);
    assert.equal(repairs.length, 1);
    assert.equal(repairs[0].metadata.recordUser, false);
    assert.match(repairs[0].prompt, /soduwork-plugin-draft\.json/);
    assert.match(repairs[0].prompt, /template.{0,24}app/i);
    assert.doesNotMatch(repairs[0].prompt, /requested reusable method|Use only method, connector or workflow/);
    const runtime = require('../main/conversation/artifact-runtime');
    const cards = runtime.decorate('app-turn', await runtime.snapshotAsync(f.handle)).filter(row => row.pluginInstallable);
    assert.equal(cards.length, 1);
    const [card] = cards;
    const read = await require('../main/pi-session/plugin-draft').readSessionAsync(
      f.handle, card.artifactId, { getPath: () => f.cwd }, undefined, card.pluginRevision);
    assert.equal(read.ok, true, read.reason);
    assert.equal(read.body.template, 'app');
    const resource = read.body.resources.find(row => row.path === 'ui/index.html');
    assert.deepEqual(Buffer.from(resource.content, resource.encoding), page);
    assert.deepEqual(fs.readFileSync(path.join(f.cwd, 'report.html')), page);
    const [receipt] = gate.records(f.handle);
    assert.equal(receipt.authoring, 'app');
    assert.equal(receipt.revision, card.pluginRevision);
    assert.equal(receipt.checksum, require('../main/personal-plugins').build(read.body).checksum);
  });

test('App Developer requires a new package revision for an outside HTML update, but not for an unchanged preview', async t => {
  const f = fixture(t);
  f.report('inferred');
  packagePage(f);
  const repairs = [];
  const options = { ...appSelection, repair: async prompt => {
    repairs.push(prompt);
    packagePage(f);
    return { ok: true };
  } };
  const unchanged = await f.begin(options);
  assert.equal((await unchanged.finish({ ok: true })).ok, true);
  assert.equal(repairs.length, 0);
  const turn = await f.begin(options);
  fs.appendFileSync(path.join(f.cwd, 'report.html'), '<p>New level</p>');
  const result = await turn.finish({ ok: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(repairs.length, 1);
  assert.match(fs.readFileSync(path.join(f.cwd, 'ui/index.html'), 'utf8'), /New level/);
  assert.equal(gate.records(f.handle).find(row => row.relative === path.basename(f.file))?.state, 'ready');
});

for (const scenario of ['stale manifest', 'truncated inventory']) {
  test('App Developer catches a new page hidden by a ' + scenario, async t => {
    const f = fixture(t);
    if (scenario === 'stale manifest') {
      fs.writeFileSync(path.join(f.cwd, 'notes.txt'), 'Previous delivery');
      fs.mkdirSync(path.dirname(f.manifest));
      fs.writeFileSync(f.manifest, JSON.stringify({ schemaVersion: 1, deliverables: [{ path: 'notes.txt' }] }));
    } else {
      for (let i = 0; i < 65; i++) fs.writeFileSync(path.join(f.cwd, 'a' + i + '.txt'), 'Earlier output');
    }
    const repair = t.mock.fn(async () => { packagePage(f); return { ok: true }; });
    const turn = await f.begin({ ...appSelection, repair });
    f.report('inferred');
    assert.ok(!f.handle.outputSnapshot().delivery.items.some(item => item.relative === 'report.html'));
    const result = await turn.finish({ ok: true });
    assert.equal(result.ok, true, result.reason);
    assert.equal(repair.mock.callCount(), 1);
    assert.ok(gate.records(f.handle).some(row => row.state === 'ready' && row.authoring === 'app'));
  });
}
test('App Developer compares overflow pages even when the file clock lags the turn', async t => {
  const f = fixture(t);
  for (let i = 0; i < 65; i++) fs.writeFileSync(path.join(f.cwd, 'a' + i + '.txt'), 'Previous output');
  const old = path.join(f.cwd, 'previous.html');
  fs.writeFileSync(old, 'Previous page');
  const stamp = new Date(Date.now() - 500);
  fs.utimesSync(old, stamp, stamp);
  const repair = t.mock.fn(async () => { packagePage(f); return { ok: true }; });
  const turn = await f.begin({ ...appSelection, repair });
  f.report('inferred');
  fs.utimesSync(path.join(f.cwd, 'report.html'), stamp, stamp);
  const snapshot = f.handle.outputSnapshot();
  assert.ok(snapshot.truncated);
  assert.ok(!snapshot.files.some(file => file.name.endsWith('.html')));
  const result = await turn.finish({ ok: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(repair.mock.callCount(), 1);
  assert.ok(gate.records(f.handle).some(row => row.state === 'ready' && row.authoring === 'app'));
  const unchanged = await f.begin({ ...appSelection, repair });
  assert.equal((await unchanged.finish({ ok: true })).ok, true);
  assert.equal(repair.mock.callCount(), 1, 'unchanged pages must not trigger another repair');
});
test('a first-turn page can predate the fresh session clock without overflowing the index', async t => {
  const f = fixture(t);
  const since = Date.now() - 250;
  f.handle.outputSnapshot = () => outputs.scan(f.cwd, since, since);
  const repair = t.mock.fn(async () => { packagePage(f); return { ok: true }; });
  const turn = await f.begin({ ...appSelection, repair });
  f.report('inferred');
  const stamp = new Date(since - 250);
  fs.utimesSync(path.join(f.cwd, 'report.html'), stamp, stamp);
  assert.equal(f.handle.outputSnapshot().files.length, 0);
  const result = await turn.finish({ ok: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(repair.mock.callCount(), 1);
});
test('crossing the display limit must not claim a page from before this session', async t => {
  const f = fixture(t);
  const since = Date.now() - 100;
  f.report('inferred');
  const stamp = new Date(since - 500);
  fs.utimesSync(path.join(f.cwd, 'report.html'), stamp, stamp);
  f.handle.outputSnapshot = () => outputs.scan(f.cwd, since, since);
  assert.equal(f.handle.outputSnapshot().files.length, 0);
  const repair = t.mock.fn(async () => ({ ok: true }));
  const turn = await f.begin({ ...appSelection, repair });
  for (let i = 0; i < 65; i++) fs.writeFileSync(path.join(f.cwd, 'a' + i + '.txt'), 'Notes');
  assert.ok(f.handle.outputSnapshot().truncated);
  assert.equal((await turn.finish({ ok: true })).ok, true);
  assert.equal(repair.mock.callCount(), 0);
});
test('an overflow scan cannot promote a page rejected by the turn receipt', async t => {
  const f = fixture(t);
  const repair = t.mock.fn(async () => ({ ok: true }));
  const turn = await f.begin({ ...appSelection, repair });
  f.report('inferred');
  const snapshot = f.handle.outputSnapshot();
  f.handle.outputSnapshot = () => ({ ...snapshot, truncated: true,
    files: snapshot.files.map(file => ({ ...file, unverifiedTurnReceipt: true })) });
  assert.equal((await turn.finish({ ok: true })).ok, true);
  assert.equal(repair.mock.callCount(), 0);
});
test('an unrelated version bump cannot deliver a changed HTML preview, but a rename can stand alone', async t => {
  const f = fixture(t);
  f.report('inferred');
  packagePage(f);
  const update = patch => fs.writeFileSync(f.file, JSON.stringify({ ...JSON.parse(fs.readFileSync(f.file)), ...patch }));
  const rename = await f.begin(appSelection);
  update({ name: 'New title', version: '1.0.1' });
  assert.equal((await rename.finish({ ok: true })).ok, true);
  const repair = t.mock.fn(async () => { packagePage(f); return { ok: true }; });
  const turn = await f.begin({ ...appSelection, repair });
  fs.appendFileSync(path.join(f.cwd, 'report.html'), '<p>Latest</p>');
  update({ version: '1.0.2' });
  const result = await turn.finish({ ok: true });
  assert.equal(result.ok, true, result.reason);
  assert.equal(repair.mock.callCount(), 1);
  assert.match(fs.readFileSync(path.join(f.cwd, 'ui/index.html'), 'utf8'), /Latest/);
});

test('reordering resources and re-encoding unchanged bytes do not package a newer preview', async t => {
  const f = fixture(t);
  f.report('inferred');
  packagePage(f);
  const draft = JSON.parse(fs.readFileSync(f.file));
  const script = { path: 'ui/main.js', kind: 'ui', content: 'start()', encoding: 'utf8' };
  draft.resources.push(script);
  fs.writeFileSync(f.file, JSON.stringify(draft));
  const turn = await f.begin(appSelection);
  fs.appendFileSync(path.join(f.cwd, 'report.html'), '<p>New content</p>');
  script.encoding = 'base64';
  script.content = Buffer.from('start()').toString('base64');
  draft.resources.reverse();
  fs.writeFileSync(f.file, JSON.stringify(draft));
  const result = await turn.finish({ ok: true });
  assert.equal(result.failureKind, 'plugin-validation');
  assert.match(result.reason, /new HTML preview/);
});

test('a paused HTML obligation can be carried to a fresh gate without replaying a repair', async t => {
  const f = fixture(t);
  const turn = await f.begin({ ...appSelection, pauseConfirmed: () => true });
  f.report('inferred');
  await turn.finish({ ok: true, snapshot: { execution: { paused: true } } });
  assert.equal(turn.requiresAppDraft(), true);
  const resumed = await f.begin({ ...appSelection, requireAppDraft: turn.requiresAppDraft() });
  assert.equal((await resumed.finish({ ok: true })).failureKind, 'plugin-validation');
});

test('restoring the old app cannot satisfy a new page delivery', async t => {
  const f = fixture(t);
  f.report('inferred');
  packagePage(f);
  const original = fs.readFileSync(f.file);
  const repair = t.mock.fn(async () => { fs.writeFileSync(f.file, original); return { ok: true }; });
  const turn = await f.begin({ ...appSelection, repair });
  fs.appendFileSync(path.join(f.cwd, 'report.html'), '<p>More content</p>');
  f.write();
  const result = await turn.finish({ ok: true });
  assert.equal(result.failureKind, 'plugin-validation');
  assert.equal(repair.mock.callCount(), 2);
  assert.match(result.reason, /no new or updated/);
  const [originalCard] = await gate.inspect({ handle: f.handle, snapshot: f.handle.outputSnapshot() });
  assert.equal(originalCard.state, 'ready', 'the older version still passes inspection for its own revision');
});
for (const state of ['invalid', 'pending']) {
  test('missing app diagnostics preserve the ' + state + ' check for the original draft', async t => {
    const f = fixture(t);
    const first = await f.begin(appSelection);
    f.write();
    await first.finish({ ok: true, paused: state === 'pending' });
    const [previous] = gate.records(f.handle);
    assert.equal(previous.state, state);
    const repair = async () => ({ ok: true });
    const turn = await f.begin({ ...appSelection, repair });
    f.report('inferred');
    assert.equal((await turn.finish({ ok: true })).failureKind, 'plugin-validation');
    const entries = [];
    gate.persistRejections(f.handle, { appendCustomEntry: (customType, data) => entries.push({ type: 'custom', customType, data }) });
    const reopened = { ...f.handle };
    gate.restoreRejections(reopened, entries);
    const [restored] = await gate.inspect({ handle: reopened, snapshot: reopened.outputSnapshot() });
    assert.equal(restored.revision, previous.revision);
    assert.equal(restored.authoring, 'app');
    assert.equal(restored.state, 'invalid');
  });
}
test('a provider failure after writing a method cannot bypass the app check', async t => {
  const f = fixture(t);
  const turn = await f.begin({ ...appSelection, repair: async () => {
    f.write();
    return { ok: false, failureKind: 'model-request' };
  } });
  f.report('inferred');
  assert.equal((await turn.finish({ ok: true })).failureKind, 'model-request');
  const [checked] = await gate.inspect({ handle: f.handle, snapshot: f.handle.outputSnapshot() });
  assert.equal(checked.authoring, 'app');
  assert.equal(checked.state, 'invalid');
});

test('App Developer cannot replace the missing app with a valid method across a pause or exceed two repairs', async t => {
  const f = fixture(t), logicalOwner = {}, attempts = [];
  const repair = async (_prompt, { attempt }) => {
    attempts.push(attempt);
    f.write();
    return { ok: true, paused: attempt === 1 };
  };
  const start = await f.begin({ ...appSelection, logicalOwner, repair });
  f.report('inferred');
  assert.equal((await start.finish({ ok: true })).paused, true);
  const resumed = await gate.begin({ handle: f.handle, logicalOwner, repair });
  const result = await resumed.finish({ ok: true });
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'plugin-validation');
  assert.equal(result.retrySafe, false);
  assert.equal(gate.records(f.handle)[0].state, 'invalid');
  assert.equal(gate.records(f.handle)[0].authoring, 'app');
});

for (const source of ['manifest', 'inferred', 'conversation']) test(source + ' HTML authoring completion creates and validates the missing package in the same turn', async t => {
  const f = fixture(t); let calls = 0;
  const turn = await f.begin({ repair: async (prompt, options) => {
    calls++; assert.match(prompt, /Create soduwork-plugin-draft.json/);
    assert.match(prompt, /Do not install/); assert.equal(options.recordUser, false);
    f.write(); return { ok: true };
  } });
  f.report(source); const preview = fs.readFileSync(path.join(f.cwd, 'report.html'));
  const result = await turn.finish({ ok: true });
  assert.equal(result.ok, true); assert.equal(calls, 1);
  assert.equal(gate.records(f.handle)[0].state, 'ready');
  assert.deepEqual(fs.readFileSync(path.join(f.cwd, 'report.html')), preview);
});
test('running authoring previews remain readable without starting a repair until successful completion', async t => {
  const f = fixture(t); let calls = 0;
  const turn = await f.begin({ repair: async () => { calls++; f.write(); return { ok: true }; } });
  f.report('inferred');
  for (let read = 0; read < 2; read++) {
    const snapshot = f.handle.outputSnapshot();
    assert.equal(snapshot.delivery.items[0].kind, 'website');
    assert.deepEqual(await gate.inspect({ handle: f.handle, snapshot }), []);
    assert.equal(calls, 0); assert.equal(fs.existsSync(f.file), false);
  }
  assert.equal((await turn.finish({ ok: true })).ok, true);
  assert.equal(calls, 1);
});
test('changed inferred HTML requires a plugin but unchanged inherited previews do not', async t => {
  for (const changed of [false, true]) {
    const f = fixture(t); let calls = 0;
    f.report('inferred');
    const turn = await f.begin({ repair: async () => { calls++; f.write(); return { ok: true }; } });
    if (changed) fs.appendFileSync(path.join(f.cwd, 'report.html'), '<p>New preview</p>');
    assert.equal((await turn.finish({ ok: true })).ok, true);
    assert.equal(calls, changed ? 1 : 0);
  }
});
test('inferred HTML in a source workspace cannot replace the final plugin package', async t => {
  const f = fixture(t); let calls = 0;
  fs.writeFileSync(path.join(f.cwd, 'package.json'), '{}');
  const turn = await f.begin({ repair: async () => { calls++; f.write(); return { ok: true }; } });
  f.report('inferred');
  assert.equal(f.handle.outputSnapshot().delivery.items.length, 0, 'source HTML is intentionally omitted from inferred final artifacts');
  assert.equal((await turn.finish({ ok: true })).ok, true);
  assert.equal(calls, 1);
});
for (const source of ['manifest', 'inferred', 'conversation']) test(source + ' missing package repair stays bounded when the model deletes its completion evidence', async t => {
  const f = fixture(t); let calls = 0;
  const turn = await f.begin({ repair: async () => {
    calls++; fs.rmSync(source === 'manifest' ? f.manifest : path.join(f.cwd, 'report.html'), { force: true }); return { ok: true };
  } });
  f.report(source); const result = await turn.finish({ ok: true });
  assert.equal(calls, 2); assert.equal(result.ok, false); assert.equal(result.retrySafe, false);
  assert.equal(result.failureKind, 'plugin-validation');
  assert.equal(gate.records(f.handle)[0].state, 'invalid');
});
test('repair accepts a recognized alternative draft name and validates its real bytes', async t => {
  const f = fixture(t), alternate = path.join(f.cwd, 'plugin.json');
  const turn = await f.begin({ repair: async () => { f.write(alternate); return { ok: true }; } });
  f.report(); const result = await turn.finish({ ok: true });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(gate.records(f.handle).map(row => [row.relative, row.state]), [['plugin.json', 'ready']]);
});
for (const scenario of ['ordinary', 'cleared-selection', 'inferred-non-html', 'summary', 'clarification', 'existing-draft', 'unchanged-delivery']) {
  test(scenario + ' does not create an unsolicited missing-package repair', async t => {
    const f = fixture(t); let calls = 0;
    if (scenario === 'existing-draft') f.write();
    if (scenario === 'unchanged-delivery') f.report();
    const turn = await f.begin({ selectedPluginIds: ['ordinary', 'cleared-selection'].includes(scenario) ? [] : ['local:plugin-builder'],
      repair: async () => { calls++; return { ok: true }; } });
    if (scenario === 'inferred-non-html') fs.writeFileSync(path.join(f.cwd, 'notes.txt'), 'Clarification notes');
    else if (scenario === 'summary') f.report('manifest', 'summary');
    else if (!['clarification', 'unchanged-delivery'].includes(scenario)) f.report();
    assert.equal((await turn.finish({ ok: true })).ok, true);
    assert.equal(calls, 0);
  });
}
for (const source of ['manifest', 'inferred', 'conversation']) for (const result of [{ ok: true, cancelled: true }, { ok: false, failureKind: 'model-request' }, { ok: true, paused: true }]) {
  test('non-completed model result does not repair a missing package: ' + JSON.stringify(result), async t => {
    const f = fixture(t); let calls = 0;
    const turn = await f.begin({ repair: async () => { calls++; } });
    f.report(source); assert.deepEqual(await turn.finish(result), result); assert.equal(calls, 0);
  });
}
test('account or permission cancellation during missing-package repair cannot publish readiness', async t => {
  for (const boundary of ['account', 'permission']) {
    const f = fixture(t); let cancelled = false;
    const turn = await f.begin({ cancelled: () => cancelled, repair: async () => {
      f.write(); if (boundary === 'account') f.handle.deliveryOwner = { account: 'other' }; else cancelled = true;
      return { ok: true };
    } });
    f.report(); assert.equal((await turn.finish({ ok: true })).cancelled, true);
    assert.notEqual(gate.records(f.handle)[0]?.state, 'ready');
  }
});
