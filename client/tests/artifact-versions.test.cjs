'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const journal = require('../main/conversation/file-change-journal');
const history = require('../main/conversation/device-history-artifacts.cjs');
const storage = require('../main/conversation/device-artifact-archive.cjs');
const versions = require('../main/conversation/artifact-versions.cjs');

test('a plain conversation has no artifact versions and still checks access', async () => {
  let closed = false;
  const provider = versions.createReaderProvider('', 'text-only', undefined, () => {
    if (closed) throw Error('closed');
  });
  assert.deepEqual(await provider('list'), []);
  assert.deepEqual(await provider(), []);
  assert.deepEqual(await provider(new Set(['missing'])), []);
  closed = true;
  assert.throws(() => provider('list'), /closed/);
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-version-')));
  const profile = path.join(root, 'profile'), workspace = path.join(root, 'project'), id = 'chat-1';
  fs.mkdirSync(profile); fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceKey = crypto.randomUUID();
  const draft = require('../main/conversation/delivery-workspace.cjs').allocate(workspace, workspaceKey);
  const cwd = require('../main/conversation/delivery-workspace.cjs').ensure(workspace, draft);
  const guard = () => {};
  let saved;
  async function deliver(turnId, files, snapshot, adapterId = 'pi') {
    const before = await journal.snapshot(cwd);
    for (const [relative, text] of Object.entries(files)) {
      const target = path.join(cwd, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    const change = journal.compare(before, await journal.snapshot(cwd), { turnId });
    const next = await history.capture({ row: { id, cwd, adapterId }, previous: saved, journal: change, verifiedTurn: true, snapshot });
    const captured = await storage.preserve(profile, id, next, saved, guard);
    await storage.retire(profile, id, saved?.archive, captured.archive, true);
    saved = captured;
    return captured.archive;
  }
  return { root, profile, id, workspace, workspaceKey, guard, cwd, deliver, get saved() { return saved; } };
}

test('ordinary website exports retain pages reached through dynamic navigation', async t => {
  const f = fixture(t);
  const archive = await f.deliver('website', {
    'index.html': '<script>function go(page) { location.href = page + ".html"; }</script><button onclick="go(1)">Next</button>',
    '1.html': '<h1>Page one</h1>',
  }, { messages: [
    { role: 'user', submissionId: 'website', text: 'Build a multi-page website.' },
    { role: 'assistant', text: '[Open site](index.html)' },
  ] });
  const copies = await versions.exportTurn({ ...f, archive, turnId: 'website' });
  assert.deepEqual(copies.map(copy => path.basename(copy.path)).sort(), ['1.html', 'index.html']);
});

test('automatic report copies keep dependencies and leave research materials in the archive', async t => {
  const f = fixture(t);
  const snapshot = { messages: [
    { role: 'user', submissionId: 'report', text: 'Create an HTML report.' },
    { role: 'assistant', text: 'Ready: [report](report.html)' },
  ] };
  const archive = await f.deliver('report', {
    'report.html': '<link rel="stylesheet" href="style.css"><a href="UPSTREAM.md">Reference</a>',
    'style.css': 'h1{color:blue}', 'SKILL.md': '# Method', 'UPSTREAM.md': '# Source', 'notes.md': '# Notes',
  }, snapshot);
  assert.equal(archive.versions.length, 5);
  const copies = await versions.exportTurn({ ...f, archive, turnId: 'report' });
  assert.deepEqual(copies.map(copy => path.basename(copy.path)).sort(), ['UPSTREAM.md', 'report.html', 'style.css']);
});

test('runner reports outrank research examples, while a named example stays deliverable', async t => {
  const f = fixture(t);
  const files = { 'report.html': 'Analysis', 'examples/index.html': 'Demo', 'SKILL.md': '# Skill', 'UPSTREAM.md': '# Source' };
  const archive = await f.deliver('research', files, { messages: [
    { role: 'user', submissionId: 'research', text: 'Write an HTML analysis report' },
    { role: 'assistant', text: 'Done.' },
  ] }, 'codex');
  assert.deepEqual(archive.versions.filter(row => row.metadata.primary).map(row => row.relative), ['report.html']);
  const copies = await versions.exportTurn({ ...f, archive, turnId: 'research' });
  assert.deepEqual(copies.map(copy => path.basename(copy.path)), ['report.html']);
  const next = await f.deliver('demo', { 'report.html': 'Update', 'examples/index.html': 'Example' }, { messages: [
    { role: 'user', submissionId: 'demo', text: 'Show both the example and the report.' },
    { role: 'assistant', text: '[Example](examples/index.html) [Report](report.html)' },
  ] }, 'claude');
  const primary = next.versions.filter(row => row.turnId === 'demo' && row.metadata.primary);
  assert.deepEqual(primary.map(row => row.relative).sort(), ['examples/index.html', 'report.html']);
});

test('explicitly requested and linked Markdown remains independently deliverable beside a report', async t => {
  const f = fixture(t);
  const archive = await f.deliver('both', { 'report.html': '<h1>Report</h1>', 'SKILL.md': '# Method' }, {
    messages: [{ role: 'user', submissionId: 'both', text: 'Create report.html and SKILL.md' },
      { role: 'assistant', text: '[Report](report.html) [Method](SKILL.md)' }],
  });
  assert.deepEqual(archive.versions.filter(row => row.metadata.primary).map(row => row.relative).sort(), ['SKILL.md', 'report.html']);
});

for (const phase of ['probe', 'page', 'denied', 'changed files', 'history', 'replica', 'closed']) {
  test('live archived website authorization during HTTP delivery: ' + phase, async t => {
    const runtime = require('../main/conversation/artifact-runtime');
    const f = fixture(t), ref = 'preview-' + phase;
    const html = '<link rel="stylesheet" href="style.css"><h1>Original</h1>';
    const archive = await f.deliver('one', { 'index.html': html, 'style.css': 'body{color:red}' });
    const page = archive.versions.find(file => file.relative === 'index.html');
    const handle = { cwd: f.cwd, historyPreview: phase === 'history', localReplica: phase === 'replica' };
    let reads = 0, finalized = false, revoked = false;
    runtime.bindTurnArchives(handle, () => {
      const attempt = ++reads;
      if (attempt === 2 && phase === 'closed') runtime.closeRef(ref);
      const rows = attempt === 2 && phase === 'changed files' ? [page] : archive.versions;
      return versions.readers(f.profile, f.id, { versions: rows }, f.guard, async () => {
        if (revoked || finalized && phase === 'denied') throw Error('Access denied');
        if (finalized && attempt === 1) throw Object.assign(Error('Archive changed'), { code: 'ARTIFACT_VERSION_CHANGED' });
      });
    });
    t.after(() => runtime.closeRef(ref));
    if (phase === 'probe') {
      const http = require('node:http'), get = http.get;
      t.mock.method(http, 'get', (...args) => {
        finalized = true;
        return get(...args);
      }, { times: 1 });
    }
    const result = await runtime.preview(handle, ref, 'version:' + page.versionId);
    assert.ok(result.ok, result.reason);
    finalized = true;
    if (phase === 'closed') {
      await assert.rejects(fetch(result.url));
      assert.equal(reads, 2);
      return;
    }
    if (phase !== 'probe' && phase !== 'page') {
      assert.equal((await fetch(result.url)).status, 404);
      assert.equal(reads, phase === 'changed files' ? 2 : 1);
      return;
    }
    const responses = await Promise.all([fetch(result.url), fetch(new URL('style.css', result.url))]);
    assert.equal(await responses[0].text(), html);
    assert.equal(await responses[1].text(), 'body{color:red}');
    assert.equal(reads, 2);
    revoked = true;
    assert.equal((await fetch(result.url)).status, 404);
    assert.equal(reads, 2);
  });
}

test('explicit dependency rows cannot publish a pending resource under a completed page owner', async t => {
  const f = fixture(t), before = await journal.snapshot(f.cwd);
  fs.writeFileSync(path.join(f.cwd, 'index.html'), '<link rel="stylesheet" href="page.css"><h1>Ready</h1>');
  fs.writeFileSync(path.join(f.cwd, 'page.css'), 'body{color:red}');
  const change = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'completed-page' });
  const captured = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' }, journal: change, verifiedTurn: true });
  const css = captured.resources.find(row => row.metadata.relative === 'page.css');
  css.source = { sessionId: f.id, adapterId: 'pi', pendingTurn: true };
  const saved = await storage.preserve(f.profile, f.id, captured, undefined, f.guard);
  const archive = { ...saved.archive, versions: undefined };
  versions.record(archive, undefined, { root: f.cwd, items: captured.items, resources: [] },
    [...captured.items, ...captured.resources]);
  assert.deepEqual(archive.versions.map(row => row.relative), ['index.html']);
  // Even a malformed pending receipt carrying a turn ID stays unpublished.
  css.source.turnId = 'pending-turn';
  const retry = { ...saved.archive, versions: undefined };
  versions.record(retry, undefined, captured, [...captured.items, ...captured.resources]);
  assert.deepEqual(retry.versions.map(row => row.relative), ['index.html']);
});

test('the published report includes its verified image dependency but omits an independent preview', async t => {
  const f = fixture(t);
  const archive = await f.deliver('one', {
    'index.html': '<img src="verify-top.png">',
    'verify-top.png': 'embedded image', 'verify-bottom.png': 'chat preview',
  });
  assert.equal(archive.versions.find(row => row.relative === 'verify-top.png').metadata.processEvidence, true);
  const copies = await versions.exportTurn({ ...f, archive, turnId: 'one' });
  assert.deepEqual(copies.map(copy => path.basename(copy.path)).sort(), ['index.html', 'verify-top.png']);
});

test('legacy working copies follow each turn’s archived HTML and CSS to its own embedded screenshot', async t => {
  const f = fixture(t);
  const files = (turn, image) => ({
    'index.html': '<title>' + turn + '</title><link rel="stylesheet" href="style.css">',
    'style.css': 'body{background:url("' + image + '")}',
    'verify-top.png': turn + ' top', 'verify-bottom.png': turn + ' bottom',
  });
  await f.deliver('first', files('first', 'verify-top.png'));
  const archive = await f.deliver('second', files('second', 'verify-bottom.png'));
  // Before screenshot dependency receipts, none of these versions had the flag.
  for (const row of archive.versions) delete row.deliveryDependency;
  fs.rmSync(f.cwd, { recursive: true });
  for (const [turn, image] of [['first', 'top'], ['second', 'bottom']]) {
    const copies = await versions.exportTurn({ ...f, archive, turnId: turn });
    assert.deepEqual(copies.map(copy => path.basename(copy.path)).sort(), ['index.html', 'style.css', 'verify-' + image + '.png']);
    assert.equal(fs.readFileSync(copies.find(copy => copy.path.endsWith('.png')).path, 'utf8'), turn + ' ' + image);
  }
});

test('a later webpage version retains document-relative fetch data from a previous turn', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const page = title => '<title>' + title + '</title><script src="scripts/game.js"></script>';
  await f.deliver('first', { 'site/index.html': page('first'), 'site/scripts/game.js': "fetch('levels.json')", 'site/levels.json': '{"level":1}' });
  const archive = await f.deliver('second', { 'site/index.html': page('second') });
  fs.rmSync(f.cwd, { recursive: true });
  const session = { sessionId:f.id, cwd:f.workspace };
  runtime.bindTurnArchives(session, () => versions.readers(f.profile, f.id, JSON.parse(JSON.stringify(archive)), f.guard));
  const item = archive.versions.find(row => row.turnId === 'second' && row.relative === 'site/index.html');
  const prepare = require('../main/conversation/mate-output.cjs').prepare;
  const id = 'version:' + item.versionId, expected = { listedAt: Date.now(), at: item.metadata.at };
  const check = await prepare(session, id, { ...expected, checkOnly:true });
  assert.equal(check.ok, true);
  assert.equal(check.data, undefined);
  const delivered = await prepare(session, id, { ...expected, packageRevision:check.packageRevision });
  const entries = require('../main/plugin-package-reader.cjs')._readEntries(Buffer.from(delivered.data, 'base64'));
  assert.equal(entries.get('site/levels.json').toString(), '{"level":1}');
  assert.equal(entries.get('site/index.html').toString(), page('second'));
});

test('same-name originals from two turns survive later edits, restart and a copied profile', async t => {
  const f = fixture(t);
  await f.deliver('first', { 'report.md': 'A' });
  const archive = await f.deliver('second', { 'report.md': 'B2' });
  assert.deepEqual(versions.list(archive).map(row => [row.turnId, row.relative]), [
    ['first', 'report.md'], ['second', 'report.md'] ]);
  assert.equal(new Set(versions.list(archive).map(row => row.versionId)).size, 2);
  fs.rmSync(f.cwd, { recursive: true });
  const restored = path.join(f.root, 'restored');
  fs.cpSync(f.profile, restored, { recursive: true });
  const readers = await versions.readers(restored, f.id, JSON.parse(JSON.stringify(archive)), f.guard);
  assert.deepEqual(readers.map(row => row.turnId), ['first', 'second']);
  for (const [index, turn] of readers.entries()) {
    const item = (await turn.reader.snapshotAsync()).items[0];
    assert.equal(item.versionId, versions.list(archive)[index].versionId);
    assert.equal(fs.readFileSync(item.path, 'utf8'), index ? 'B2' : 'A');
    assert.ok(turn.reader.verify(item.path));
    fs.writeFileSync(item.path, 'tampered original');
    assert.equal(turn.reader.verify(item.path), false);
  }
  assert.deepEqual(await versions.readers(restored, f.id, archive, f.guard), []);
});

test('a turn verifies in batches and named version reads touch only the selected original', async t => {
  const f = fixture(t);
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['asset-' + i + '.md', 'file ' + i]));
  const archive = await f.deliver('one', files);
  let guards = 0, allowed = true;
  const guard = () => { guards++; if (!allowed) throw Error('closed'); };
  const [{ reader }] = await versions.readers(f.profile, f.id, archive, guard);
  assert.ok(guards < 20, 'An unchanged session does not recheck ownership for every file');
  const target = archive.versions.find(file => file.relative === 'asset-20.md');
  const original = storage.location(f.profile, f.id, { version: 1, generation: target.generation });
  const unrelated = path.join(original, 'asset-0.md');
  const stat = fs.lstatSync;
  let unrelatedStats = 0;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (file === unrelated) unrelatedStats++;
    return stat.call(this, file, ...args);
  });
  const selected = new Set([target.versionId]);
  assert.deepEqual(reader.findVersions(selected).map(item => item.relative), [target.relative]);
  assert.equal(unrelatedStats, 0);
  fs.unlinkSync(path.join(original, target.relative));
  assert.deepEqual(reader.findVersions(selected), []);
  allowed = false;
  assert.throws(() => reader.findVersions(selected), /closed/);
});

test('only matching files from the same output request can stand for a version proof', async t => {
  const f = fixture(t);
  const first = await f.deliver('first', { 'report.md': 'first' });
  // Keep the first file alive so the equal-size replacement gets a distinct
  // file identity even when both writes fall within the same filesystem tick.
  fs.renameSync(path.join(f.cwd, 'report.md'), path.join(f.root, 'first-report.md'));
  const archive = await f.deliver('next', { 'report.md': 'later' });
  assert.notEqual(archive.generation, first.generation);
  const current = history.archivedView(f.profile, f.id, f.cwd, f.saved, f.guard, f.guard);
  const verified = new Map();
  const snapshot = await current.snapshotAsync(verified);
  const selected = snapshot.items.find(item => item.relative === 'report.md');
  assert.ok(verified.has(selected.path));
  const checked = [], original = storage.restoredStamp;
  t.mock.method(storage, 'restoredStamp', async function (...args) {
    checked.push(args[2].turnId);
    return original.apply(this, args);
  });
  const readers = await versions.readers(f.profile, f.id, archive, f.guard, f.guard, verified);
  assert.deepEqual(checked, ['first'], 'An older generation at the same relative path must be checked separately');
  assert.deepEqual(readers.map(turn => turn.reader.snapshot(verified).items[0].versionId),
    archive.versions.map(file => file.versionId));
  // The workspace still has a current file. It cannot vouch for the removed private copy.
  fs.unlinkSync(selected.path);
  const fresh = new Map();
  await current.snapshotAsync(fresh);
  assert.ok(!fresh.has(selected.path));
  const after = await versions.readers(f.profile, f.id, archive, f.guard, f.guard, fresh);
  assert.deepEqual(after.map(turn => turn.turnId), ['first']);
});

test('an ordinary image ID checks both recorded locations without examining other outputs', async t => {
  const f = fixture(t);
  await f.deliver('turn', { 'one.png': 'one', 'other.png': 'two', 'page.md': 'text' });
  let allowed = true;
  const authorize = async () => { if (!allowed) throw Error('closed'); };
  const guard = t.mock.fn(() => { if (!allowed) throw Error('closed'); });
  const view = history.archivedView(f.profile, f.id, f.cwd, f.saved, guard, authorize);
  const entries = (await view.snapshotAsync()).items;
  const original = entries.find(item => item.relative === 'one.png');
  assert.ok(original);
  const stat = fs.lstatSync;
  let others = 0;
  t.mock.method(fs, 'lstatSync', function (target, ...args) {
    if (target.endsWith('other.png')) others++;
    return stat.call(this, target, ...args);
  });
  assert.equal((await view.findImage(original.artifactId)).path, original.path);
  guard.mock.resetCalls();
  assert.equal(await view.prepare(original.path), true);
  assert.equal(guard.mock.callCount(), 1, 'routing an archived path does not repeat the same guard');
  fs.unlinkSync(original.path);
  const workspaceCopy = await view.findImage(original.artifactId);
  assert.equal(workspaceCopy.path, path.join(f.cwd, 'one.png'));
  assert.equal(await view.prepare(workspaceCopy.path), true);
  fs.writeFileSync(workspaceCopy.path, 'changed bytes');
  assert.equal(await view.prepare(workspaceCopy.path), false);
  assert.equal(await view.findImage(original.artifactId), undefined);
  assert.equal(await view.findImage('unknown-id'), undefined);
  const text = entries.find(item => item.relative === 'page.md');
  const runtime = require('../main/conversation/artifact-runtime');
  const result = await runtime.action({ historyArtifacts: view }, 'history', text.artifactId, 'image-full', {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, '这份成果不是支持内嵌预览的图片');
  assert.equal(others, 0);
  allowed = false;
  await assert.rejects(view.findImage(original.artifactId), /closed/);
  await assert.rejects(view.prepare(original.path), /closed/);
});

test('same-name replacement images and archive-only IDs match the complete visible list', async t => {
  const f = fixture(t);
  await f.deliver('turn', { 'shot.png': 'old archived bytes' });
  const old = f.saved.items.find(item => item.metadata.relative === 'shot.png');
  const replacement = path.join(f.cwd, 'shot.png');
  fs.writeFileSync(replacement, 'new workspace image');
  const stat = fs.lstatSync(replacement, { bigint: true });
  const next = { ...old, stamp: require('../main/conversation/runtime-artifacts.cjs').stamp(stat),
    metadata: { ...old.metadata, artifactId: 'replacement-id', size: Number(stat.size) } };
  const retained = { ...f.saved, items: [next, { ...old, archiveOnly: true }] };
  const view = history.archivedView(f.profile, f.id, f.cwd, retained, f.guard, f.guard);
  async function check(visibleId) {
    const list = (await view.snapshotAsync()).items;
    assert.deepEqual(list.map(item => item.artifactId), [visibleId]);
    for (const id of [old.metadata.artifactId, next.metadata.artifactId]) {
      assert.equal((await view.findImage(id))?.path, list.find(item => item.artifactId === id)?.path);
    }
  }
  await check(next.metadata.artifactId);
  fs.unlinkSync(replacement);
  await check(old.metadata.artifactId);
});

test('cold and warm gallery reads verify just the requested version while packages keep their resources', async t => {
  const f = fixture(t);
  await f.deliver('first', { 'first.md': 'earlier report' });
  const archive = await f.deliver('second', { 'capture.png': 'archived image', 'page.html': '<link rel="stylesheet" href="style.css">', 'style.css': 'body{}' });
  const target = archive.versions.find(row => row.relative === 'capture.png');
  const ids = new Set([target.versionId]), checked = [];
  const original = storage.restoredStamp;
  t.mock.method(storage, 'restoredStamp', async (...args) => {
    checked.push(args[2].relative);
    return original(...args);
  });
  let allowed = true;
  const guard = () => { if (!allowed) throw Error('closed'); };
  const provider = versions.createReaderProvider(f.profile, f.id, archive, guard, guard);
  const [cold] = await provider(ids);
  assert.deepEqual(checked, ['capture.png']);
  const [image] = cold.reader.findVersions(ids);
  assert.equal(image.versionId, target.versionId);
  checked.length = 0;
  const gallery = await provider('list');
  assert.ok(!checked.includes('style.css'));
  assert.ok(gallery.some(turn => turn.turnId === 'first'));
  checked.length = 0;
  const [warm] = await provider(ids);
  assert.deepEqual(checked, [], 'An existing reader can look up the ID without rebuilding');
  assert.deepEqual(warm.reader.findVersions(ids), [image]);
  const full = await provider();
  assert.ok(full.find(turn => turn.turnId === 'second').reader.packageFiles().some(file => file.relative === 'style.css'));
  fs.unlinkSync(image.path);
  assert.deepEqual((await provider(ids))[0].reader.findVersions(ids), []);
  allowed = false;
  assert.throws(() => provider(ids), /closed/);
});

test('concurrent gallery lookups share only the next version query and keep independent results', async t => {
  const f = fixture(t);
  const archive = await f.deliver('gallery', { 'day.png': 'day', 'night.png': 'night', 'gone.png': 'gone' });
  const runtime = require('../main/conversation/artifact-runtime');
  const view = { sessionId: f.id, localReplica: true };
  const id = name => 'version:' + archive.versions.find(file => file.relative === name + '.png').versionId;
  let allowed = true;
  const guard = () => { if (!allowed) throw Error('closed'); };
  const provider = versions.createReaderProvider(f.profile, f.id, archive, guard, guard);
  const [turn] = await provider('list');
  fs.unlinkSync(turn.reader.snapshot().items.find(file => file.relative === 'gone.png').path);
  const queries = [];
  runtime.bindTurnArchives(view, scope => { queries.push([...scope]); return provider(scope); });
  const read = name => runtime.action(view, 'gallery', id(name), 'image', {});
  const results = await Promise.all(['night', 'gone', 'day', 'night'].map(read));
  assert.deepEqual(results.map(item => item.ok ? Buffer.from(item.data, 'base64').toString() : null),
    ['night', null, 'day', 'night']);
  assert.deepEqual(queries, [['night', 'gone', 'day'].map(name => id(name).slice('version:'.length))]);
  allowed = false;
  await assert.rejects(read('day'), /closed/);
  assert.equal(queries.length, 2);
});

test('an archive replacement cancels pending image lookups before touching the new reader', async t => {
  const runtime = require('../main/conversation/artifact-runtime');
  const view = { sessionId: 'one', localReplica: true };
  const old = t.mock.fn(() => []), replacement = t.mock.fn(() => []);
  runtime.bindTurnArchives(view, old);
  const pending = runtime.action(view, 'gallery', 'version:' + 'f'.repeat(64), 'image', {});
  runtime.bindTurnArchives(view, replacement);
  await assert.rejects(pending, { code: 'ARTIFACT_SOURCE_CHANGED' });
  assert.equal(replacement.mock.callCount(), 0);
});

test('reading one gallery image does not inspect sibling app manifests or resolve a website root', async t => {
  const f = fixture(t);
  const archive = await f.deliver('gallery', { 'shot.png': 'picture', 'app/soduwork-plugin-draft.json': '{}' });
  const target = archive.versions.find(row => row.relative === 'shot.png');
  const runtime = require('../main/conversation/artifact-runtime'), view = { sessionId: f.id, localReplica: true };
  let allowed = true, checks = 0;
  const guard = () => { checks++; if (!allowed) throw Error('closed'); };
  const provider = versions.createReaderProvider(f.profile, f.id, archive, guard, guard);
  const [turn] = await provider('list');
  const root = t.mock.method(turn.reader, 'rootFor');
  const annotate = t.mock.method(require('../main/conversation/draft-page-preview.cjs'), 'annotateFrozen');
  runtime.bindTurnArchives(view, provider);
  const read = () => runtime.action(view, 'gallery', 'version:' + target.versionId, 'image', {});
  checks = 0;
  const result = await read();
  assert.equal(result.ok, true, result.reason);
  assert.equal(annotate.mock.callCount(), 0);
  assert.equal(root.mock.callCount(), 0);
  assert.ok(checks <= 7, 'authorization and descriptor checks are not repeated by wrapper readers');
  allowed = false;
  await assert.rejects(read(), /closed/);
});

test('reopened cards reveal and package their own turn after the workspace is removed', async t => {
  const f = fixture(t);
  await f.deliver('first', { 'one.md': 'original one', 'two.md': 'original two' });
  const archive = await f.deliver('second', { 'one.md': 'later revision' });
  fs.rmSync(f.cwd, { recursive: true });
  const runtime = require('../main/conversation/artifact-runtime');
  const view = { sessionId: f.id, localReplica: true };
  let allowed = true;
  const guard = () => { if (!allowed) throw Error('closed'); };
  runtime.bindTurnArchives(view, () => versions.readers(f.profile, f.id, archive, guard));
  const rows = versions.list(archive);
  const idsFor = turn => rows.filter(row => row.turnId === turn).map(row => 'version:' + row.versionId);
  const ids = idsFor('first');
  assert.equal(ids.length, 2);
  const packages = require('../main/conversation/delivery-package-worker');
  const bundle = await packages.prepare(view, ids);
  assert.equal(bundle.contentType, 'application/zip');
  assert.deepEqual(bundle.manifest.files.map(row => [row.path, row.role]), [['one.md', 'primary'], ['two.md', 'primary']]);
  const single = await packages.prepare(view, [ids[0]]);
  assert.match(single.bytes.toString(), /^original /);
  await assert.rejects(packages.prepare(view, [ids[0], ...idsFor('second')]), /该轮成果/);
  await assert.rejects(packages.prepare(view, [ids[0], 'ordinary-file']), /同一轮/);
  const handlers = new Map(), calls = [];
  const frame = {}, event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href } };
  require('../main/conversation/local-delivery-action').install({
    app: { getPath: () => f.profile }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    session: { get: () => view }, ownerOf: () => 'viewer',
    shell: { showItemInFolder: file => calls.push(['reveal', file]), openPath: file => { calls.push(['open', file]); return ''; } },
  });
  const click = (action, selection, options) => handlers.get('conversation-delivery-' + action)(event, 'view', selection, options);
  assert.deepEqual(await click('open-local', [ids[0]]), { ok: true });
  assert.equal(calls[0][0], 'reveal');
  assert.ok(calls[0][1].startsWith(path.join(f.profile, 'delivery-archives') + path.sep));
  assert.deepEqual(fs.readFileSync(calls[0][1]), single.bytes);
  assert.deepEqual(await click('open-local', [ids[0]], { locationOnly: true }), { ok: true, path: calls[0][1] });
  assert.equal(calls.length, 1);
  assert.deepEqual(await click('open-archive', ids, { revision: bundle.manifest.revision }), { ok: true });
  assert.equal(calls[1][0], 'open');
  assert.deepEqual(fs.readFileSync(calls[1][1]), bundle.bytes);
  assert.equal((await click('open-archive', [ids[0]])).ok, false);
  allowed = false;
  assert.equal((await click('open-local', ids)).ok, false);
  assert.equal((await click('open-local', [ids[0]], { locationOnly: true })).ok, false);
  assert.equal(calls.length, 2);
});

test('native media toolbar opens only a verified copy of the selected version', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const archive = await f.deliver('movie', { 'photo.png': 'original', 'clip.mp4': 'clip', 'app.html': '<b>app</b>' });
  const view = { sessionId: f.id, localReplica: true };
  let authorized = true;
  runtime.bindTurnArchives(view, () => versions.readers(f.profile, f.id, archive, () => {
    if (!authorized) throw Error('Expired');
  }));
  const opened = [];
  require('../main/attachment-files').install({
    app: { getPath: () => f.root, once: (_event, cleanup) => t.after(cleanup) }, ipcMain: { handle() {} },
    shell: { openPath: async target => { opened.push(target); return ''; } },
  });
  const open = name => runtime.action(view, 'media', 'version:' + versions.list(archive).find(row => row.relative === name).versionId, 'open-media-copy', {});
  fs.writeFileSync(path.join(f.cwd, 'photo.png'), 'different');
  assert.equal((await open('photo.png')).external, true);
  assert.equal(fs.readFileSync(opened[0], 'utf8'), 'original');
  assert.equal((await open('clip.mp4')).external, true);
  assert.equal((await open('app.html')).ok, false);
  authorized = false;
  await assert.rejects(open('photo.png'), /Expired/);
  assert.equal(opened.length, 2);
});

test('native document viewers receive an independent copy of the clicked turn', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const names = ['财务汇总.xlsx', 'proposal.docx', 'slides.pptx', 'prior.xls', 'brief.doc', 'deck.ppt',
    'review.odt', 'quarter.ods', 'demo.odp', 'author.pages', 'budget.numbers', 'letter.rtf', 'note.mp3'];
  await f.deliver('first', Object.fromEntries(names.map(name => [name, 'first ' + name])));
  const archive = await f.deliver('second', Object.fromEntries(names.map(name => [name, 'second ' + name])));
  fs.rmSync(f.cwd, { recursive: true });
  const view = { sessionId: f.id, localReplica: true };
  runtime.bindTurnArchives(view, () => versions.readers(f.profile, f.id, archive, f.guard));
  const opened = [];
  require('../main/attachment-files').install({
    app: { getPath: () => f.root, once: (_event, cleanup) => t.after(cleanup) }, ipcMain: { handle() {} },
    shell: { openPath: async target => { opened.push(target); return ''; } },
  });
  for (const row of versions.list(archive)) {
    const result = await runtime.action(view, 'restored', 'version:' + row.versionId, 'open', {});
    assert.equal(result.external, true, row.relative);
    const copy = opened.at(-1);
    assert.equal(path.basename(copy), row.relative);
    assert.equal(fs.readFileSync(copy, 'utf8'), row.turnId + ' ' + row.relative);
    fs.writeFileSync(copy, 'saved by the viewer');
  }
  assert.equal(new Set(opened).size, names.length * 2);
  for (const { reader } of await versions.readers(f.profile, f.id, archive, f.guard))
    for (const file of reader.snapshot().items) assert.equal(reader.verify(file.path), true);
});

test('archived skill packages and delimited data remain downloadable without a system file handoff', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const names = ['custom.skill', 'table.csv', 'table.tsv'];
  const archive = await f.deliver('first', Object.fromEntries(names.map(name => [name, 'original ' + name])));
  let allowed = true;
  const guard = () => { if (!allowed) throw Error('access revoked'); };
  const legacy = { historyArtifacts: (await versions.readers(f.profile, f.id, archive, guard))[0].reader };
  const view = { sessionId: f.id, localReplica: true };
  runtime.bindTurnArchives(view, () => versions.readers(f.profile, f.id, archive, guard));
  const records = versions.list(archive);
  assert.equal(records.length, names.length);
  for (const [ref, session, rows] of [
    ['versions', view, records.map(row => [row.relative, 'version:' + row.versionId])],
    ['legacy', legacy, legacy.historyArtifacts.snapshot().items.map(row => [row.relative, row.artifactId])],
  ]) {
    t.after(() => runtime.closeRef(ref));
    for (const [name, id] of rows) {
      let url;
      const result = await runtime.action(session, ref, id, 'open', { shell: { openExternal: async value => { url = value; } } });
      assert.equal(result.ok, true, result.reason);
      assert.equal(new URL(url).hostname, '127.0.0.1');
      const response = await fetch(url);
      assert.equal(response.headers.get('content-disposition'), 'attachment');
      assert.equal(await response.text(), 'original ' + name);
      const other = names.find(file => file !== name);
      assert.equal((await fetch(new URL(other, url))).status, 404);
      allowed = false;
      try { assert.equal((await fetch(url)).status, 404); }
      finally { allowed = true; }
    }
  }
});

test('a single document in a legacy directory history retains its original bytes and library revision', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const packages = require('../main/conversation/delivery-package-worker');
  const name = 'report.md', file = path.join(f.cwd, name);
  const before = await journal.snapshot(f.cwd);
  fs.writeFileSync(file, '# Original report');
  const change = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'old-scan' });
  const collected = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'kimi' }, journal: change });
  const saved = await storage.preserve(f.profile, f.id, collected, null, f.guard);
  const item = collected.items.find(row => row.metadata.relative === name);
  const live = { cwd: f.cwd, sessionId: f.id, outputSnapshot: () => require('../main/pi-session/outputs').scan(f.cwd, 0, 0) };
  const current = await packages.prepare(live, [item.metadata.artifactId]);
  assert.deepEqual(versions.list(saved.archive), []);

  // A later session can put a different file under the same name.
  fs.writeFileSync(file, '# Replaced report');
  const restored = await versions.pinLegacyDeliveries(f.profile, f.id, saved, f.guard);
  const [original] = versions.list(restored.archive);
  assert.match(original.turnId, /^legacy-archive:/);
  const view = { sessionId: f.id, localReplica: true };
  runtime.bindTurnArchives(view, () => versions.readers(f.profile, f.id, restored.archive, f.guard));
  const frozen = await packages.prepare(view, ['version:' + original.versionId]);
  assert.equal(frozen.bytes.toString(), '# Original report');
  assert.equal(frozen.manifest.sessionId, current.manifest.sessionId);
  assert.equal(frozen.manifest.revision, current.manifest.revision);
  assert.equal(await versions.pinLegacyDeliveries(f.profile, f.id, restored, f.guard), restored);

  const foreign = structuredClone(saved);
  foreign.items[0].source.sessionId = 'different-chat';
  assert.equal(await versions.pinLegacyDeliveries(f.profile, f.id, foreign, f.guard), foreign);
  const imported = { ...saved, transferId: 'different-device' };
  assert.equal(await versions.pinLegacyDeliveries(f.profile, f.id, imported, f.guard), imported);
  const archiveRoot = storage.location(f.profile, f.id, restored.archive);
  fs.writeFileSync(path.join(archiveRoot, name), '# Replacement archive');
  await assert.rejects(packages.prepare(view, ['version:' + original.versionId]), /原件不可用/);
});

test('a Pi backup without turn receipts remains addressable after an empty or same-name replacement workspace', async t => {
  const f = fixture(t);
  async function capture(cwd, html, css, turnId, completed) {
    const before = await journal.snapshot(cwd);
    fs.writeFileSync(path.join(cwd, 'index.html'), html);
    fs.writeFileSync(path.join(cwd, 'page.css'), css);
    fs.writeFileSync(path.join(cwd, 'notes.md'), 'unrelated');
    const changes = journal.compare(before, await journal.snapshot(cwd), { turnId });
    return history.capture({ row: { id: f.id, cwd, adapterId: 'pi' }, journal: changes, verifiedTurn: completed });
  }
  const html = '<link rel="stylesheet" href="page.css"><h1>original</h1>';
  const old = await storage.preserve(f.profile, f.id, await capture(f.cwd, html, '/* original */', 'old-scan', false), null, f.guard);
  assert.deepEqual(versions.list(old.archive), []);
  fs.rmSync(f.cwd, { recursive: true });
  const cwd = fs.mkdtempSync(path.join(f.root, 'next-'));
  const runtime = require('../main/conversation/artifact-runtime');
  const handle = { cwd, outputs: () => [] }, ref = 'reopened';
  t.after(() => runtime.closeRef(ref));
  let saved = await versions.pinLegacyDeliveries(f.profile, f.id, old, f.guard);
  const [original] = versions.list(saved.archive);
  assert.match(original.turnId, /^pi-archive:/);
  assert.equal(await versions.pinLegacyDeliveries(f.profile, f.id, saved, f.guard), saved);
  runtime.bindTurnArchives(handle, () => versions.readers(f.profile, f.id, saved.archive, f.guard));
  async function previewOriginal(id = 'version:' + original.versionId) {
    const result = await runtime.preview(handle, ref, id);
    assert.equal(result.ok, true, result.reason);
    assert.equal(await (await fetch(result.url)).text(), html);
    assert.equal(await (await fetch(new URL('page.css', result.url))).text(), '/* original */');
    assert.equal((await fetch(new URL('notes.md', result.url))).status, 404);
    runtime.closeRef(ref);
  }
  await previewOriginal();
  // A later replay can recover the old message index without its workspace.
  // Previously issued links still work, while the card has one visible owner.
  const located = structuredClone(saved);
  const page = located.items.find(row => row.metadata.relative === 'index.html');
  page.source = { ...page.source, turnId: 'pi-history:first', userMessageIndex: 0 };
  saved = await storage.preserve(f.profile, f.id, located, saved, f.guard, { readWorkspace: false });
  const index = await runtime.viewSnapshotAsync(handle);
  assert.deepEqual(index.items.filter(item => item.versionId && item.relative === 'index.html').map(item => item.turnId),
    ['pi-history:first']);
  await previewOriginal(index.items.find(item => item.turnId === 'pi-history:first').artifactId);
  await previewOriginal();
  const changed = await capture(cwd, '<h1>replacement</h1>', '/* replacement */', 'new-turn', true);
  saved = await storage.preserve(f.profile, f.id, changed, old, f.guard, { pinLegacyDeliveries: true });
  await storage.retire(f.profile, f.id, old.archive, saved.archive, true);
  await previewOriginal();
  const newest = versions.list(saved.archive).find(item => item.relative === 'index.html' && item.turnId === 'new-turn');
  const current = await runtime.resolveView(handle, 'version:' + newest.versionId);
  assert.equal(fs.readFileSync(current.path, 'utf8'), '<h1>replacement</h1>');
});

test('a Pi retry that changed only CSS restores its entry without changing the original website', async t => {
  const f = fixture(t), row = { id: f.id, cwd: f.cwd, adapterId: 'pi' };
  const before = await journal.snapshot(f.cwd), page = path.join(f.cwd, 'index.html'), css = path.join(f.cwd, 'page.css');
  const html = '<link rel="stylesheet" href="page.css"><h1>Page</h1>';
  fs.writeFileSync(page, html);
  fs.writeFileSync(css, 'body{color:red}');
  const started = Date.now() - 5000;
  fs.utimesSync(page, started / 1000, started / 1000);
  const intermediate = await journal.snapshot(f.cwd);
  const initial = await history.capture({ row, journal: journal.compare(before, intermediate, { turnId: 'first' }) });
  const backup = await storage.preserve(f.profile, f.id, initial, null, f.guard, { pinLegacyDeliveries: true });
  const [old] = versions.list(backup.archive);
  assert.match(old.turnId, /^pi-archive:/);

  // Give the archived copy and the later edit distinct timestamps even on Windows.
  const copied = Math.ceil(Number(backup.archive.versions[0].stamp[3]) / 1e6);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, copied - Date.now()) + 30));
  fs.writeFileSync(css, 'body{color:blue}');
  fs.utimesSync(css, (copied + 5) / 1000, (copied + 5) / 1000);
  const changes = journal.compare(intermediate, await journal.snapshot(f.cwd), { turnId: 'retry' });
  changes.userMessageIndex = 0;
  const final = await history.capture({ row, previous: backup, journal: changes, verifiedTurn: true });
  const saved = await storage.preserve(f.profile, f.id, final, backup, f.guard, { pinLegacyDeliveries: true });
  const snapshot = { messages: [{ role: 'user', sentAt: started - 100, submissionId: 'first' },
    { role: 'assistant', stopReason: 'aborted', completedAt: started + 100 },
    { role: 'assistant', stopReason: 'stop', completedAt: copied + 10 }] };
  const pin = (data, state = snapshot) => versions.pinLegacyDeliveries(f.profile, f.id, data, f.guard, state);
  const original = structuredClone(saved);
  assert.equal(await pin(saved, { messages: [snapshot.messages[0], { role: 'user', sentAt: copied }, ...snapshot.messages.slice(1)] }), saved);
  for (const change of [
    data => { data.archive.versions.at(-1).source.sessionId = 'other'; },
    data => { data.archive.versions.at(-1).source.userMessageIndex = 2; },
    data => { data.archive.versions.at(-1).generation = old.turnId; },
    data => { data.archive.versions.at(-1).source.completedTurn = false; },
    data => { data.items[0].stamp[1] = data.archive.files.find(file => file.relative === 'index.html').sourceStamp[1] = '999'; },
  ]) {
    const changed = structuredClone(saved);
    change(changed);
    assert.equal(await pin(changed), changed);
  }
  fs.rmSync(f.cwd, { recursive: true });
  const restored = await pin(saved);
  assert.deepEqual(original, saved);
  assert.deepEqual(restored.archive.versions.slice(0, -1), saved.archive.versions);
  assert.equal(await pin(restored), restored);
  const runtime = require('../main/conversation/artifact-runtime'), view = { sessionId: f.id, snapshot: () => snapshot };
  runtime.bindTurnArchives(view, () => versions.readers(f.profile, f.id, restored.archive, f.guard));
  const visible = (await runtime.viewSnapshotAsync(view)).items.filter(file => file.versionId);
  assert.deepEqual(visible.map(file => file.turnId), ['retry']);
  for (const [id, color] of [[old.versionId, 'red'], [visible[0].versionId, 'blue']]) {
    const { reader, items } = await runtime.resolveVersionGroup(view, ['version:' + id]);
    const files = reader.packageFiles(items[0]);
    assert.equal(fs.readFileSync(items[0].path, 'utf8'), html);
    const style = files.find(file => file.relative === 'page.css');
    assert.equal(fs.readFileSync(path.join(style.root, style.relative), 'utf8'), 'body{color:' + color + '}');
  }
});

test('an existing native replay duplicate stays readable by ID and appears once in its own turn', async t => {
  const f = fixture(t);
  const html = '<h1>first page</h1>', revised = '<h1>updated page</h1>';
  await f.deliver('submitted', { 'index.html': html });
  const archive = await f.deliver('next', { 'index.html': revised });
  const [first, next] = archive.versions;
  first.source.userMessageIndex = 0;
  next.source.userMessageIndex = 2;
  // Populate the on-disk shape written by clients before replay reconciliation.
  function receipt(original, sessionId, index, suffix) {
    const turnId = 'pi-history:' + sessionId + ':' + suffix;
    const versionId = crypto.createHash('sha256')
      .update(JSON.stringify([turnId, original.relative, original.sha256])).digest('hex');
    return { ...original, turnId, versionId, source: { ...original.source, sessionId, turnId, userMessageIndex: index } };
  }
  const duplicate = receipt(first, f.id, 0, 'first');
  duplicate.metadata = { ...duplicate.metadata, at: first.metadata.at + 1 };
  const later = receipt(first, f.id, 4, 'same-bytes-later');
  const otherSession = receipt(first, 'other', 0, 'first');
  archive.versions.push(duplicate, later, otherSession);
  const runtime = require('../main/conversation/artifact-runtime');
  const handle = { cwd: f.cwd, outputs: () => [] };
  runtime.bindTurnArchives(handle, () => versions.readers(f.profile, f.id, archive, f.guard));
  const index = await runtime.viewSnapshotAsync(handle);
  assert.deepEqual(index.items.filter(file => file.versionId).map(file => file.versionId),
    [first, next, later, otherSession].map(row => row.versionId));
  for (const row of archive.versions) {
    const file = await runtime.resolveView(handle, 'version:' + row.versionId);
    assert.equal(fs.readFileSync(file.path, 'utf8'), row === next ? revised : html);
  }
});

test('working copies are independent per turn, preserve local edits and include owned resources', async t => {
  const f = fixture(t);
  await f.deliver('first', { 'web/index.html': '<title>A</title>', 'web/style.css': 'body{background:url(logo.png)}',
    'web/logo.png': 'image', 'other.json': 'unrelated' });
  const htmlV2 = '<title>B2</title><link rel="stylesheet" href="style.css">';
  const archive = await f.deliver('second', { 'web/index.html': htmlV2 });
  const options = { ...f, archive, turnId: 'first' };
  const first = await versions.exportTurn(options);
  assert.ok(first.length >= 3);
  for (const file of first) assert.ok(fs.existsSync(file.path));
  const repeated = await versions.exportTurn(options);
  assert.ok(repeated.every(row => row.unchanged && !row.conflict));
  const html = first.find(item => item.path.endsWith('index.html'));
  fs.writeFileSync(html.path, 'manual');
  const retry = await versions.exportTurn(options);
  assert.ok(retry.find(row => row.path === html.path).conflict);
  assert.equal(fs.readFileSync(html.path, 'utf8'), 'manual');
  const second = await versions.exportTurn({ ...options, turnId: 'second' });
  const nextHtml = second.find(item => item.path.endsWith('index.html'));
  assert.notEqual(nextHtml.path, html.path);
  assert.equal(fs.readFileSync(path.join(path.dirname(nextHtml.path), 'style.css'), 'utf8'), 'body{background:url(logo.png)}');
  assert.equal(fs.readFileSync(path.join(path.dirname(nextHtml.path), 'logo.png'), 'utf8'), 'image');
  assert.equal(second.some(row => row.path.endsWith('other.json')), false);
  assert.equal(fs.readFileSync(nextHtml.path, 'utf8'), htmlV2);
  const reader = (await versions.readers(f.profile, f.id, archive, f.guard))[0].reader;
  assert.equal(fs.readFileSync(reader.snapshot().items.find(row => row.relative === 'web/index.html').path, 'utf8'), '<title>A</title>');
});

test('working copy publication rejects linked paths, unknown receipts and revoked access', async t => {
  const f = fixture(t), archive = await f.deliver('a', { 'site/index.html': 'original' });
  const options = { ...f, archive, versionId: versions.list(archive)[0].versionId };
  await assert.rejects(versions.exportCopy({ ...options, versionId: 'unknown' }));
  await assert.rejects(versions.exportCopy({ ...options, workspaceKey: '../escape' }));
  await assert.rejects(versions.exportCopy({ ...options, guard() { throw Error('revoked'); } }), /revoked/);
  const dir = path.join(f.workspace, '会话成果');
  fs.symlinkSync(f.profile, dir, 'junction');
  await assert.rejects(versions.exportCopy(options));
  fs.unlinkSync(dir);
  const published = await versions.exportCopy(options);
  const locked = path.join(f.root, 'user-original');
  fs.writeFileSync(locked, 'user');
  fs.unlinkSync(published.path);
  fs.linkSync(locked, published.path);
  await assert.rejects(versions.exportCopy(options));
  assert.equal(fs.readFileSync(locked, 'utf8'), 'user');
});

test('a rejected archive publication keeps all committed generations and discards only new bytes', async t => {
  const f = fixture(t);
  await f.deliver('first', { 'report.md': 'original' });
  const archive = await f.deliver('second', { 'report.md': 'second' });
  const before = await journal.snapshot(f.cwd);
  fs.writeFileSync(path.join(f.cwd, 'report.md'), 'uncommitted');
  const change = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'racing-turn' });
  const historyData = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' }, journal: change, verifiedTurn: true });
  const next = await storage.preserve(f.profile, f.id, historyData, { root: f.cwd, archive, items: [] }, f.guard);
  await storage.retire(f.profile, f.id, archive, next.archive, false);
  assert.ok(!fs.existsSync(storage.location(f.profile, f.id, next.archive)));
  const readers = await versions.readers(f.profile, f.id, archive, f.guard);
  assert.deepEqual(readers.map(({ reader }) => fs.readFileSync(reader.snapshot().items[0].path, 'utf8')), ['original', 'second']);
});

test('a transfer receipt cannot manufacture a local turn or version', async t => {
  const f = fixture(t), before = await journal.snapshot(f.cwd);
  fs.writeFileSync(path.join(f.cwd, 'received.md'), 'incoming');
  const changes = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'transfer' });
  const captured = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' },
    journal: changes, verifiedTransfer: true, verifiedTurn: true });
  const saved = await storage.preserve(f.profile, f.id, captured, null, f.guard);
  assert.ok(saved.archive.files.length);
  assert.deepEqual(versions.list(saved.archive), []);
  const legacy = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' }, journal: changes });
  const archived = await storage.preserve(f.profile, f.id, legacy, null, f.guard);
  assert.deepEqual(versions.list(archived.archive), []);
});

test('completed turns prune copies of unreferenced files from retired full snapshots', async t => {
  const f = fixture(t);
  await f.deliver('one', { 'one.md': 'one' });
  const middle = await f.deliver('two', { 'two.md': 'two' });
  const dir = storage.location(f.profile, f.id, middle);
  assert.ok(fs.existsSync(path.join(dir, 'one.md')));
  const latest = await f.deliver('three', { 'three.md': 'three' });
  assert.ok(!fs.existsSync(path.join(dir, 'one.md')));
  assert.ok(fs.existsSync(path.join(dir, 'two.md')));
  assert.equal((await versions.readers(f.profile, f.id, latest, f.guard)).length, 3);
});

test('a multi-file export interrupted before publication can retry on a volume without hard links', async t => {
  const f = fixture(t);
  const archive = await f.deliver('multi', { 'first.md': 'one', 'nested/second.md': 'two' });
  const base = path.join(f.workspace, '会话成果', f.workspaceKey);
  let staged = false;
  const guard = () => {
    if (!fs.existsSync(base)) return;
    for (const name of fs.readdirSync(base)) {
      if (name.startsWith('.soduwork-copy-') && fs.readdirSync(path.join(base, name)).length) {
        staged = true;
        throw Error('interrupt');
      }
    }
  };
  const options = { ...f, archive, turnId: 'multi' };
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(Error('No hard links'), { code: 'ENOTSUP' }); });
  await assert.rejects(versions.exportTurn({ ...options, guard }), /interrupt/);
  assert.ok(staged);
  assert.deepEqual(fs.readdirSync(base), []);
  const copies = await Promise.all([versions.exportTurn(options), versions.exportTurn(options)]);
  assert.equal(fs.readdirSync(base).length, 1);
  assert.deepEqual(copies[0].map(row => fs.readFileSync(row.path, 'utf8')), ['one', 'two']);
  assert.deepEqual(copies[0].map(row => row.path), copies[1].map(row => row.path));
  fs.unlinkSync(copies[0][0].path);
  fs.writeFileSync(copies[0][1].path, 'manual');
  const rebuilt = await versions.exportTurn(options);
  assert.notEqual(copies[0][1].path, rebuilt[1].path);
  assert.equal(fs.readFileSync(copies[0][1].path, 'utf8'), 'manual');
  assert.deepEqual(rebuilt.map(row => fs.readFileSync(row.path, 'utf8')), ['one', 'two']);
  assert.deepEqual((await versions.exportTurn(options)).map(row => row.path), rebuilt.map(row => row.path));
});

test('Windows working copy publication rechecks authority and staged files on sharing violations', {
  skip: process.platform !== 'win32',
}, async t => {
  const locked = code => Object.assign(Error('Windows sharing violation'), { code });
  async function arrange(t, beforeRename) {
    const f = fixture(t), turnId = 'locked';
    const archive = await f.deliver(turnId, { 'report.md': 'verified' });
    const rename = fs.renameSync;
    let attempts = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(from).startsWith('.soduwork-copy-')) beforeRename(++attempts, from);
      return rename(from, to);
    });
    return { run: (guard = f.guard) => versions.exportTurn({ ...f, archive, turnId, guard }),
      attempts: () => attempts, published: () => fs.readdirSync(path.join(f.workspace, '会话成果', f.workspaceKey)) };
  }
  await t.test('brief locks on a file and its directory are retried', async t => {
    const copy = await arrange(t, attempt => {
      if (attempt === 1) throw locked('EPERM');
      if (attempt === 2) throw locked('EBUSY');
    });
    const [row] = await copy.run();
    assert.equal(fs.readFileSync(row.path, 'utf8'), 'verified');
    assert.equal(copy.attempts(), 3);
    assert.deepEqual(copy.published(), [path.basename(path.dirname(row.path))]);
  });
  await t.test('revoked access prevents another rename', async t => {
    const copy = await arrange(t, () => { throw locked('EBUSY'); });
    await assert.rejects(copy.run(() => { if (copy.attempts()) throw Error('Revoked'); }), /Revoked/);
    assert.equal(copy.attempts(), 1);
    assert.deepEqual(copy.published(), []);
  });
  await t.test('altered staged bytes cannot be published on retry', async t => {
    const copy = await arrange(t, (_attempt, directory) => {
      fs.writeFileSync(path.join(directory, 'report.md'), 'unverified');
      throw locked('EPERM');
    });
    await assert.rejects(copy.run(), /工作副本内容已变化/);
    assert.equal(copy.attempts(), 1);
    assert.deepEqual(copy.published(), []);
  });
  await t.test('persistent failures stop without publishing a partial directory', async t => {
    const copy = await arrange(t, () => { throw locked('EPERM'); });
    await assert.rejects(copy.run(), { code: 'EPERM' });
    assert.equal(copy.attempts(), 5);
    assert.deepEqual(copy.published(), []);
  });
  await t.test('a concurrent publisher finishes while the first waits', async t => {
    let winner;
    const copy = await arrange(t, attempt => {
      if (attempt === 1) { winner = copy.run(); throw locked('EPERM'); }
    });
    const [reused] = await copy.run(() => winner);
    const [original] = await winner;
    assert.equal(reused.path, original.path);
    assert.equal(reused.unchanged, true);
    assert.equal(original.unchanged, false);
    assert.equal(copy.attempts(), 2);
    assert.deepEqual(copy.published(), [path.basename(path.dirname(original.path))]);
  });
});


test('a relocated ancestor cannot redirect working copies into a different project', async t => {
  const f = fixture(t), archive = await f.deliver('guarded', { 'report.md': 'verified' });
  // The canonical project supplied by the desktop may be replaced while a
  // native exporter awaits I/O or an ownership check.
  const projects = path.join(f.root, 'projects'), workspace = path.join(projects, 'selected');
  const replacement = path.join(f.root, 'replacement');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(replacement, 'selected'), { recursive: true });
  fs.renameSync(projects, projects + '-moved');
  fs.symlinkSync(replacement, projects, 'junction');
  await assert.rejects(versions.exportTurn({ ...f, workspace, archive, turnId: 'guarded' }), /目录已变化/);
  assert.deepEqual(fs.readdirSync(path.join(replacement, 'selected')), []);
});

test('a retained native segment cannot assign an old artifact to a turn of its choosing', async t => {
  const f = fixture(t), before = await journal.snapshot(f.cwd);
  fs.writeFileSync(path.join(f.cwd, 'report.md'), 'owned');
  const changes = journal.compare(before, await journal.snapshot(f.cwd), { turnId: 'first' });
  const old = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' },
    journal: changes, verifiedTurn: true });
  old.items[0].source = { sessionId: 'other', turnId: 'foreign-turn', userMessageIndex: 0 };
  const replay = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' }, retained: old });
  const saved = await storage.preserve(f.profile, f.id, replay, null, f.guard);
  assert.equal(saved.archive.files.length, 1);
  assert.deepEqual(versions.list(saved.archive), []);
});

test('archive and copy names reject reserved Windows devices even on a Unix source', () => {
  const { portablePath } = require('../main/conversation/portable-workspace');
  for (const relative of ['site/COM¹.txt', 'LPT³.md', 'CONOUT$.md', 'CONIN$', 'com1 .txt', 'summary.md:stream']) {
    assert.throws(() => portablePath(relative));
  }
  assert.equal(portablePath('site/com123.md'), 'site/com123.md');
});

test('a later turn freezes differently spelled dependencies only when the source volume confirms the receipt', async t => {
  const f = fixture(t);
  await f.deliver('first', { 'site/Assets/Style.CSS': 'body{background:url(../images/logo.png)} i{background:url(icon.png)}', 'site/Assets/Icon.PNG': 'icon',
    'site/Images/Logo.PNG': 'image', 'site/Traps/Icon.PNG': 'moved image', 'site/Other.PNG': 'unrelated' });
  const insensitive = fs.existsSync(path.join(f.cwd, 'site', 'ASSETS', 'style.css'));
  // The target inode still has its original stamp. A directory link cannot
  // authorize a new spelling even if the referenced bytes really are there.
  const trap = path.join(f.cwd, 'site', 'Traps'), moved = path.join(f.root, 'outside');
  fs.renameSync(trap, moved);
  fs.symlinkSync(moved, trap, 'junction');
  const second = await f.deliver('second', {
    'site/index.html': '<link rel="stylesheet" href="/ASSETS/style.css"><link rel="stylesheet" href="/aSsEtS/style.css"><img src="traps/ICON.png">', });
  const published = await versions.exportTurn({ ...f, archive: second, turnId: 'second' });
  const names = published.map(row => row.relative.split(path.sep).slice(3).join('/')).sort();
  assert.deepEqual(names, (insensitive ? ['site/Assets/Icon.PNG', 'site/Assets/Style.CSS', 'site/Images/Logo.PNG', 'site/index.html'] : ['site/index.html']).sort());
  fs.rmSync(f.cwd, { recursive: true });
  const backup = path.join(f.root, 'restored-alias-proof');
  fs.cpSync(f.profile, backup, { recursive: true });
  const [, { reader }] = await versions.readers(backup, f.id, JSON.parse(JSON.stringify(second)), f.guard);
  const receipts = reader.packageFiles();
  assert.deepEqual(receipts.map(row => row.relative).sort(), names);
  assert.deepEqual(receipts.find(row => row.relative === 'site/index.html').aliases, []);
  const old = JSON.parse(JSON.stringify(second));
  for (const row of old.versions) delete row.aliases;
  const legacy = await versions.readers(backup, f.id, old, f.guard);
  assert.equal(legacy[1].reader.packageFiles()[0].aliases, undefined);
  if (insensitive) {
    assert.deepEqual(receipts.find(row => row.relative === 'site/Assets/Style.CSS').aliases.sort(), ['site/ASSETS/style.css', 'site/aSsEtS/style.css']);
    assert.deepEqual(receipts.find(row => row.relative === 'site/Assets/Icon.PNG').aliases.sort(), ['site/ASSETS/icon.png', 'site/aSsEtS/icon.png']);
    assert.deepEqual(receipts.find(row => row.relative === 'site/Images/Logo.PNG').aliases, ['site/images/logo.png']);
  }
});

test('output IPC preserves manifest exclusions on live versions and after reopening the archive', async t => {
  const f = fixture(t), turnId = 'manifest-turn', startedAt = Date.now() - 2000;
  const runtime = require('../main/conversation/artifact-runtime');
  const outputs = require('../main/pi-session/outputs');
  const before = await journal.snapshot(f.cwd);
  const names = ['final.pdf', 'explicit.pdf', 'unlisted.pdf', 'custom.pdf', 'verification.png'];
  for (const name of names) fs.writeFileSync(path.join(f.cwd, name), 'sample ' + name);
  fs.mkdirSync(path.join(f.cwd, '.soduwork'), { recursive: true });
  const manifest = path.join(f.cwd, '.soduwork', 'delivery.json');
  fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, deliverables: [
    { path: 'final.pdf', role: 'output' }, { path: 'explicit.pdf', primary: false },
    { path: 'custom.pdf', primary: false, role: 'private-custom-role' },
    { path: 'verification.png', role: 'verification' },
  ] }));
  const manifestAt = new Date(startedAt + 500);
  fs.utimesSync(manifest, manifestAt, manifestAt);
  const proof = { ...journal.compare(before, await journal.snapshot(f.cwd), { turnId }), startedAt };
  const snapshot = { startedAt, messages: [{ role: 'user', submissionId: turnId, text: 'Create a report' },
    { role: 'assistant', done: true, text: names.map(name => '`' + name + '`').join(', ') }] };
  const captured = await history.capture({ row: { id: f.id, cwd: f.cwd, adapterId: 'pi' }, journal: proof, snapshot, verifiedTurn: true });
  const persisted = await storage.preserve(f.profile, f.id, captured, undefined, f.guard);
  const saved = JSON.parse(JSON.stringify(persisted));
  const sessions = new Map(), handlers = new Map();
  require('../main/pi-session/artifact-ipc').install({ app: { getPath: () => f.profile },
    BrowserWindow: {}, ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, session: sessions, workDir: () => f.root });
  async function list(ref, handle) {
    sessions.set(ref, handle);
    runtime.bindTurnArchives(handle, () => versions.readers(f.profile, f.id, saved.archive, f.guard));
    const result = await handlers.get('pi-session-outputs')({}, ref);
    assert.equal(result.ok, true, result.reason);
    const frozen = result.artifacts.filter(row => row.versionId && row.turnId === turnId);
    assert.equal(frozen.length, names.length);
    assert.deepEqual(frozen.filter(row => row.primary).map(row => row.relative), ['final.pdf']);
    assert.deepEqual(Object.fromEntries(frozen.map(row => [row.relative, row.role])), {
      'final.pdf': 'output', 'explicit.pdf': 'supporting', 'unlisted.pdf': 'supporting',
      'custom.pdf': 'supporting', 'verification.png': 'verification',
    });
    return Object.fromEntries(frozen.map(row => [row.relative, row.artifactId]));
  }
  const live = await list('live-manifest', { cwd: f.cwd, sessionId: f.id, snapshot: () => snapshot,
    outputSnapshotAsync: async () => ({ ...await outputs.scanAsync(f.cwd, 0, startedAt, proof), fileChanges: proof }) });
  fs.rmSync(f.cwd, { recursive: true });
  const reopened = await list('reopened-manifest', { cwd: f.cwd, sessionId: f.id, localReplica: true,
    historyArtifacts: history.archivedView(f.profile, f.id, f.cwd, saved, f.guard, f.guard) });
  assert.deepEqual(reopened, live);
});

function handoffContext(f, session) {
  const handlers = new Map();
  const frame = {}, sender = { mainFrame: frame, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(require.resolve('../desk.html')).href };
  const event = { sender, senderFrame: frame };
  session.attachedWindow = { webContents: sender }; session.usageIdentity = {};
  require('../main/pi-session/artifact-ipc').install({ app: { getPath: () => f.profile },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, BrowserWindow: {},
    session: new Map([[f.id, session]]), workDir: () => f.root });
  const api = { outputs: (ref, options) => handlers.get('pi-session-outputs')(event, ref, options),
    checkMateOutput: (ref, id, expected) => handlers.get('mate-message-prepare-output')(event, ref, id, { ...expected, checkOnly: true }),
    prepareMateOutput: (...args) => handlers.get('mate-message-prepare-output')(event, ...args) };
  return { ref: f.id, api };
}

test('teammate handoff sends the chosen frozen plugin and its independent image after the workspace is gone', async t => {
  const f = fixture(t);
  const runtime = require('../main/conversation/artifact-runtime');
  const mate = require('../components/panels/chat-mate-mention');
  const draft = { key: 'race-track', name: 'Race track', version: '1.0.0', template: 'app',
    description: 'Review the racing game.', instructions: 'Use the attached game.',
    ui: { contributions: [{ id: 'race', title: 'Race', slot: 'workspace.navigation', source: { type: 'package', entry: 'ui/index.html' } }] },
    resources: [{ kind: 'ui', path: 'ui/index.html' }, { kind: 'asset', path: 'assets/icon.svg' }] };
  const files = version => ({
    'soduwork-plugin-draft.json': JSON.stringify({ ...draft, description: 'Race ' + version }),
    'ui/index.html': '<h1>game ' + version + '</h1>', 'assets/icon.svg': '<svg><title>' + version + '</title></svg>',
    'shot.png': 'screenshot ' + version,
  });
  const incomplete = files('incomplete');
  delete incomplete['assets/icon.svg'];
  await f.deliver('incomplete', incomplete);
  await f.deliver('first', files('first'));
  const archive = await f.deliver('second', files('second'));
  fs.rmSync(f.cwd, { recursive: true });
  const session = { sessionId: f.id, cwd: f.workspace };
  runtime.bindTurnArchives(session, () => versions.readers(f.profile, f.id, archive, f.guard));
  const context = handoffContext(f, session);
  const { api } = context;
  const { artifacts } = await api.outputs(f.id);
  const rows = await mate.conversationOutputs(context);
  const incompleteDraft = artifacts.find(item => item.turnId === 'incomplete' && item.relative === 'soduwork-plugin-draft.json');
  assert.match(rows.find(row => row.artifactId === incompleteDraft.artifactId).shareError, /assets\/icon\.svg/);
  const selected = artifacts.filter(item => item.turnId === 'first' &&
    ['soduwork-plugin-draft.json', 'shot.png'].includes(item.relative));
  assert.equal(selected.length, 2);
  assert.ok(rows.every(row => !['ui/index.html', 'assets/icon.svg'].includes(row.relative)));
  const message = await mate.outputPayload(context, rows.filter(row => selected.some(item => item.artifactId === row.artifactId)), 'first-only');
  session.detached = true;
  const denied = await api.prepareMateOutput(f.id, selected[0].artifactId, { at: selected[0].at, listedAt: Date.now() });
  assert.equal(denied.ok, false); assert.equal(denied.data, undefined);
  const packageFile = message.files.find(file => file.name.endsWith('.soduwork-plugin'));
  const imported = require('../main/plugin-package-reader.cjs').readPersonalArchive(Buffer.from(packageFile.data, 'base64'));
  const recipient = { getPath: () => path.join(f.root, 'recipient') };
  const personal = require('../main/personal-plugins');
  const installed = personal.create(recipient, imported);
  const restored = personal.exportDraft(recipient, installed.plugin.pluginId);
  assert.equal(restored.description, 'Race first');
  const asset = name => Buffer.from(restored.resources.find(row => row.path === name).content, 'base64').toString();
  assert.equal(asset('ui/index.html'), '<h1>game first</h1>');
  assert.equal(asset('assets/icon.svg'), '<svg><title>first</title></svg>');
  assert.equal(Buffer.from(message.files.find(file => file.name.endsWith('.png')).data, 'base64').toString(), 'screenshot first');
});

test('live teammate handoff packages the selected website and detects edits to a dependency after listing', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const outputs = require('../main/pi-session/outputs'), exporter = require('../main/conversation/mate-output.cjs');
  const { _readEntries } = require('../main/plugin-package-reader.cjs');
  fs.mkdirSync(path.join(f.cwd, 'site'));
  fs.writeFileSync(path.join(f.cwd, 'site/index.html'), '<link rel="stylesheet" href="game.css">');
  fs.writeFileSync(path.join(f.cwd, 'site/game.css'), 'body{color:red}');
  fs.writeFileSync(path.join(f.cwd, 'site/unrelated.txt'), 'another deliverable');
  const session = { sessionId: f.id, cwd: f.cwd, outputSnapshot: () => outputs.scan(f.cwd, 0, 0) };
  const web = (await runtime.snapshotAsync(session)).items.find(file => file.kind === 'website');
  // Use the original file timestamps for callers without a preflight revision.
  const fileTimes = ['site/index.html', 'site/game.css'].map(name => fs.statSync(path.join(f.cwd, name)).ctimeMs);
  const listedAt = Math.ceil(Math.max(...fileTimes));
  const legacy = await exporter.prepare(session, web.artifactId, { listedAt, at: web.at });
  assert.equal(legacy.preview.entry, 'site/index.html');

  // Model a renderer clock behind the filesystem on Windows.
  const expected = { listedAt: listedAt - 60_000, at: web.at };
  await assert.rejects(exporter.prepare(session, web.artifactId, expected), /成果已更新/);
  const check = await exporter.prepare(session, web.artifactId, { ...expected, checkOnly: true });
  assert.match(check.packageRevision, /^[a-f0-9]{64}$/);
  expected.packageRevision = check.packageRevision;
  const shared = await exporter.prepare(session, web.artifactId, expected);
  const bundle = _readEntries(Buffer.from(shared.data, 'base64'));
  assert.deepEqual([...bundle.keys()].sort(), ['site/game.css', 'site/index.html']);
  assert.equal(shared.preview.entry, 'site/index.html');
  await assert.rejects(exporter.prepare(session, web.artifactId, { ...expected, packageRevision: 'invalid' }), /成果已更新/);
  const css = path.join(f.cwd, 'site/game.css'), original = fs.statSync(css);
  fs.writeFileSync(css, 'body{color:tan}');
  fs.utimesSync(css, original.atime, original.mtime);
  await assert.rejects(exporter.prepare(session, web.artifactId, expected), /成果已更新/);
  fs.unlinkSync(path.join(f.cwd, 'site/game.css'));
  await assert.rejects(exporter.prepare(session, web.artifactId, expected), /game\.css/);
});

test('a handoff cannot absorb a separately listed file between enumeration and preflight', async t => {
  const f = fixture(t), outputs = require('../main/pi-session/outputs');
  const mate = require('../components/panels/chat-mate-mention');
  const context = handoffContext(f, { sessionId: f.id, cwd: f.cwd, outputSnapshot: () => outputs.scan(f.cwd, 0, 0) });
  const manifest = { schemaVersion: 1, deliverables: [
    { path: 'report.csv', files: ['legend.txt'] }, { path: 'extra.txt' },
  ] };
  const save = () => fs.writeFileSync(path.join(f.cwd, '.soduwork/delivery.json'), JSON.stringify(manifest));
  fs.mkdirSync(path.join(f.cwd, '.soduwork'), { recursive: true });
  for (const name of ['report.csv', 'legend.txt', 'extra.txt']) fs.writeFileSync(path.join(f.cwd, name), name);
  save();
  const check = context.api.checkMateOutput;
  context.api.checkMateOutput = (...args) => {
    manifest.deliverables[0].files.push('extra.txt');
    save();
    return check(...args);
  };
  const rows = await mate.conversationOutputs(context);
  assert.ok(rows.some(row => row.name === 'extra.txt' && !row.shareError));
  const report = rows.find(row => row.name === 'report.csv');
  assert.match(report.shareError, /成果清单已更新/);
  assert.equal((await mate.outputPayload(context, [report], 'report-only')).files.length, 0);

  context.api.checkMateOutput = check;
  const refreshed = await mate.conversationOutputs(context);
  assert.deepEqual(refreshed.map(row => row.name), ['report.csv']);
  const payload = await mate.outputPayload(context, refreshed, 'confirmed');
  const entries = require('../main/plugin-package-reader.cjs')._readEntries(Buffer.from(payload.files[0].data, 'base64'));
  assert.deepEqual([...entries.keys()].sort(), ['extra.txt', 'legend.txt', 'report.csv']);

  // The entry's own list can stay unchanged while a nested group adds a file.
  manifest.deliverables[0].files = ['legend.txt'];
  manifest.deliverables.push({ path: 'legend.txt', files: [] });
  save();
  context.api.checkMateOutput = (...args) => {
    manifest.deliverables[2].files = ['extra.txt'];
    save();
    return check(...args);
  };
  const nested = await mate.conversationOutputs(context);
  assert.match(nested.find(row => row.name === 'report.csv').shareError, /成果清单已更新/);
});

test('a declared multi-file handoff preserves a supporting file and identifies a missing member', async t => {
  const f = fixture(t), runtime = require('../main/conversation/artifact-runtime');
  const outputs = require('../main/pi-session/outputs'), prepare = require('../main/conversation/mate-output.cjs').prepare;
  const manifest = { schemaVersion: 1, deliverables: [{ path: 'report.csv', files: ['legend.txt'] }] };
  fs.mkdirSync(path.join(f.cwd, '.soduwork'), { recursive: true });
  fs.writeFileSync(path.join(f.cwd, '.soduwork/delivery.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(f.cwd, 'report.csv'), 'id,color');
  fs.writeFileSync(path.join(f.cwd, 'legend.txt'), 'color legend');
  const session = { sessionId: f.id, cwd: f.cwd, outputSnapshot: () => outputs.scan(f.cwd, 0, 0) };
  const rows = runtime.decorate(f.id, await runtime.snapshotAsync(session));
  const report = rows.find(row => row.name === 'report.csv');
  assert.deepEqual(report.handoffFiles, ['legend.txt']);
  // Windows file timestamps can be ahead of Date.now() just after the fixture writes.
  const fileTimes = ['.soduwork/delivery.json', report.name, ...report.handoffFiles]
    .map(relative => fs.statSync(path.join(f.cwd, relative)).ctimeMs);
  // Keep the renderer clock behind every member to exercise content-based validation.
  const expected = { at: report.at, listedAt: Math.floor(Math.min(...fileTimes)) - 60_000 };
  const check = await prepare(session, report.artifactId, { ...expected, checkOnly: true });
  assert.match(check.packageRevision, /^[a-f0-9]{64}$/);
  expected.packageRevision = check.packageRevision;
  const result = await prepare(session, report.artifactId, expected);
  const entries = require('../main/plugin-package-reader.cjs')._readEntries(Buffer.from(result.data, 'base64'));
  assert.equal(entries.get('legend.txt').toString(), 'color legend');
  fs.writeFileSync(path.join(f.cwd, 'extra.txt'), 'another supporting file');
  manifest.deliverables[0].files.push('extra.txt');
  fs.writeFileSync(path.join(f.cwd, '.soduwork/delivery.json'), JSON.stringify(manifest));
  await assert.rejects(prepare(session, report.artifactId, expected), /成果已更新/);
  manifest.deliverables[0].files = [];
  fs.writeFileSync(path.join(f.cwd, '.soduwork/delivery.json'), JSON.stringify(manifest));
  // A normal renderer clock must not let the single-file path bypass the checked package.
  await assert.rejects(prepare(session, report.artifactId, { ...expected, listedAt: Math.ceil(Math.max(...fileTimes)) }), /成果已更新/);
  manifest.deliverables[0].files = ['legend.txt'];
  fs.writeFileSync(path.join(f.cwd, '.soduwork/delivery.json'), JSON.stringify(manifest));
  fs.unlinkSync(path.join(f.cwd, 'legend.txt'));
  await assert.rejects(prepare(session, report.artifactId, expected), /成果依赖缺失：legend\.txt/);
});
