'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, getRunnerSessionDetails } = require('../main/agent-runtime/runner-adapter');
const artifacts = require('../main/conversation/artifact-runtime');
const outputs = require('../main/pi-session/outputs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await delay(10); } throw Error('Fixture timed out'); }
function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-output-reopen-'));
  t.after(() => { artifacts.closeAll(); fs.rmSync(cwd, { recursive: true, force: true }); });
  return cwd;
}
function put(cwd, name, text, time) {
  const file = path.join(cwd, name); fs.writeFileSync(file, text);
  fs.utimesSync(file, new Date(time), new Date(time)); return file;
}
for (const spec of catalog.runnerRuntimes()) test(spec.id + ': old outputs remain readable after archive restoration and another user turn', async t => {
  const cwd = workspace(t), old = Date.now() - 86400000, recent = Date.now() - 20000;
  // Old input files sort before every output; a whole-workspace scan would
  // exhaust its bounded index before discovering any of this chat's results.
  for (let i = 0; i < 61; i++) put(cwd, 'a-input-' + i + '.txt', 'existing input', old - 86400000);
  // Qwen's real Node runtime creates this cache after writing its report.
  // Runtime internals must not crowd completed documents out of any adapter.
  const cache = path.join(cwd, 'temp', 'node-compile-cache', 'v24-fixture');
  fs.mkdirSync(cache, { recursive: true });
  for (let i = 0; i < 100; i++) put(cache, i.toString(16), 'compiled runtime', recent + 4000);
  put(cwd, 'older-result.html', '<h1>previous result</h1>', old + 1000);
  put(cwd, 'earlier-report.md', '# Earlier report', old + 2000);
  put(cwd, 'current-report.md', '# Current report', recent + 1000);
  let next = false;
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: spec,
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected(spec.id);
      if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: true, models: [{ id: 'account-model' }] } };
      if (op === 'job.comment') { next = true; return { ok: true, data: { ok: true } }; }
      if (op === 'job.session') return { ok: true, data: { status: 'done', started: recent / 1000, ended: (recent + 5000) / 1000, firstStarted: old / 1000,
        items: [{ seq: 1, kind: 'user', text: 'create a website', at: new Date(old).toISOString() },
          { seq: 2, kind: 'say', text: 'older-result.html earlier-report.md' },
          { seq: 3, kind: 'user', text: 'summarize it', at: new Date(recent).toISOString() },
          { seq: 4, kind: 'say', text: 'current-report.md' }] } };
      return { ok: true, data: {} };
    } }
  });
  let session = await adapter.resumeSession({ native: { runner: { openOptions: { cwd, resumePath: 'archive-' + spec.id,
    ...require('./fixture/runner-access.cjs').interactiveGrant(spec.id, cwd) } } } });
  t.after(() => session.dispose());
  const handle = getRunnerSessionDetails(session).handle;
  await until(() => handle.snapshot().status === 'idle');
  assert.deepEqual(handle.outputs().map(x => x.name).sort(), ['current-report.md', 'earlier-report.md', 'older-result.html']);
  let rows = artifacts.snapshot(handle).items;
  assert.equal(rows.find(x => x.name === 'earlier-report.md').changedInTurn, false);
  assert.equal(rows.find(x => x.name === 'current-report.md').changedInTurn, true);
  const site = rows.find(x => x.name === 'older-result.html');
  const first = await artifacts.preview(handle, handle.ref, site.artifactId);
  assert.equal(first.ok, true); assert.match(await (await fetch(first.url)).text(), /previous result/);
  artifacts.closeRef(handle.ref);
  const restarted = await artifacts.preview(handle, handle.ref, site.artifactId);
  assert.equal(restarted.ok, true);
  await session.send({ text: 'continue with another question' }).completion;
  assert.equal(next, true);
  rows = artifacts.snapshot(handle).items;
  assert.ok(rows.some(x => x.artifactId === site.artifactId));
  assert.equal((await artifacts.action(handle, handle.ref, rows.find(x => x.name === 'earlier-report.md').artifactId, 'read', {})).text, '# Earlier report');
});
test('reopening retains every scanned HTML/Markdown result even if a later manifest names only the latest website', async t => {
  const cwd = workspace(t), now = Date.now();
  put(cwd, 'index.html', '<h1>new site</h1>', now);
  put(cwd, 'previous.html', '<h1>older site</h1>', now - 100000);
  put(cwd, 'previous.md', '# Older document', now - 100000);
  fs.mkdirSync(path.join(cwd, '.soduwork'));
  fs.writeFileSync(path.join(cwd, '.soduwork', 'delivery.json'), JSON.stringify({ schemaVersion: 1, deliverables: [{ path: 'index.html' }] }));
  const session = { cwd, outputSnapshot: () => outputs.scan(cwd, 0, 0) };
  const index = artifacts.snapshot(session);
  assert.equal(index.delivery.items.length, 1, 'delivery acceptance retains the existing manifest contract');
  assert.equal(index.items.length, 3, 'available file references must not be limited to the primary delivery list');
  const previous = index.items.find(x => x.name === 'previous.html');
  assert.equal(previous.primary, false);
  assert.equal((await artifacts.preview(session, 'restored-pi', previous.artifactId)).ok, true);
  assert.equal((await artifacts.action(session, 'restored-pi', index.items.find(x => x.name === 'previous.md').artifactId, 'read', {})).text, '# Older document');
});
test('a fresh conversation retains earlier turns without including pre-existing workspace files', async t => {
  const cwd = workspace(t);
  put(cwd, 'pre-existing.md', '# Existing workspace input', Date.now() - 86400000);
  let handle, round = 0, started;
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime('opencode'),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      if (op === 'job.dispatch' || op === 'job.comment') {
        round++; started = Date.now();
        put(cwd, 'result-' + round + '.md', '# Result ' + round, started);
        return { ok: true, data: { ref: handle.sessionId } };
      }
      if (op === 'job.session') return { ok: true, data: { status: 'done', started: started / 1000,
        ended: Date.now() / 1000, round, items: [{ seq: round * 2 - 1, kind: 'user', text: 'create ' + round,
          at: new Date(started).toISOString() }, { seq: round * 2, kind: 'say', text: 'result-' + round + '.md' }] } };
      return { ok: true, data: {} };
    } }
  });
  const session = await adapter.createSession({ native: { runner: { openOptions: { cwd } } } });
  t.after(() => session.dispose());
  handle = getRunnerSessionDetails(session).handle;
  assert.equal((await session.send({ text: 'create 1' }).completion).ok, true);
  await delay(10);
  assert.equal((await session.send({ text: 'create 2' }).completion).ok, true);
  const rows = handle.outputSnapshot().files;
  assert.deepEqual(rows.map(x => x.name).sort(), ['result-1.md', 'result-2.md']);
  assert.equal(rows.find(x => x.name === 'result-1.md').changedInTurn, false);
  assert.equal(rows.find(x => x.name === 'result-2.md').changedInTurn, true);
});
test('an undated legacy archive keeps its recovery scope after a newly timestamped follow-up', async t => {
  const cwd = workspace(t);
  put(cwd, 'older-result.md', '# Legacy result', Date.now() - 86400000);
  let next = false;
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime('opencode'),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      if (op === 'job.comment') next = true;
      if (op === 'job.session') return { ok: true, data: { status: 'done', items: next
        ? [{ seq: 3, kind: 'user', text: 'continue', at: new Date().toISOString() }, { seq: 4, kind: 'say', text: 'done' }]
        : [{ seq: 1, kind: 'user', text: 'write a report' }, { seq: 2, kind: 'say', text: 'older-result.md' }] } };
      return { ok: true, data: {} };
    } }
  });
  const session = await adapter.resumeSession({ native: { runner: { openOptions: { cwd, resumePath: 'undated' } } } });
  t.after(() => session.dispose());
  const handle = getRunnerSessionDetails(session).handle;
  await until(() => handle.snapshot().status === 'idle');
  const id = artifacts.snapshot(handle).items.find(x => x.name === 'older-result.md').artifactId;
  assert.equal((await session.send({ text: 'continue' }).completion).ok, true);
  assert.equal((await artifacts.action(handle, handle.ref, id, 'read', {})).text, '# Legacy result');
});

test('Runner keeps the project cwd but only freezes files staged for this conversation', async t => {
  const cwd = workspace(t);
  const workspaces = require('../main/conversation/delivery-workspace.cjs');
  const deliveryWorkspace = workspaces.allocate(cwd);
  const other = workspaces.allocate(cwd);
  let handle, start;
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime('opencode'),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op, params) {
      if (op === 'job.dispatch') {
        assert.equal(params.ctx.workDir, cwd);
        assert.ok(params.task.note.includes(deliveryWorkspace.key));
        start = Date.now();
        fs.writeFileSync(path.join(cwd, 'source.md'), 'requested edit');
        // Give both outputs the dispatch timestamp so only the conversation directory distinguishes them.
        for (const [assignment, content] of [[other, 'foreign'], [deliveryWorkspace, 'own']]) {
          put(workspaces.ensure(cwd, assignment), 'index.html', content, start);
        }
        return { ok: true, data: { ref: handle.sessionId } };
      }
      if (op === 'job.session') return { ok: true, data: { status: 'done', started: start / 1000,
        ended: Date.now() / 1000, round: 1, items: [
          { seq: 1, kind: 'user', text: 'create it', at: new Date(start).toISOString() },
          { seq: 2, kind: 'say', text: 'index.html' }] } };
      return { ok: true, data: {} };
    } },
  });
  const session = await adapter.createSession({ native: { runner: { openOptions: { cwd, deliveryWorkspace,
    contextPrompts: [workspaces.prompt(deliveryWorkspace)] } } } });
  t.after(() => session.dispose());
  handle = getRunnerSessionDetails(session).handle;
  const captures = [];
  handle.captureArtifactTurn = async journal => { captures.push(structuredClone(journal)); };
  assert.equal((await session.send({ text: 'create it' }).completion).ok, true);
  const rows = (await handle.outputSnapshotAsync()).files;
  assert.deepEqual(rows.map(file => file.relative), ['index.html']);
  assert.equal(fs.readFileSync(rows[0].path, 'utf8'), 'own');
  assert.ok(handle.fileChanges.files.some(file => file.path === 'source.md'));
  assert.deepEqual(handle.uiSnapshot().fileChanges.files.map(file => file.path), ['index.html']);
  assert.equal(captures.length, 1);
  assert.equal(captures[0].cwd, deliveryWorkspace.draftRoot);
  assert.equal(captures[0].userMessageIndex, 0);
  assert.deepEqual(captures[0].files.map(file => file.path), ['index.html']);
});

for (const adapterId of ['opencode', 'qwen', 'codex']) test(adapterId + ': a failed turn retains its generated image after the workspace is removed', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'failed-output-reopen-')));
  const ref = 'chat-native-1234', workRoot = path.join(root, 'workspaces'), profile = path.join(root, 'profile');
  const scratch = adapterId === 'opencode';
  const cwd = scratch ? path.join(workRoot, 'temp', ref) : path.join(root, 'project');
  fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(profile);
  const spaces = require('../main/conversation/delivery-workspace.cjs');
  const workspaceScope = scratch ? null : spaces.allocate(cwd);
  const draft = scratch ? cwd : spaces.ensure(cwd, workspaceScope);
  const shot = '.soduwork/evidence/preview.png', tmp = '.soduwork/tmp/preview.png';
  for (const name of [shot, tmp]) fs.mkdirSync(path.dirname(path.join(draft, name)), { recursive: true });
  const workspaceBinding = scratch && { ...require('../main/conversation/workspace-binding.cjs').capture(cwd), scratchRef: ref };
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/askAAAAASUVORK5CYII=', 'base64');
  put(draft, 'existing.png', image, Date.now() - 86400000);
  const prompt = 'Draw a dragonfly', ended = 'The model stopped after writing the image.';
  let handle, started;
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime(adapterId),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: true, models: [{ id: 'account-model' }] } };
      if (op === 'job.dispatch') {
        started = Date.now();
        put(draft, 'dragonfly.png', image, started - 10000);
        put(draft, shot, image, started);
        put(draft, tmp, image, started);
        put(scratch ? path.dirname(cwd) : cwd, 'unrelated.png', image, started);
        return { ok: true, data: { ref: handle.sessionId } };
      }
      if (op === 'job.session') return { ok: true, data: { status: 'failed', error: ended,
        started: started / 1000, ended: Date.now() / 1000, items: [
          { seq: 1, kind: 'user', text: prompt, at: new Date(started).toISOString() },
          { seq: 2, kind: 'say', text: '![Dragonfly](dragonfly.png)' },
        ] } };
      return { ok: true, data: {} };
    } },
  });
  const session = await adapter.createSession({ native: { runner: { openOptions: { ref, cwd, deliveryWorkspace: workspaceScope,
    ...(scratch ? { scratchWorkRoot: workRoot, workspaceBinding } : {}) } } } });
  handle = getRunnerSessionDetails(session).handle;
  const id = handle.sessionId;
  const account = require('./helpers/platform-session-fixture.cjs').identity();
  const openHistory = () => require('../main/conversation/shared-history.cjs').create({
    app: { getPath: () => profile }, identityOf: () => account, workRoot: () => workRoot,
    session: { historyEntry: async () => ({ ok: false, notFound: true }), archivedConversation: async () => null },
  });
  let history = openHistory();
  t.after(async () => {
    await session.dispose();
    await history.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  history.observe(handle, account);
  await history.deliveryWorkspaceReady(handle);
  const result = await session.send({ text: prompt }).completion;
  assert.equal(result.ok, false);
  assert.equal(handle.snapshot().status, 'unreachable');
  assert.equal(handle.snapshot().completion.reason, 'error');
  const archived = (await history.store.deviceHistory(id))?.localArtifactHistory?.archive;
  assert.deepEqual(archived?.files.map(file => file.relative).sort(), [shot, 'dragonfly.png']);
  assert.equal((await handle.outputSnapshotAsync()).files.find(file => file.name === 'dragonfly.png')?.changedInTurn, true);
  await history.close();
  fs.rmSync(cwd, { recursive: true });
  history = openHistory();
  const view = await history.open(id, { historyPreview: true });
  const listed = await artifacts.viewSnapshotAsync(view);
  const evidence = listed.items.find(item => item.relative === shot);
  assert.equal(evidence?.processEvidence, true);
  assert.equal((await artifacts.action(view, view.ref, evidence.artifactId, 'image-full', {})).data, image.toString('base64'));
  const file = listed.items.find(item => item.relative === 'dragonfly.png');
  assert.ok(file);
  const preview = await artifacts.action(view, view.ref, file.artifactId, 'image-full', {});
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.data, image.toString('base64'));
});

test('a refused dispatch cannot claim a concurrent workspace write as a failed turn output', async t => {
  const cwd = workspace(t);
  const spaces = require('../main/conversation/delivery-workspace.cjs');
  const deliveryWorkspace = spaces.allocate(cwd), draft = spaces.ensure(cwd, deliveryWorkspace);
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime('opencode'),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      if (op === 'job.dispatch') {
        fs.writeFileSync(path.join(draft, 'concurrent.txt'), 'created outside the refused request');
        return { ok: false, error: 'refused before admission' };
      }
      return { ok: true, data: {} };
    } },
  });
  const session = await adapter.createSession({ native: { runner: { openOptions: { cwd, deliveryWorkspace } } } });
  t.after(() => session.dispose());
  const handle = getRunnerSessionDetails(session).handle, captures = [];
  handle.captureArtifactTurn = async journal => { captures.push(journal); };
  const result = await session.send({ text: 'Create a file' }).completion;
  assert.equal(result.ok, false);
  assert.equal(result.notSent, true);
  assert.deepEqual(captures, []);
});
