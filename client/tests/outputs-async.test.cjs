'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const outputs = require('../main/pi-session/outputs');
const runtime = require('../main/conversation/artifact-runtime');

test('journal inventory recovery preserves scope, exclusion rules and completeness requirements', async t => {
  const {cwd, write} = fixture(t), since = Date.now() - 1000;
  const journal = require('../main/conversation/file-change-journal');
  write('historical.md', 1000);
  const before = await journal.snapshot(cwd);
  write('new.md', 1000); write('node_modules/private.md', 1000); write('.hidden.md', 1000);
  const changes = journal.compare(before, await journal.snapshot(cwd), {turnId:'turn'});
  const sync = outputs.scan(cwd, since, since, changes);
  const asyncScan = await outputs.scanAsync(cwd, since, since, changes);
  assert.deepEqual(asyncScan.files.map(x => x.relative), ['new.md']);
  assert.deepEqual(sync, asyncScan);
  for (const bad of [{...changes, truncated:true}, {...changes, cwd:path.dirname(cwd)},
    {...changes, files:changes.files.map(x => ({...x, after:{...x.after, hash:'meta:7:1000'}}))}]) {
    assert.deepEqual((await outputs.scanAsync(cwd, since, since, bad)).files, []);
  }
  const [recovered, ordinary] = await Promise.all([
    outputs.scanAsync(cwd, since, since, changes), outputs.scanAsync(cwd, since, since),
  ]);
  assert.equal(recovered.files.length, 1); assert.equal(ordinary.files.length, 0);
});

test('journal recovery accepts a workspace root alias without following links inside it', async t => {
  const {cwd, write} = fixture(t), since = Date.now() - 1000;
  const journal = require('../main/conversation/file-change-journal');
  const before = await journal.snapshot(cwd);
  write('report.md', 1000);
  const changes = journal.compare(before, await journal.snapshot(cwd), {turnId:'turn'});
  const other = fixture(t), alias = path.join(other.cwd, 'workspace');
  fs.symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await outputs.scanAsync(alias, since, since, changes)).files.map(x => x.relative), ['report.md']);
  assert.deepEqual(outputs.scan(alias, since, since, changes).files.map(x => x.relative), ['report.md']);
});

test('a journal may mark a file from earlier in the same session only while its bytes match', async t => {
  const { cwd, write } = fixture(t), turn = Date.now(), since = turn - 2000, at = turn - 1000;
  const journal = require('../main/conversation/file-change-journal');
  write('historical.md', at, 'Unchanged');
  const before = await journal.snapshot(cwd);
  write('report.md', at, 'Original');
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'current' });
  for (const content of ['Original', 'Replaced']) {
    write('report.md', at, content);
    for (const scan of [outputs.scan, outputs.scanAsync]) {
      const result = await scan(cwd, since, turn, changes);
      assert.equal(result.files.find(file => file.name === 'report.md')?.changedInTurn, content === 'Original');
      assert.equal(result.files.find(file => file.name === 'historical.md')?.changedInTurn, false);
      assert.equal(result.delivery.items.some(file => file.name === 'report.md' && file.changedInTurn), content === 'Original');
    }
  }
});

test('linked older files stay in session inventory but only matching receipts attest this turn', async t => {
  const { cwd, write } = fixture(t), turn = Date.now(), since = turn - 2000, at = turn - 1000;
  const journal = require('../main/conversation/file-change-journal');
  const names = ['minutes.md', 'roster.csv'];
  write('older.md', at, 'Earlier, unrelated work');
  const before = await journal.snapshot(cwd);
  for (const name of names) write(name, at, 'Original');
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'turn' });
  const pack = scan => ({ ...scan, fileChanges: changes });
  const handle = { cwd, sessionId: 'chat', snapshot: () => ({ status: 'idle', messages: [
    { role: 'user', text: 'Please deliver the minutes and roster.', submissionId: 'turn', sentAt: turn },
    { role: 'assistant', text: 'Ready: [minutes](minutes.md) and [roster](roster.csv).' },
  ] }), outputSnapshot: () => pack(outputs.scan(cwd, since, turn, changes)),
  outputSnapshotAsync: async () => pack(await outputs.scanAsync(cwd, since, turn, changes)) };
  for (let replaced = 0; replaced <= names.length; replaced++) {
    if (replaced) write(names[replaced - 1], at, 'Replaced');
    const verified = names.slice(replaced);
    for (const scan of [handle.outputSnapshot(), await handle.outputSnapshotAsync()]) {
      assert.deepEqual(scan.files.map(file => file.relative).sort(), ['minutes.md', 'older.md', 'roster.csv']);
      assert.equal(scan.files.find(file => file.relative === 'older.md').changedInTurn, false);
      assert.deepEqual(scan.files.filter(file => file.changedInTurn).map(file => file.relative).sort(), verified);
    }
    for (const index of [runtime.snapshot(handle), await runtime.snapshotAsync(handle)]) {
      assert.deepEqual(index.delivery.items.filter(file => file.primary).map(file => file.relative).sort(), verified);
      assert.deepEqual(index.items.filter(file => file.primary).map(file => file.relative).sort(), verified);
      if (verified.length) assert.equal(index.delivery.source, 'conversation');
      if (replaced) assert.ok(index.delivery.warnings.length, 'A stale final link remains unresolved');
    }
    const capture = require('../main/pi-session/task-delivery.cjs').capture(handle, 'completed');
    if (replaced) await assert.rejects(capture, /变化|更新/);
    else assert.deepEqual((await capture).files.map(file => file.name).sort(), names);
  }
});

test('replaced pre-session outputs can reject exact names without appearing in the workspace inventory', async t => {
  const { cwd, write } = fixture(t), turn = Date.now(), since = turn - 2000, oldTime = since - 1000;
  const names = ['minutes.md', 'roster.csv'];
  write('older.md', turn - 1000, 'Unrelated');
  const journal = require('../main/conversation/file-change-journal'), before = await journal.snapshot(cwd);
  for (const name of names) write(name, oldTime, 'Original');
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'current' });
  let answer, submissionId = 'current';
  const handle = { cwd, sessionId: 'local', snapshot: () => ({ status: 'idle', messages: [
    { role: 'user', text: 'Deliver the minutes and roster.', submissionId, sentAt: turn },
    { role: 'assistant', text: answer },
  ] }), outputSnapshot: () => ({ ...outputs.scan(cwd, since, turn, changes), fileChanges: changes }),
  outputSnapshotAsync: async () => ({ ...await outputs.scanAsync(cwd, since, turn, changes), fileChanges: changes }) };
  for (let replaced = 1; replaced <= names.length; replaced++) {
    write(names[replaced - 1], oldTime, 'Replaced');
    const verified = names.slice(replaced);
    for (answer of ['Saved [minutes](minutes.md) and [roster](roster.csv).', 'Saved minutes.md and roster.csv.']) {
      for (const scan of [outputs.scan, outputs.scanAsync]) {
        const inventory = await scan(cwd, since, turn, changes);
        assert.deepEqual(inventory.files.map(file => file.relative).sort(), ['older.md', ...verified].sort());
        for (const missing of names.slice(0, replaced)) assert.ok(!JSON.stringify(inventory).includes(missing));
      }
      for (const view of [runtime.snapshot(handle), await runtime.snapshotAsync(handle)]) {
        assert.deepEqual(view.items.filter(item => item.primary).map(item => item.relative), verified);
        assert.ok(view.delivery.warnings.length);
      }
      await assert.rejects(require('../main/pi-session/task-delivery.cjs').capture(handle, 'completed'), /变化/);
    }
  }
  answer = 'Saved old-minutes.md and roster.csv.bak.';
  assert.deepEqual((await runtime.snapshotAsync(handle)).delivery.warnings, []);
  answer = 'Saved minutes.md and roster.csv.';
  submissionId = 'other-turn';
  assert.deepEqual((await runtime.snapshotAsync(handle)).delivery.warnings, []);
  submissionId = 'current';
  fs.unlinkSync(path.join(cwd, names[0]));
  write(names[1], oldTime + 100, 'Original');
  assert.deepEqual((await runtime.snapshotAsync(handle)).delivery.warnings, []);
});

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-output-async-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(cwd)), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(cwd).startsWith('soduwork-output-async-'));
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const write = (name, at = Date.now(), text = 'result') => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.utimesSync(file, at / 1000, at / 1000);
    return file;
  };
  return { cwd, write };
}

test('completed content changes retain an indexed edit despite timestamp precision drift', async t => {
  const { cwd, write } = fixture(t), turn = Date.now();
  const journal = require('../main/conversation/file-change-journal');
  write('report.md', turn - 2, 'before');
  write('unchanged.md', turn - 2, 'untouched');
  const before = await journal.snapshot(cwd);
  write('report.md', turn - 2, 'edited');
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'completed' });
  const scanned = await outputs.scanAsync(cwd, turn - 1000, turn);
  assert.ok(scanned.files.every(file => !file.changedInTurn));
  const marked = await outputs.scanAsync(cwd, turn - 1000, turn, changes);
  assert.deepEqual(marked.files.filter(file => file.changedInTurn).map(file => file.name), ['report.md']);
  assert.equal(marked.delivery.items.find(file => file.name === 'report.md').changedInTurn, true);
  assert.ok(scanned.files.every(file => !file.changedInTurn), 'Keep the original scan immutable');
  const truncated = await outputs.scanAsync(cwd, turn - 1000, turn, {...changes, truncated:true});
  assert.ok(truncated.files.every(file => !file.changedInTurn),
    'an incomplete before inventory must not promote historical files as new');
  for (const change of [{ size: 999 }, { mtimeMs: turn + 99 }, { mtimeMs: NaN }, { mtimeMs: Infinity },
    { path: '../outside.md' }, { exists: false }]) {
    const stale = structuredClone(changes); Object.assign(stale.files[0].after, change);
    for (const scan of [outputs.scan, outputs.scanAsync]) {
      const current = await scan(cwd, turn - 1000, turn, stale);
      assert.ok(current.files.every(file => !file.changedInTurn));
    }
  }
  write('report.md', turn - 2, 'forged');
  const replaced = await outputs.scanAsync(cwd, turn - 1000, turn, changes);
  assert.ok(replaced.files.some(file => file.name === 'report.md' && !file.changedInTurn));
});

test('inventory compares file and conversation boundaries at the same millisecond precision', async t => {
  const { cwd, write } = fixture(t), since = 1700000000123;
  for (const name of ['boundary.md', 'previous.md', 'next.md']) write(name, since);
  const times = { 'boundary.md': since - 0.001, 'previous.md': since - 1, 'next.md': since + 1 };
  const statSync = fs.statSync.bind(fs), statAsync = fs.promises.stat.bind(fs.promises);
  const withTime = (file, stat) => {
    const time = times[path.basename(String(file))];
    if (time !== undefined) stat.mtimeMs = time;
    return stat;
  };
  t.mock.method(fs, 'statSync', (file, ...args) => withTime(file, statSync(file, ...args)));
  t.mock.method(fs.promises, 'stat', async (file, ...args) => withTime(file, await statAsync(file, ...args)));
  for (const scan of [outputs.scan, outputs.scanAsync]) {
    const result = await scan(cwd, since, since);
    assert.deepEqual(result.files.map(file => [file.name, file.at, file.changedInTurn]),
      [['next.md', since + 1, true], ['boundary.md', since, true]]);
    assert.deepEqual((await scan(cwd, since + 1, since + 1)).files.map(file => file.name), ['next.md']);
  }
});

test('async inventory preserves time filters, depth, exclusions, ordering and the 60-file shortlist', async t => {
  const { cwd, write } = fixture(t), since = Date.now() - 10000;
  write('old.md', since - 1);
  write('report.md', since + 2000);
  write('one/two/three/deep.md', since + 1000);
  for (const name of ['one/two/three/four/too-deep.md', '.hidden.md', 'half.tmp',
    'node_modules/ignored.md', 'skills/ignored.md', '.pi/ignored.md']) write(name, since + 3000);
  const initial = await outputs.scanAsync(cwd, since, since + 1500);
  assert.deepEqual(initial, outputs.scan(cwd, since, since + 1500));
  assert.deepEqual(initial.files.map(file => [file.relative, file.changedInTurn]),
    [['report.md', true], ['one/two/three/deep.md', false]]);
  for (let i = 0; i < 70; i++) write('a-folder/' + String(i).padStart(3, '0') + '.txt', since + 5000 + i);
  const capped = await outputs.scanAsync(cwd, since, since + 1500);
  assert.deepEqual(capped, outputs.scan(cwd, since, since + 1500));
  assert.equal(capped.files.length, 60);
  assert.equal(capped.truncated, true);
  assert.ok(capped.files.some(file => file.relative === 'report.md'), 'root files keep traversal priority');
});

test('old workspaces yield to the event loop, merge matching requests and globally bound metadata IO', async t => {
  const a = fixture(t), b = fixture(t), since = Date.now() - 10000;
  for (const f of [a, b]) {
    for (let i = 0; i < 180; i++) f.write('old/' + i + '.txt', since - 1000);
    f.write('z-results/new.md', since + 1000);
  }
  const stat = fs.promises.stat.bind(fs.promises);
  let active = 0, peak = 0, count = 0, ticks = 0;
  t.mock.method(fs, 'readdirSync', () => { throw Error('synchronous traversal reached the event loop'); });
  t.mock.method(fs.promises, 'stat', async (...args) => {
    active++; peak = Math.max(peak, active); count++;
    try {
      await new Promise(resolve => setImmediate(() => { ticks++; resolve(); }));
      return await stat(...args);
    } finally { active--; }
  });
  const first = outputs.scanAsync(a.cwd, since, since);
  assert.equal(outputs.scanAsync(a.cwd, since, since), first);
  const [left, right] = await Promise.all([first, outputs.scanAsync(b.cwd, since, since)]);
  assert.deepEqual(left.files.map(file => file.relative), ['z-results/new.md']);
  assert.deepEqual(right.files.map(file => file.relative), ['z-results/new.md']);
  assert.equal(count, 362, 'two matching requests share a single inventory walk');
  assert.ok(peak > 1 && peak <= 16, 'all scans share the 16-operation IO bound: ' + peak);
  assert.ok(ticks >= 362, 'main-process callbacks run during inventory collection');
  t.mock.restoreAll();
});

test('different conversation time boundaries remain isolated and subsequent scans observe new files', async t => {
  const { cwd, write } = fixture(t), since = Date.now() - 10000;
  write('old.md', since - 1000); write('current.md', since + 1000);
  const [all, current] = await Promise.all([outputs.scanAsync(cwd, 0), outputs.scanAsync(cwd, since)]);
  assert.equal(all.files.length, 2); assert.equal(current.files.length, 1);
  write('later.md', since + 2000);
  assert.equal((await outputs.scanAsync(cwd, since)).files.length, 2);
  assert.deepEqual(await outputs.scanAsync('', 0), outputs.scan('', 0));
});

test('directory errors and rejected scans do not leave stale pending work or consume IO slots', async t => {
  const { cwd, write } = fixture(t); write('report.md');
  const readdir = fs.promises.readdir.bind(fs.promises);
  let unreadable = true;
  t.mock.method(fs.promises, 'readdir', (...args) => {
    if (unreadable) { unreadable = false; return Promise.reject(Object.assign(Error('unavailable'), { code: 'EACCES' })); }
    return readdir(...args);
  });
  assert.equal((await outputs.scanAsync(cwd, 0)).files.length, 0);
  assert.equal((await outputs.scanAsync(cwd, 0)).files.length, 1);
  const contract = require('../main/conversation/delivery-contract'), classify = contract.classify;
  let fail = true;
  t.mock.method(contract, 'classify', (...args) => {
    if (fail) { fail = false; throw Error('index failure'); }
    return classify(...args);
  });
  await assert.rejects(outputs.scanAsync(cwd, 0), /index failure/);
  assert.equal((await outputs.scanAsync(cwd, 0)).files.length, 1);
  t.mock.restoreAll();
});

test('artifact listing, opening and library export use async session inventory and retain path checks', async t => {
  const { cwd, write } = fixture(t); write('report.md', Date.now(), '# Report');
  let scans = 0;
  const session = { cwd, outputSnapshot() { assert.fail('legacy synchronous scan used'); },
    outputSnapshotAsync() { scans++; return outputs.scanAsync(cwd, 0); } };
  const index = await runtime.snapshotAsync(session), item = index.items.find(row => row.name === 'report.md');
  assert.ok(item?.artifactId);
  assert.equal((await runtime.resolveAsync(session, item.artifactId)).path,
    await fs.promises.realpath(path.join(cwd, 'report.md')));
  assert.equal((await runtime.action(session, 'async-report', item.artifactId, 'read', {})).text, '# Report');
  const uploaded = await require('../main/library-output.cjs').readAsync(session, { artifactId: item.artifactId });
  assert.equal(Buffer.from(uploaded.data, 'base64').toString(), '# Report');
  assert.equal(scans, 4);
  assert.equal((await runtime.resolveAsync(session, 'not-in-this-session')).ok, false);
  const handlers = new Map();
  require('../main/pi-session/artifact-ipc').install({ app: { getPath: () => cwd },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, BrowserWindow: {}, workDir: () => cwd,
    session: { get: ref => ref === 'async-report' ? session : null } });
  const listed = await handlers.get('pi-session-outputs')({}, 'async-report');
  assert.equal(listed.ok, true); assert.equal(listed.files[0].name, 'report.md');
  assert.equal(listed.artifacts[0].artifactId, item.artifactId);
  assert.equal((await handlers.get('pi-session-outputs')({}, 'missing')).ok, false);
});

test('historical output and reply indexes share one resolved session and overlap without retaining stale links', async t => {
  const { cwd } = fixture(t), handlers = new Map(), ref = 'history-preview';
  const sender = { mainFrame: {}, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(require.resolve('../desk.html')).href };
  const event = { sender, senderFrame: sender.mainFrame };
  const original = { attachedWindow: { webContents: sender }, usageIdentity: {} };
  const sessions = new Map([[ref, original]]);
  const links = [{ token: 'a'.repeat(64), messageIndex: 1, relative: 'example.js' }];
  let resolved = 0, authorized = 0, reads = 0, deny = false;
  const lifetime = new AbortController();
  t.mock.method(require('../main/device-auth'), 'lifetimeSignal', () => lifetime.signal);
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const handle = { historyArtifacts: {
    async snapshotAsync() { await ready; return { items: [], delivery: { items: [] } }; },
    async authorize() { authorized++; if (deny) throw Error('expired'); },
  } };
  runtime.bindReplyFiles(handle, async () => { reads++; return links; });
  require('../main/pi-session/artifact-ipc').install({ app: { getPath: () => cwd }, BrowserWindow: {},
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, session: sessions, workDir: () => cwd,
    resolveSession: async value => { assert.equal(value, original); resolved++; return handle; } });
  const list = () => handlers.get('pi-session-outputs')(event, ref, { replyFiles: true });
  const pending = list();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1, 'the reply index starts while the gallery is still pending');
  assert.equal(authorized, 0);
  original.detached = true;
  release();
  const stale = await pending;
  assert.equal(stale.ok, false);
  assert.ok(!stale.replyFiles?.length);
  original.detached = false;
  const fresh = await list();
  assert.deepEqual(fresh.replyFiles, links);
  assert.equal(resolved, 2);
  assert.equal(authorized, 2);
  deny = true;
  assert.equal((await list()).ok, false);
  deny = false;
  const otherFrame = await handlers.get('pi-session-outputs')({ sender, senderFrame: {} }, ref, { replyFiles: true });
  assert.deepEqual(otherFrame.replyFiles, []);
  assert.equal(reads, 3);
  handle.historyArtifacts.authorize = async () => lifetime.abort();
  assert.equal((await list()).ok, false, 'a late sign-out invalidates the early reply index');
  sessions.delete(ref);
  assert.equal((await list()).ok, false);
});

test('closing a conversation while its async inventory loads cannot start a preview server later', async t => {
  const { cwd, write } = fixture(t); write('index.html', Date.now(), '<h1>Result</h1>');
  const inventory = outputs.scan(cwd, 0);
  const id = runtime.snapshot({ cwd, outputSnapshot: () => inventory }).items[0].artifactId;
  let release;
  const session = { cwd, outputSnapshotAsync: () => new Promise(resolve => { release = resolve; }) };
  const pending = runtime.preview(session, 'closed-during-scan', id);
  runtime.closeRef('closed-during-scan'); release(inventory);
  assert.equal((await pending).ok, false);
  assert.equal([...runtime._records.values()].some(record => record.ref === 'closed-during-scan'), false);
  const stopped = runtime.preview(session, 'stopped-during-scan', id);
  await runtime.action(session, 'stopped-during-scan', id, 'stop', {});
  release(inventory);
  assert.equal((await stopped).ok, false);
  assert.equal([...runtime._records.values()].some(record => record.ref === 'stopped-during-scan'), false);
});

test('plugin draft inspection uses async inventory without falling back to a synchronous workspace walk', async t => {
  const { cwd, write } = fixture(t), reader = require('../main/pi-session/plugin-draft');
  write(reader.DRAFT_NAME, Date.now(), JSON.stringify({ name: 'Async plugin' }));
  const session = { cwd, sessionId: 'async-plugin', outputSnapshot() { assert.fail('synchronous plugin scan'); },
    outputSnapshotAsync: () => outputs.scanAsync(cwd, 0) };
  const recent = await reader.readRecentAsync([session]);
  assert.equal(recent.ok, true); assert.equal(recent.body.name, 'Async plugin');
  const index = await runtime.snapshotAsync(session);
  const read = await reader.readSessionAsync(session, index.items.find(item => item.pluginDraft).artifactId);
  assert.equal(read.ok, true); assert.equal(read.body.name, 'Async plugin');
});

test('an in-flight index cannot be relabeled after cloud handoff, account or workspace changes', async t => {
  const { cwd, write } = fixture(t); write('report.md');
  const inventory = outputs.scan(cwd, 0);
  for (const change of [
    session => { session.outputSnapshotAsync = async () => ({ files: [] }); },
    session => { session.cwd = path.join(cwd, 'cloud'); },
    session => { session.deliveryOwner = 'new-owner'; },
  ]) {
    let release;
    const session = { cwd, sessionId: 'source-change', deliveryOwner: 'original-owner',
      outputSnapshotAsync: () => new Promise(resolve => { release = resolve; }) };
    const pending = runtime.snapshotAsync(session);
    change(session); release(inventory);
    await assert.rejects(pending, /来源已变化/);
  }
});

test('Pi and Runner runtime artifact contracts use async inventories while old Pi handles stay compatible', async t => {
  const { cwd, write } = fixture(t); write('report.md');
  const { createPiRuntimeAdapter } = require('../main/agent-runtime/pi-adapter');
  const handle = { sessionId: 'async-pi', on: () => () => {}, close() {},
    snapshot: () => ({ status: 'idle', messages: [], tools: [], execution: {} }),
    outputs() { assert.fail('runtime contract used the synchronous Pi inventory'); },
    outputSnapshotAsync: () => outputs.scanAsync(cwd, 0) };
  const pi = await createPiRuntimeAdapter({ sessionModule: { probe: () => ({ ok: true }),
    open: async () => ({ ok: true, session: handle }) } }).createSession({ workspace: { path: cwd } });
  t.after(() => pi.dispose());
  assert.equal((await pi.artifacts())[0].name, 'report.md');
  const legacy = { files: [{ name: 'legacy.md' }] };
  delete handle.outputSnapshotAsync; handle.outputs = () => legacy;
  assert.equal(pi.artifacts(), legacy);

  const { createRunnerRuntimeAdapter, getRunnerSessionDetails } = require('../main/agent-runtime/runner-adapter');
  const app = { getPath: () => cwd };
  const runner = await createRunnerRuntimeAdapter({ app,
    runtimeSpec: require('../main/agent-runtime/runtime-catalog').runtime('opencode'),
    runnerRuntime: { rpc() { assert.fail('artifact listing must not invoke a model or Runner job'); } },
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture' } }) },
  }).createSession({ native: { runner: { openOptions: { app, cwd, ref: 'async-artifacts', identity: {} } } } });
  t.after(() => runner.dispose());
  const native = getRunnerSessionDetails(runner).handle;
  native.outputSnapshot = () => assert.fail('runtime contract used the synchronous Runner inventory');
  native.outputSnapshotAsync = () => outputs.scanAsync(cwd, 0);
  assert.ok((await runner.artifacts()).files.some(file => file.name === 'report.md'));
});
