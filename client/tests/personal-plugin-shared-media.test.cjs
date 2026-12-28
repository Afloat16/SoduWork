'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const picker = require('../main/plugin-package-picker'), personal = require('../main/personal-plugins');
const media = require('../main/personal-plugin-shared-media.cjs'), contract = require('../core/plugin-shared-media.cjs');
const name = 'shared-media/课件/第一段.mp4';
function holdReportedTimes(t) {
  // Some volumes report the same file times for consecutive equal-length writes.
  const held = new Map(), lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const stat = lstat(file, options), previous = held.get(file);
    if (previous && options?.bigint) {
      stat.mtimeNs = previous.mtimeNs;
      stat.ctimeNs = previous.ctimeNs;
    }
    return stat;
  });
  return file => held.set(file, lstat(file, { bigint:true }));
}
function fixture(t, size) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-shared-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = profile => ({ getPath: () => path.join(dir, profile) });
  const source = path.join(dir, name), file = path.join(dir, 'soduwork-plugin-draft.json');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  // Keep the fixture sparse while exercising actual streamed bytes.
  fs.closeSync(fs.openSync(source, 'w')); fs.truncateSync(source, size);
  const hash = crypto.createHash('sha256'), chunk = Buffer.alloc(1024 * 1024);
  for (let offset = 0; offset < size; offset += chunk.length) hash.update(chunk.subarray(0, Math.min(size - offset, chunk.length)));
  const row = { sha256: hash.digest('hex'), size };
  const body = { template:'app', key:'media-lesson', name:'Media lesson', version:'1.0.0',
    description:'A lesson with offline video', instructions:'Open the lesson.', sharedMedia:{[name]:row},
    ui:{contributions:[{id:'open',slot:'workspace.navigation',title:'Lesson',source:{type:'package',entry:'ui/index.html'}}]},
    resources:[{path:'ui/index.html',kind:'ui',encoding:'utf8',content:'<video src="/'+name+'"></video>'}] };
  fs.writeFileSync(file, JSON.stringify(body));
  const choose = (selected, profile) => picker.choose({ showOpenDialog: async () => ({ filePaths: [selected] }) }, profile);
  return { app, dir, file, source, row, body, choose };
}
test.after(() => require('../main/app-resource-cache.cjs').close());

test('authored app streams offline after a portable archive install on another device', async t => {
  const size = Number(process.env.SODUWORK_TEST_MEDIA_MIB || 12) * 1024 * 1024;
  const { app, dir, file, source, row, choose } = fixture(t, size);
  const origin = 'https://lesson.soduwork-app.invalid', first = app('first'), second = app('second');
  const draft = (await choose(file, first)).body;
  assert.deepEqual(draft.sharedMedia[name], row);
  const installed = personal.create(first, draft).plugin;
  fs.unlinkSync(source);
  const target = path.join(dir, 'lesson.soduwork-plugin');
  const result = await personal.exportToFile(first, { showSaveDialog: async () => ({ filePath: target }) }, installed.pluginId);
  assert.equal(result.ok, true);
  assert.ok(fs.statSync(target).size >= size);
  const session = { cwd:dir, sessionId:'media-output', inFlight:() => false,
    outputSnapshot:() => ({ files:[{ path:target }], since:0 }) };
  const candidate = require('../main/pi-session/plugin-draft-candidates').describe(dir, { path:target });
  assert.equal(candidate.pluginMediaArchive, true);
  for (const readOnly of [false, true]) {
    const checked = await require('../main/app-resource-cache.cjs').request({
      action:'draft-check', cwd:dir, file:candidate, authoring:'plugin', readOnly,
    });
    assert.equal(checked.code, 'PLUGIN_AUTHORING_CONTRACT');
    assert.equal(checked.diagnostic.field, 'template');
  }
  await assert.rejects(require('../main/personal-media-archive.cjs').read(target, undefined, '0'.repeat(64)),
    {code:'EAGAIN'});
  const gate = require('../main/pi-session/plugin-generation-gate.cjs');
  const [receipt] = await gate.inspect({ handle:session, files:[candidate] });
  assert.equal(receipt.state, 'ready', JSON.stringify(receipt));
  const runtime = require('../main/conversation/artifact-runtime');
  const indexed = await runtime.snapshotAsync(session);
  const offered = indexed.items.find(item => item.path === target && item.pluginDraft);
  assert.ok(offered?.artifactId);
  const chatDraft = await require('../main/pi-session/plugin-draft').readSessionAsync(
    session, offered.artifactId, second, undefined, offered.pluginRevision);

  assert.equal(chatDraft.ok, true, chatDraft.reason);
  assert.deepEqual(chatDraft.body.sharedMedia[name], row);
  const selected = await choose(target, second);
  assert.equal(selected.kind, 'draft');
  assert.ok(JSON.stringify(selected).length < 16000, 'IPC carries the small index');
  const imported = personal.create(second, selected.body).plugin;
  assert.ok(fs.statSync(path.join(second.getPath(), 'personal-plugins.json')).size < 65536);
  const current = personal.get(second, imported.pluginId).localDraft;
  assert.deepEqual(current.sharedMedia[name], row);
  const request = new Request(origin + '/' + name, { headers: { Range: 'bytes=-16' } });
  const page = await media.response(second, { key: current.key, sharedMedia:current.sharedMedia, origin }, request, name, () => {});
  assert.equal(page.status, 206);
  assert.equal(page.headers.get('content-range'), 'bytes ' + (size-16) + '-' + (size-1) + '/' + size);
  assert.deepEqual(Buffer.from(await page.arrayBuffer()), Buffer.alloc(16));
  const archive = path.join(dir, 'signed.soduwork-plugin');
  let checksum;
  await personal.writeArchive(second, archive, current, digest => { checksum = digest; return { contentChecksum:digest }; });
  assert.match(checksum, /^[a-f0-9]{64}$/);
  assert.equal((await choose(archive, first)).kind, 'draft');
  assert.throws(() => personal.create(second, { ...current, key:'different-app' }));
  const ipc = new Map();
  personal.install({ app: second, ipcMain: { handle: (channel, handler) => ipc.set(channel, handler) } });
  await ipc.get('personal-plugin-delete')({}, imported.pluginId);
  assert.deepEqual(fs.readdirSync(path.join(second.getPath(), 'personal-plugin-media')), []);
});

test('a modified, missing, or unsafe declared asset cannot be installed', async t => {
  const { app, file, source, row, choose } = fixture(t, 16);
  const profile = app('profile');
  fs.writeFileSync(source, Buffer.alloc(16, 255));
  await assert.rejects(choose(file, profile), /摘要/);
  fs.unlinkSync(source); await assert.rejects(choose(file, profile), /ENOENT/);
  for (const bad of ['shared-media/../file.mp4', 'shared-media/a.exe', 'references/a.jpg', 'shared-media/a.constructor'])
    assert.throws(() => contract.normalize({ [bad]:row }));
});

test('review submission uploads the signed archive from the selected local version and retains its audience', async t => {
  const { app, file, choose } = fixture(t, 1024);
  const profile = app('publisher');
  const item = personal.create(profile, (await choose(file, profile)).body).plugin;
  const handlers = new Map();
  const login = (uid, revision) => ({ hub:'https://hub.example.org', clientId:'author-device',
    session:Buffer.from(JSON.stringify({ typ:'device', cid:'author-device', uid, revision })).toString('base64url') + '.fixture' });
  let account = login('author', 1);
  let uploads = 0;
  personal.install({ app: profile, identityOf: () => account,
    ipcMain: { handle: (id, handler) => handlers.set(id, handler) },
    safeStorage: require('./helpers/device-safe-storage-fixture.cjs').createSafeStorage(),
    fetchImpl: async (url, { body, headers }) => {
      uploads++;
      assert.equal(url, account.hub + '/api/v1/plugins/personal-publish/archive');
      assert.equal(headers.Authorization, 'Device ' + account.session);
      const metadata = JSON.parse(body.get('metadata'));
      assert.equal(metadata.visibility, 'users');
      assert.deepEqual(metadata.userIds, ['viewer']);
      assert.equal(metadata.baseVersionId, 'original-version');
      const { keyId, publicKey } = publisher;
      assert.deepEqual(metadata.publisher, { keyId, publicKey });
      const packed = Buffer.from(await body.get('file').arrayBuffer());
      assert.ok(packed.includes(Buffer.from('soduwork/signature.json')));
      assert.ok(packed.includes(Buffer.from(name)));
      return Response.json({ ok: true, visibility: 'users', audienceCount: 1 });
    },
  });
  const publisher = (await handlers.get('personal-plugin-publisher-identity')()).identity;
  const submit = options => handlers.get('personal-plugin-publish-archive')(null, item.pluginId, options);
  await assert.rejects(submit({ checksum: 'stale' }), /版本已变化/);
  await assert.rejects(submit({ checksum: item.checksum, publisherKeyId: 'old-device' }), /发布身份已变化/);
  account = login('other', 1);
  await assert.rejects(submit({ checksum:item.checksum, publisherKeyId:publisher.keyId }), /发布身份已变化/);
  account = login('author', 2);
  const result = await submit({ checksum: item.checksum, visibility: 'users', userIds: ['viewer'],
    publisherKeyId:publisher.keyId, baseVersionId:'original-version' });
  assert.deepEqual(result, { ok: true, visibility: 'users', audienceCount: 1 });
  assert.equal(uploads, 1);

  let reads = 0;
  await assert.rejects(require('../main/personal-plugin-publication.cjs').submit({
    app:profile, identityOf:() => ++reads < 3 ? account : login('other', 2),
    access:{ ids:async () => {} },
    signArchive:() => assert.fail('a switched account must not sign with the original key'),
    fetchImpl:async () => assert.fail('a switched account must not submit this archive'),
  }, item.pluginId, { checksum:item.checksum, publisherKeyId:publisher.keyId }), /当前账号已变化/);

  const auth = require('../main/device-auth-request');
  const lifetime = new AbortController();
  auth.setRequestAdmission(value => ({ identity: value, signal: lifetime.signal }));
  t.after(() => auth.setRequestAdmission(null));
  let checks = 0;
  await assert.rejects(require('../main/personal-plugin-publication.cjs').submit({
    app: profile, identityOf: () => account,
    access: { ids: async () => { if (++checks === 2) lifetime.abort(); } },
    signArchive: (draft, publisher, contentChecksum, identity) => personal.signPayload(profile, {
      schema: 'soduwork.plugin-signature/v1', algorithm: 'Ed25519', keyId: publisher.keyId,
      signedAt: new Date().toISOString(), pluginKey: draft.key, version: draft.version, contentChecksum,
    }, identity),
    fetchImpl: async () => assert.fail('an archive cannot outlive the original login'),
  }, item.pluginId, { checksum: item.checksum }), /当前账号已变化/);
  assert.equal(checks, 2);
});

test('enterprise app editing loads inline resources only with current edit authorization', async t => {
  const { app, dir, body } = fixture(t, 0);
  const profile = app('editor'), pluginId = 'inline-app', cwd = path.join(dir, 'workspace');
  const settings = require('../main/app-settings-store.cjs');
  settings.configure({app: profile, ownerOf: () => 'editor-user'});
  t.after(() => settings.configure(undefined));
  const edit = require('../main/jiyong-edit-source.cjs');
  const draft = { ...body, sourcePluginId: pluginId };
  delete draft.sharedMedia;
  draft.resources[0].content = '<p>Inline</p>';
  let denied = false;
  const deps = {
    app: profile, cwd, pluginId,
    identityOf: () => ({hub:'https://fixture.invalid', clientId:'editor', session:'fixture'}),
    fetchImpl: async url => {
      assert.equal(new URL(url).pathname, '/api/v1/plugins/inline-app/draft');
      return denied ? new Response(null, {status:403}) : Response.json({pluginId, versionId:'v1', draft});
    },
  };
  await assert.rejects(require('../main/enterprise-edit-media.cjs').hydrate(deps, pluginId, 'v1'), /共享媒体/);
  for (const versionId of [undefined, null, 12]) {
    await assert.rejects(edit.prepare({ ...deps, fetchImpl: async () => Response.json({ pluginId, versionId, draft }) }),
      /版本已变化/);
  }
  const source = await edit.prepare(deps);
  assert.equal(source.baseline.sourcePluginId, pluginId);
  assert.equal(source.baseline.baseVersionId, 'v1');
  const edited = JSON.parse(fs.readFileSync(source.draft));
  assert.equal(edited.version, '1.0.1');
  assert.equal(edited.baseVersionId, 'v1');
  assert.equal(fs.readFileSync(path.join(path.dirname(source.draft), 'ui/index.html'), 'utf8'), '<p>Inline</p>');
  denied = true;
  await assert.rejects(edit.prepare(deps), /权限/);
});

test('enterprise edit copies verify the authorized version and keep source media isolated', async t => {
  const { app, dir, body } = fixture(t, 16), owner = app('enterprise'), source = 'source-app';
  const identity = { hub:'https://fixture.invalid', clientId:'device', session:'fixture' };
  const remote = { ...body, sourcePluginId:source };
  const draft = { pluginId:source, versionId:'v1', draft:remote };
  let behavior, session;
  const deps = { app:owner, identityOf:() => session, fetchImpl:async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(options.redirect, 'error');
    assert.ok(options.headers.Authorization);
    if (endpoint.pathname.endsWith('/draft')) return Response.json(draft);
    assert.equal(decodeURIComponent(endpoint.pathname), '/api/v1/plugins/source-app/versions/v1/edit-media/课件/第一段.mp4');
    if (options.method === 'HEAD') return new Response(null, { status:behavior === 'denied' ? 403 : 200 });
    if (behavior === 'switched') session = { ...identity, session:'other' };
    return new Response(Buffer.alloc(16, behavior === 'changed' ? 1 : 0));
  } };
  const hydrate = () => require('../main/enterprise-edit-media.cjs').hydrate(deps, source, 'v1');
  for (behavior of ['denied','switched','changed']) {
    session = identity;
    await assert.rejects(hydrate(), /权限|账号|摘要/);
    assert.throws(() => media.files(owner, remote));
  }
  behavior = 'allowed'; session = identity;
  await assert.rejects(require('../main/enterprise-edit-media.cjs').hydrate(deps, source, 'v2'), /版本/);
  assert.deepEqual((await hydrate()).draft, remote);
  assert.throws(() => media.files(owner, body), 'a personal draft cannot claim the inherited media');
  const settings = require('../main/app-settings-store.cjs');
  settings.configure({app:owner,ownerOf:() => 'editor-user'});
  t.after(() => settings.configure(undefined));
  const workspace = path.join(dir,'editor');
  const editor = require('../main/jiyong-edit-source.cjs');
  const sourceCopy = await editor.prepare({ ...deps, pluginId:source, cwd:workspace });
  assert.equal(sourceCopy.baseline.baseVersionId, 'v1');
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(sourceCopy.draft),name)), Buffer.alloc(16));
  const edited = JSON.parse(fs.readFileSync(sourceCopy.draft));
  assert.equal(edited.version,'1.0.1');
  assert.equal(edited.baseVersionId, 'v1');
  const collected = require('../main/plugin-resources').collect(edited, sourceCopy.draft, workspace);
  delete collected.baseVersionId;
  const inheritedDraft = editor.reconcile({
    app:owner, cwd:workspace, file:sourceCopy.draft, body:collected,
  });
  assert.equal(inheritedDraft.sourcePluginId,source);
  assert.equal(inheritedDraft.baseVersionId, 'v1');
  assert.equal(editor.historicalBody(owner, { ...collected, baseVersionId:'v2' }, sourceCopy.baseline).baseVersionId, 'v1');
  const item = personal.create(owner, inheritedDraft).plugin;
  assert.equal(personal.get(owner, item.pluginId).localDraft.baseVersionId, 'v1');
  const inherited = personal.exportDraft(owner,item.pluginId);
  assert.equal(inherited.sourcePluginId, source);
  assert.equal(inherited.baseVersionId, undefined);
  assert.deepEqual(inherited.sharedMedia, body.sharedMedia);
  const file = path.join(dir, 'signed-edit.soduwork-plugin');
  await personal.writeArchive(owner, file, item.localDraft, contentChecksum => ({ contentChecksum }));
  assert.equal(fs.readFileSync(file).includes(Buffer.from('baseVersionId')), false);

  const cwd = path.join(dir, 'next-edit');
  const local = await editor.prepare({ ...deps, pluginId:item.pluginId, cwd, fetchImpl:async url => {
    assert.match(url, /\/plugins\/source-app\/permissions$/);
    return Response.json({ canEdit:true });
  } });
  const next = JSON.parse(fs.readFileSync(local.draft));
  assert.equal(next.sourcePluginId, source);
  assert.equal(next.baseVersionId, undefined);
  const candidate = editor.reconcile({ app:owner, cwd, file:local.draft, body: {
    ...require('../main/plugin-resources').collect(next, local.draft, cwd), description:'Local change', baseVersionId:'v1',
  } });
  assert.equal(candidate.baseVersionId, undefined);
  assert.equal(personal.create(owner, candidate).plugin.localDraft.baseVersionId, undefined);
});

test('archived draft installation stages only media with matching conversation receipts', async t => {
  const { app, dir, file, source, body } = fixture(t, 16);
  const versions = require('../main/conversation/runtime-artifacts.cjs');
  const history = require('../main/conversation/device-history-plugins.cjs');
  const relative = path.basename(file);
  const stamp = path => versions.stamp(fs.statSync(path, { bigint:true }));
  const receipts = new Map([[relative, stamp(file)], [name,stamp(source)]]);
  const [card] = await history.inspect(dir, [{ relative, stamp:receipts.get(relative) }], receipts);
  assert.equal(card.pluginValidation.state, 'ready', JSON.stringify(card));
  assert.ok(card.dependencies.includes(name));
  const digest = t.mock.method(require('../main/conversation/metadata-snapshot.cjs'), 'digest');
  await history.inspect(dir, [{ relative, stamp:receipts.get(relative) }], receipts);
  assert.equal(digest.mock.calls.some(call => call.arguments[1] === source), false);
  const profile = app('history');
  const result = await history.load(dir, relative, receipts, undefined, profile.getPath());
  assert.equal(digest.mock.calls.some(call => call.arguments[1] === source), false,
    'the initial install verifies source bytes as it copies them');
  assert.deepEqual(result.body.sharedMedia, body.sharedMedia);
  assert.equal(result.revision, card.pluginRevision);
  const hold = holdReportedTimes(t);
  hold(source);
  const load = () => history.load(dir, relative, receipts, undefined, profile.getPath());
  fs.writeFileSync(source, Buffer.alloc(16, 1));
  await assert.rejects(load(), /摘要/);
  await assert.rejects(history.load(dir, relative, receipts, undefined, app('clean-profile').getPath()), /变化|摘要/);
  fs.writeFileSync(source, Buffer.alloc(16));
  assert.equal((await load()).revision, card.pluginRevision);
  const staged = media.files(profile, result.body)[name];
  hold(staged);
  fs.writeFileSync(staged, Buffer.alloc(16, 1));
  await load();
  assert.deepEqual(fs.readFileSync(staged), Buffer.alloc(16));
  personal.create(profile, result.body);
  fs.writeFileSync(source, Buffer.alloc(16, 1));
  await assert.rejects(load(), /摘要/);
  fs.unlinkSync(source);
  await assert.rejects(load(), { code:'ENOENT' });
});

test('archived media ZIPs and installation receipts recheck retained file contents', async t => {
  const { app, dir, file, choose } = fixture(t, 16);
  const author = app('author'), recipient = app('recipient');
  const draft = (await choose(file, author)).body;
  const installed = personal.create(author, draft).plugin;
  const archive = path.join(dir, 'lesson.soduwork-plugin');
  const exported = await personal.exportToFile(author, { showSaveDialog: async () => ({ filePath:archive }) }, installed.pluginId);
  assert.equal(exported.ok, true);
  const relative = path.basename(archive);
  const stamp = require('../main/conversation/runtime-artifacts.cjs').stamp(fs.statSync(archive, { bigint:true }));
  const history = require('../main/conversation/device-history-plugins.cjs');
  const load = () => history.load(dir, relative, new Map([[relative, stamp]]), undefined, recipient.getPath());
  const result = await load();
  const hold = holdReportedTimes(t);
  const staged = media.files(recipient, result.body)[name];
  hold(staged);
  fs.writeFileSync(staged, Buffer.alloc(16, 1));
  assert.throws(() => media.receipts(recipient, result.body, true), /摘要/);
  await load();
  assert.deepEqual(fs.readFileSync(staged), Buffer.alloc(16));
  const handlers = new Map();
  personal.install({ app:recipient, ipcMain:{ handle:(channel, handler) => handlers.set(channel, handler) } });
  const confirm = () => handlers.get('personal-plugin-create')({}, result.body);
  const worker = t.mock.method(require('../main/app-resource-cache.cjs'), 'request');
  assert.equal((await confirm()).ok, true);
  assert.ok(worker.mock.calls.some(call => call.arguments[0].action === 'prime-local-media' && call.arguments[0].fresh));
  const stored = media.files(recipient, result.body)[name];
  hold(stored);
  fs.writeFileSync(stored, Buffer.alloc(16, 1));
  await assert.rejects(load(), /摘要/);
  assert.throws(() => media.receipts(recipient, result.body, true), /摘要/);
  await assert.rejects(confirm(), /摘要/);
  assert.deepEqual(fs.readFileSync(stored), Buffer.alloc(16, 1), 'a rejected install does not replace an installed file');
});

test('small media ZIPs from a streaming encoder use the native offline importer', async t => {
  const { app, dir, body, source, choose } = fixture(t, 16);
  const python = process.env.SODUWORK_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const script = [
    'import json, sys, zipfile',
    'manifest = json.loads(sys.stdin.buffer.read())',
    'class OutputPipe:',
    '    def write(self, data): return sys.stdout.buffer.write(data)',
    '    def flush(self): sys.stdout.buffer.flush()',
    'with zipfile.ZipFile(OutputPipe(), "w") as archive:',
    '    archive.writestr("plugin.json", json.dumps(manifest).encode())',
    '    archive.write(sys.argv[1], sys.argv[2])',
    '    archive.writestr("skills/media-lesson/ui/index.html", "<p>Lesson</p>")',
  ].join('\n');
  const { status, stdout, stderr } = require('node:child_process').spawnSync(python, ['-I', '-c', script, source, name], {
    input:JSON.stringify({ ...body, resources:[{ path:'ui/index.html', kind:'ui' }] }),
  });
  assert.equal(status, 0, stderr.toString());
  assert.ok(stdout.readUInt16LE(6) & 8);
  const file = path.join(dir, 'streamed.soduwork-plugin');
  fs.writeFileSync(file, stdout);
  const selected = await choose(file, app('streamed'));
  assert.equal(selected.kind, 'draft');
  assert.deepEqual(selected.body.sharedMedia, body.sharedMedia);
  assert.equal(require('../main/pi-session/plugin-draft-candidates').describe(dir, {path:file}).pluginMediaArchive, true);
});

test('ordinary native and third-party ZIPs may keep compressed documents in shared-media', async t => {
  const {app, dir, choose} = fixture(t, 16);
  const python = process.env.SODUWORK_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const script = [
    'import json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as archive:',
    '    archive.writestr(sys.argv[2], json.dumps({"template":"app", "name":"Guide", "key":"guide"}))',
    '    archive.writestr("shared-media/guide.md", "legacy documentation")',
  ].join('\n');
  for (const manifest of ['plugin.json', '.codex-plugin/plugin.json']) {
    const file = path.join(dir, 'legacy.zip');
    const run = require('node:child_process').spawnSync(python, ['-I', '-c', script, file, manifest]);
    assert.equal(run.status, 0, run.stderr.toString());
    const result = await choose(file, app('legacy'));
    assert.equal(result.kind, 'archive');
    if (manifest === 'plugin.json') {
      const reader = require('../main/plugin-package-reader.cjs');
      assert.equal(reader.readPersonalArchive(Buffer.from(result.content, 'base64')).key, 'guide');
    }
  }
});

test('a reopened app streams its large frozen media after the source workspace disappears', async t => {
  const size = Math.max(129, Number(process.env.SODUWORK_TEST_MEDIA_MIB || 0)) * 1024 * 1024;
  const {dir, app, source, body} = fixture(t, size);
  const disk = require('node:fs/promises');
  const workspace = path.join(dir, 'workspace'), profile = path.join(dir, 'frozen-profile');
  fs.mkdirSync(workspace); fs.mkdirSync(profile);
  const cwd = fs.realpathSync(workspace);
  const history = require('../main/conversation/device-history-artifacts.cjs');
  const archive = require('../main/conversation/device-artifact-archive.cjs');
  const journal = require('../main/conversation/file-change-journal');
  const versions = require('../main/conversation/artifact-versions.cjs');
  const runtime = require('../main/conversation/artifact-runtime');
  const guard = () => {}, id = 'media-chat', ref = 'media-preview';
  const row = { id, cwd, adapterId:'pi' };
  const edit = 'jiyong-development/lesson';
  const member = path.posix.join(edit, name);
  const pageName = edit + '/ui/index.html';
  const draft = edit + '/soduwork-plugin-draft.json';
  const html = '<video controls src="/' + name + '"></video>';
  const manifest = {...body, resources:[{path:'ui/index.html',kind:'ui'}]};
  async function capture(before, turnId, previous) {
    const changes = journal.compare(before, await journal.snapshot(cwd), {turnId});
    const received = await history.capture({row, previous, journal:changes, verifiedTurn:true});
    return archive.preserve(profile, id, received, previous, guard);
  }
  const before = await journal.snapshot(cwd);
  fs.mkdirSync(path.join(cwd, path.dirname(member)), {recursive:true});
  fs.mkdirSync(path.join(cwd, edit, 'ui'));
  fs.renameSync(source, path.join(cwd,member));
  fs.writeFileSync(path.join(cwd, edit, 'baseline.json'), JSON.stringify({key:body.key}));
  fs.writeFileSync(path.join(cwd,pageName), html);
  fs.writeFileSync(path.join(cwd,draft), JSON.stringify(manifest));
  // This oversized file has a journal receipt but no app declaration.
  const other = path.join(cwd, 'unrelated.mp4');
  fs.closeSync(fs.openSync(other, 'w')); fs.truncateSync(other, size);
  const first = await capture(before, 'first');
  const mediaReceipt = first.archive.files.find(file => file.relative === member);
  assert.equal(mediaReceipt?.sha256, body.sharedMedia[name].sha256);
  assert.ok(!first.archive.files.some(file => file.relative === 'unrelated.mp4'));
  const after = await journal.snapshot(cwd);
  fs.writeFileSync(path.join(cwd,pageName), html + '\n');
  fs.writeFileSync(path.join(cwd,draft), JSON.stringify({...manifest,version:'1.0.1'}));
  const second = await capture(after, 'second', first);
  await archive.retire(profile, id, first.archive, second.archive, true);
  const reused = second.archive.files.find(file => file.relative === member);
  assert.equal(reused.generation, mediaReceipt.generation);
  assert.deepEqual(reused.stamp, mediaReceipt.stamp);
  await disk.rm(cwd, {recursive:true});
  const view = {cwd:dir, outputs:() => []};
  runtime.bindTurnArchives(view, () => versions.readers(profile, id, second.archive, guard));
  t.after(() => runtime.closeRef(ref));
  for (const turn of ['first', 'second']) {
    const page = second.archive.versions.find(file => file.turnId === turn && file.relative === pageName);
    const result = await runtime.preview(view, ref, 'version:' + page.versionId);
    assert.equal(result.ok, true, result.reason);
    assert.equal((await (await fetch(result.url)).text()).trim(), html);
    const response = await fetch(new URL('/' + name, result.url), {headers:{Range:'bytes=-16'}});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes ' + (size-16) + '-' + (size-1) + '/' + size);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(16));
    const {reader} = (await versions.readers(profile, id, second.archive, guard)).find(row => row.turnId === turn);
    const card = (await reader.snapshotAsync()).items.find(item => item.pluginDraft);
    assert.equal(card?.pluginValidation?.state, 'ready');
    assert.deepEqual((await reader.readPlugin(card, app('reopened').getPath())).body.sharedMedia, body.sharedMedia);
  }
  const restored = path.join(dir, 'working-copy');
  fs.mkdirSync(restored);
  const destination = require('../main/conversation/delivery-workspace.cjs').allocate(restored);
  const copies = await versions.exportTurn({ profile, id, archive:second.archive, turnId:'second',
    workspace:destination.projectRoot, workspaceKey:destination.key, guard });
  const copied = copies.find(row => row.path.endsWith(path.join(...member.split('/'))));
  assert.equal(fs.statSync(copied.path).size, size);
});

test('a native large app archive remains installable from its frozen chat card', async t => {
  const size = Math.max(129, Number(process.env.SODUWORK_TEST_MEDIA_MIB || 0)) * 1024 * 1024;
  const {dir, app, file, row, choose} = fixture(t, size);
  const author = app('zip-author'), installer = app('zip-reader');
  const draft = (await choose(file, author)).body;
  const workspace = path.join(dir, 'zip-workspace'), profile = path.join(dir, 'zip-history');
  fs.mkdirSync(workspace); fs.mkdirSync(profile);
  const cwd = fs.realpathSync(workspace), id = 'native-archive-chat';
  const journal = require('../main/conversation/file-change-journal');
  const before = await journal.snapshot(cwd);
  const target = path.join(cwd, 'lesson.soduwork-plugin');
  const published = personal.create(author, draft).plugin;
  await personal.writeArchive(author, target, personal.get(author, published.pluginId).localDraft);
  const changes = journal.compare(before, await journal.snapshot(cwd), {turnId:'archive'});
  assert.match(changes.files.find(file => file.path === 'lesson.soduwork-plugin')?.after?.hash || '',
    /^[0-9a-f]{64}$/, 'the journal must record the completed archive checksum');
  const history = await require('../main/conversation/device-history-artifacts.cjs').capture({
    row:{id, cwd, adapterId:'pi'}, journal:changes, verifiedTurn:true,
  });
  assert.ok(history?.items.some(row => row.metadata.relative === 'lesson.soduwork-plugin'),
    'the completed turn must retain the validated native archive before preserving its bytes');
  const guard = () => {};
  const saved = await require('../main/conversation/device-artifact-archive.cjs').preserve(profile, id, history, null, guard);
  assert.ok(saved.archive.files.find(row => row.relative === 'lesson.soduwork-plugin')?.sharedMedia);
  fs.rmSync(workspace, {recursive:true});
  const [{reader}] = await require('../main/conversation/artifact-versions.cjs').readers(profile, id, saved.archive, guard);
  const card = (await reader.snapshotAsync()).items.find(item => item.pluginDraft);
  assert.equal(card?.pluginValidation?.state, 'ready');
  const loaded = await reader.readPlugin(card, installer.getPath());
  assert.deepEqual(loaded.body.sharedMedia[name], row);
  const installed = personal.create(installer, loaded.body).plugin;
  assert.ok(installed.pluginId);
});

test('frozen app pages serve every declared passive media type without exposing undeclared resources', async t => {
  const {dir, body} = fixture(t, 1);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'formats-')));
  const profile = path.join(dir, 'history'), id = 'media-types', ref = 'frozen-media-types';
  fs.mkdirSync(profile);
  const journal = require('../main/conversation/file-change-journal');
  const initial = await journal.snapshot(cwd);
  fs.mkdirSync(path.join(cwd, 'shared-media'));
  fs.mkdirSync(path.join(cwd, 'ui'));
  const entries = Object.keys(contract.MIME).map(ext => 'shared-media/sample.' + ext);
  const bytes = Buffer.from('media bytes'), spec = {size:bytes.length, sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  const sharedMedia = Object.fromEntries(entries.map(name => [name, spec]));
  const manifest = {...body, sharedMedia, resources:[{path:'ui/index.html',kind:'ui'}]};
  fs.writeFileSync(path.join(cwd, 'soduwork-plugin-draft.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(cwd, 'ui/index.html'), '<h1>Formats</h1>');
  for (const name of [...entries, 'shared-media/undeclared.avif']) fs.writeFileSync(path.join(cwd, name), bytes);
  const changes = journal.compare(initial, await journal.snapshot(cwd), {turnId:'types'});
  const history = await require('../main/conversation/device-history-artifacts.cjs').capture({
    row:{id,cwd,adapterId:'pi'}, journal:changes, verifiedTurn:true,
  });
  const guard = () => {};
  const saved = await require('../main/conversation/device-artifact-archive.cjs').preserve(profile, id, history, null, guard);
  fs.rmSync(cwd, {recursive:true});
  const versions = require('../main/conversation/artifact-versions.cjs');
  const runtime = require('../main/conversation/artifact-runtime');
  const view = {cwd:dir,outputs:() => []};
  const readers = await versions.readers(profile, id, saved.archive, guard);
  runtime.bindTurnArchives(view, () => readers);
  t.after(() => runtime.closeRef(ref));
  const page = versions.list(saved.archive).find(file => file.relative === 'ui/index.html');
  const result = await runtime.preview(view, ref, 'version:' + page.versionId);
  assert.equal(result.ok, true, result.reason);
  const reopened = await runtime.preview(view, ref, 'version:' + page.versionId);
  assert.equal(reopened.url, result.url);
  for (const name of entries) {
    const response = await fetch(new URL('/' + name, result.url), {headers:{Range:'bytes=0-1'}});
    assert.equal(response.status, 206, name);
    assert.equal(response.headers.get('content-type'), contract.contentType(name));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(0,2));
  }
  assert.equal((await fetch(new URL('/shared-media/undeclared.avif', result.url))).status, 404);
  assert.ok(!versions.list(saved.archive).some(file => file.relative.endsWith('.avif')));
});
