'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const http = require('node:http'), crypto = require('node:crypto');
const materializeModule = require('../main/pi-session/attachment-materialize');
const outputCache = require('../main/conversation/cloud-output-cache');

test('attachment previews survive same-directory EXDEV with verified file replacement', async t => {
  const f = await fixture(t);
  t.mock.method(fs, 'rename', async () => { throw Object.assign(Error('managed filesystem'), { code: 'EXDEV' }); });
  const result = await f.controller.materialize({ ref: 'session', taskId: 'task' });
  assert.equal(result.ok, true);
  for (const file of result.artifacts) {
    const row = f.rows.find(row => row.id === file.attachmentId);
    assert.equal(digest(await fs.readFile(file.path)), row.sha256);
  }
});

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const attachment = (id, filename, bytes, extra = {}) => ({ id, taskId: 'task', filename, role: 'output',
  size: Buffer.byteLength(bytes), sha256: digest(bytes),
  url: '/attachments/' + id + '?ticket=fixture', ...extra });

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-deliverable-'));
  const cwd = path.join(root, 'project'), userData = path.join(root, 'profile');
  await fs.mkdir(cwd); await fs.mkdir(userData);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = new Map([
    ['page', '<!doctype html><title>五子棋</title><link rel="stylesheet" href="assets/style.css">'],
    ['css', 'body{background:#111;color:#eee}'],
    ['shot', Buffer.from('fake-png-bytes')],
  ]);
  const rows = [
    // Exclude the entire older rejected identifier group.
    attachment('page0', 'index.html', '<!doctype html><title>old</title>',
      { evidenceMeta: { sha256: digest('<!doctype html><title>old</title>'), round: 1, category: 'primary', identifier: 'ui-old-1' }, createdAt: '2026-10-13T00:00:00Z' }),
    attachment('shot0', 'shot-old.png', 'old-shot',
      { evidenceMeta: { round: 1, category: 'primary', identifier: 'ui-old-1' }, createdAt: '2026-10-13T00:00:00Z' }),
    // The current delivery has a newer identifier group and timestamp.
    attachment('page', 'index.html', bytes.get('page'), { evidenceMeta: { sha256: digest(bytes.get('page')), round: 1, category: 'primary', identifier: 'ui-new-3' }, createdAt: '2026-10-14T03:42:00Z' }),
    attachment('css', 'assets/style.css', bytes.get('css'), { evidenceMeta: { category: 'supporting', identifier: 'ui-new-3' }, createdAt: '2026-10-14T03:42:00Z' }),
    attachment('shot', 'shot-dark.png', bytes.get('shot'), { evidenceMeta: { round: 1, category: 'primary', identifier: 'ui-new-3' }, createdAt: '2026-10-14T03:42:01Z' }),
    attachment('log', 'debug.log', 'process noise', { role: 'process' }),
  ];
  const calls = [], requests = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    requests.push({ url: req.url, headers: req.headers });
    if (req.headers.authorization !== 'Device ' + (options.session || 'fixture-session')) {
      res.statusCode = 401; return res.end('{}');
    }
    const pathname = new URL(req.url, 'http://x').pathname;
    const listMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/attachments$/);
    if (listMatch) {
      if (listMatch[1] !== 'task') { res.statusCode = 404; return res.end('missing task'); }
      if (options.listStatus) { res.statusCode = options.listStatus; return res.end('{}'); }
      options.beforeList?.();
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify(options.listResponse ? options.listResponse() : rows));
    }
    const payload = bytes.get(pathname.split('/').at(-1));
    if (!payload) { res.statusCode = 404; return res.end('missing'); }
    if (options.corrupt === pathname.split('/').at(-1)) return res.end(payload.slice(0, -4));
    options.beforeDownload?.(pathname);
    res.end(payload);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const hub = 'http://127.0.0.1:' + server.address().port;
  const handle = { cwd: options.cwd === undefined ? cwd : options.cwd, deliveryOwner: 'fixture-owner' };
  const state = { handle, owner: 'fixture-owner', identity: { hub, clientId: 'fixture-device', session: 'fixture-session' } };
  const config = { app: { getPath: () => userData }, identityOf: async () => state.identity, ownerOf: () => state.owner,
    sessionOf: () => state.handle };
  const controller = materializeModule.create(config);
  return { cwd, userData, bytes, calls, requests, controller, rows, hub, config, state };
}

test('desktop attachment IPC uses the authenticated device session when legacy secret auth is disabled', async t => {
  const f = await fixture(t), handlers = new Map();
  const main = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8');
  const install = main.match(/require\('\.\/main\/pi-session\/attachment-materialize'\)\.install\(\{[\s\S]*?\}\);/);
  assert.ok(install, 'exercise the production installer wiring');
  const raw = { hub: f.hub, clientId: 'fixture-device', secret: 'fixture-secret' };
  require('node:vm').runInNewContext(install[0], {
    require: () => ({ install: options => materializeModule.install({ ...options, ownerOf: f.config.ownerOf }) }),
    app: f.config.app, ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    _piSessions: { get: f.config.sessionOf },
    _deviceAuth: { identity: () => raw, authenticatedIdentity: async () => ({ ...raw, session: 'fixture-session' }) },
  });
  const frame = {}, event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href } };
  const result = await handlers.get('attachment-materialize')(event, { ref: 'r', taskId: 'task', attachmentId: 'page' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.artifacts.length, 3);
  assert.ok(f.requests.every(request => request.headers.authorization === 'Device fixture-session'));
  assert.ok(f.requests.every(request => !request.headers['x-soduwork-secret']), 'no legacy secret required');
});

test('missing login session is rejected before any attachment request', async t => {
  const f = await fixture(t);
  delete f.state.identity.session;
  await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /登录/);
  assert.equal(f.calls.length, 0);
});

test('a malformed Hub attachment list is rejected before saving files', async t => {
  const f = await fixture(t, { listResponse: () => null });
  await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /交付回执格式无效/);
  assert.deepEqual(f.calls, ['/api/v1/tasks/task/attachments']);
  assert.deepEqual(await fs.readdir(f.cwd), []);
});

test('renewed login sessions are used for later downloads without changing ownership', async t => {
  const options = {}, f = await fixture(t, options);
  options.beforeList = () => {
    options.session = 'refreshed-session';
    f.state.identity = { ...f.state.identity, session: options.session };
  };
  const result = await f.controller.materialize({ ref: 'r', taskId: 'task' });
  assert.equal(result.artifacts.length, 3);
  assert.ok(f.requests.slice(1).every(request => request.headers.authorization === 'Device refreshed-session'));
});

test('denied list access cannot fall back to already cached files', async t => {
  const options = {}, f = await fixture(t, options);
  await f.controller.materialize({ ref: 'r', taskId: 'task' });
  f.calls.length = 0; options.listStatus = 403;
  await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /HTTP 403/);
  assert.equal(f.calls.length, 1);
});

test('account, Hub or conversation changes reject late results before downloads', async t => {
  for (const change of ['account', 'hub', 'conversation']) {
    const options = {}, f = await fixture(t, options);
    options.beforeList = () => {
      if (change === 'account') f.state.owner = 'different-owner';
      else if (change === 'hub') f.state.identity = { ...f.state.identity, hub: 'https://other.invalid' };
      else f.state.handle = { ...f.state.handle };
    };
    await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /会话|账号|服务/);
    assert.equal(f.calls.length, 1, change + ' never starts a download');
  }
});

test('an account switch during file download cannot publish the old account bytes', async t => {
  const options = {}, f = await fixture(t, options);
  options.beforeDownload = () => { f.state.owner = 'different-owner'; };
  await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /账号|会话/);
  const files = await fs.readdir(f.userData, { recursive: true, withFileTypes: true });
  assert.ok(files.every(entry => entry.isDirectory()), 'neither final bytes nor temporary bytes are left behind');
  assert.deepEqual(await fs.readdir(f.cwd), []);
});

test('attachment URLs cannot direct authenticated requests to another origin', async t => {
  const f = await fixture(t);
  f.rows.find(row => row.id === 'page').url = 'https://outside.invalid/attachments/page?ticket=fixture';
  await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /地址|标识/);
  assert.equal(f.calls.length, 1);
});

test('current-round deliverables materialize as a group with verified bytes', async t => {
  const f = await fixture(t);
  const result = await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  assert.equal(result.ok, true);
  assert.equal(result.artifacts.length, 3, 'process rows stay out of the deliverable group');
  const page = result.artifacts.find(row => row.name === 'index.html');
  assert.equal(page.kind, 'website');
  assert.equal(page.primary, true);
  assert.equal(page.relative, 'index.html');
  assert.ok(!result.artifacts.some(row => row.name === 'shot-old.png'), 'stale batches never resurface');
  assert.equal(page.attachmentId, 'page');
  assert.equal(page.round, 1);
  const css = result.artifacts.find(row => row.name === 'style.css');
  assert.equal(css.primary, false, 'supporting assets ride along but are not primary');
  assert.equal(css.relative, 'assets/style.css');
  assert.equal(await fs.readFile(css.path, 'utf8'), f.bytes.get('css'));
  assert.deepEqual(await fs.readdir(f.cwd), []);
  const cacheRoot = await fs.realpath(path.join(f.userData, materializeModule.CACHE_DIR));
  const cachedPage = path.relative(cacheRoot, await fs.realpath(page.path));
  assert.ok(cachedPage && !path.isAbsolute(cachedPage) && cachedPage.split(path.sep)[0] !== '..',
    'the verified page must be inside the attachment cache');
  const shot = result.artifacts.find(row => row.name === 'shot-dark.png');
  assert.equal(shot.attachmentId, 'shot');
});

test('a second open reuses verified bytes without re-downloading', async t => {
  const f = await fixture(t);
  await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  const downloads = () => f.calls.filter(url => !url.includes('/tasks/')).length;
  const before = downloads();
  const again = await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  assert.equal(downloads(), before, 'cache hits are silent');
  assert.equal(again.artifacts.length, 3);
});

test('a later delivery batch replaces a same-name cache entry with different size', async t => {
  const f = await fixture(t);
  const first = await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  const original = first.artifacts.find(row => row.name === 'index.html');
  const corrected = '<!doctype html><title>corrected delivery with a different length</title>';
  assert.notEqual(Buffer.byteLength(corrected), original.size);
  f.bytes.set('page-new', corrected);
  f.rows.push(attachment('page-new', 'index.html', corrected, {
    evidenceMeta: { identifier: 'ui-new-4', round: 1 }, createdAt: '2026-10-14T04:00:00Z',
  }));
  const again = await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  const page = again.artifacts.find(row => row.name === 'index.html');
  assert.equal(page.path, original.path);
  assert.equal(page.attachmentId, 'page-new');
  assert.equal(page.size, Buffer.byteLength(corrected));
  assert.equal(await fs.readFile(page.path, 'utf8'), corrected);
  assert.equal(f.calls.filter(url => url.startsWith('/api/v1/attachments/page-new?')).length, 1);
});

test('same-size changed bytes require the new digest before cache reuse', async t => {
  const f = await fixture(t);
  await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  const before = f.bytes.get('page'), corrected = before.replace('五子棋', '连连看');
  assert.equal(Buffer.byteLength(corrected), Buffer.byteLength(before));
  assert.notEqual(corrected, before);
  f.bytes.set('page-new', corrected);
  f.rows.push(attachment('page-new', 'index.html', corrected, {
    evidenceMeta: { identifier: 'ui-new-4' }, createdAt: '2026-10-14T04:00:00Z',
  }));
  const again = await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  assert.equal(await fs.readFile(again.artifacts[0].path, 'utf8'), corrected);
  assert.equal(f.calls.filter(url => url.startsWith('/api/v1/attachments/page-new?')).length, 1);
});

test('an attachment without a declared digest is downloaded on every open', async t => {
  const f = await fixture(t);
  const pageRow = f.rows.find(row => row.id === 'page');
  delete pageRow.sha256;
  delete pageRow.evidenceMeta.sha256;
  await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  const corrected = f.bytes.get('page').replace('五子棋', '连连看');
  assert.equal(Buffer.byteLength(corrected), pageRow.size, 'size alone cannot prove cache integrity');
  f.bytes.set('page', corrected);
  const again = await f.controller.materialize({ ref: 'ref-1', taskId: 'task' });
  const page = again.artifacts.find(row => row.name === 'index.html');
  assert.equal(await fs.readFile(page.path, 'utf8'), corrected);
  assert.equal(f.calls.filter(url => url.startsWith('/api/v1/attachments/page?')).length, 2);
});

test('tampered or lying bytes are rejected before reaching the canvas', async t => {
  const corrupt = await fixture(t, { corrupt: 'page' });
  await assert.rejects(corrupt.controller.materialize({ ref: 'r', taskId: 'task' }), /完整性|校验/);
  // The poisoned file must not survive as a "valid" cache entry.
  const listing = await fs.readdir(corrupt.userData, { recursive: true });
  assert.ok(!listing.some(name => String(name).endsWith('.tmp')), 'temporary files never linger');

  const missing = await fixture(t);
  await assert.rejects(missing.controller.materialize({ ref: 'r', taskId: 'nope' }), /不可用|暂无/);
});

test('cloud and closed sessions refuse to guess a workspace', async t => {
  const cloud = await fixture(t, { cwd: '' });
  await assert.rejects(cloud.controller.materialize({ ref: 'r', taskId: 'task' }), /会话已结束|云端/);
  const closed = await fixture(t, { cwd: 'Z:/definitely/not/here' });
  await assert.rejects(closed.controller.materialize({ ref: 'r', taskId: 'task' }), /工作区不可用/);
  const noTask = await fixture(t);
  await assert.rejects(noTask.controller.materialize({ ref: 'r' }), /缺少任务归属/);
});


test('automatic website materialization does not download Office or archive siblings', async t => {
  const f = await fixture(t);
  for (const [id, filename] of [['sheet', 'table.xlsx'], ['word', 'report.docx'], ['zip', 'bundle.zip']]) {
    f.bytes.set(id, 'fixture');
    f.rows.push(attachment(id, filename, 'fixture', { evidenceMeta: { identifier: 'ui-new-3' }, createdAt: '2026-10-14T03:42:01Z' }));
  }
  const result = await f.controller.materialize({ ref: 'session', taskId: 'task', previewOnly: true });
  assert.equal(result.artifacts.length, 3);
  assert.equal(f.calls.filter(url => /\/(sheet|word|zip)\?/.test(url)).length, 0);
  const manual = await f.controller.materialize({ ref: 'session', taskId: 'task' });
  assert.equal(manual.artifacts.length, 6);
  assert.equal(f.calls.filter(url => /\/(sheet|word|zip)\?/.test(url)).length, 3);
});

test('private previews serve only verified files of the current conversation and account', async t => {
  const f = await fixture(t), ref = 'ref-1', handle = f.state.handle;
  const access = require('../main/pi-session/task-attachment-access.cjs');
  const runtime = require('../main/conversation/artifact-runtime');
  const { artifacts } = await f.controller.materialize({ ref, taskId: 'task' });
  const page = artifacts.find(file => file.attachmentId === 'page');
  const grant = await access.authorize(f.config.app, handle, ref, page.path);
  assert.ok(grant);
  await assert.rejects(access.authorize(f.config.app, { ...handle }, ref, page.path));
  await assert.rejects(access.authorize(f.config.app, handle, 'another-ref', page.path));
  const unlisted = path.join(path.dirname(page.path), 'guess.txt');
  await fs.writeFile(unlisted, 'unlisted');
  await assert.rejects(access.authorize(f.config.app, handle, ref, unlisted));
  const preview = await runtime.previewInput(handle, ref, page.path, grant);
  assert.equal(preview.ok, true, preview.reason);
  t.after(() => runtime.closeRef(ref));
  const get = relative => fetch(new URL(relative, preview.url), { signal: AbortSignal.timeout(2000) });
  assert.equal(await (await get('assets/style.css')).text(), f.bytes.get('css'));
  assert.equal((await get('guess.txt')).status, 404);
  const css = artifacts.find(file => file.attachmentId === 'css');
  await fs.writeFile(css.path, 'tampered');
  assert.equal((await get('assets/style.css')).status, 404);
  f.state.owner = 'another-owner';
  assert.equal((await get('index.html')).status, 404);
  await assert.rejects(access.authorize(f.config.app, handle, ref, page.path));
});

test('a denied refresh revokes the previous media manifest and a reopened handle must revalidate', async t => {
  const options = {}, f = await fixture(t, options), ref = 'r';
  const access = require('../main/pi-session/task-attachment-access.cjs');
  f.state.handle.sessionId = 'stable-conversation';
  const cached = (await f.controller.materialize({ ref, taskId: 'task' })).artifacts[0].path;
  const original = f.state.handle;
  f.state.handle = { ...original };
  await assert.rejects(access.authorize(f.config.app, original, ref, cached));
  await assert.rejects(access.authorize(f.config.app, f.state.handle, ref, cached));
  const downloads = f.calls.filter(url => !url.includes('/tasks/')).length;
  await f.controller.materialize({ ref: 'reopened', taskId: 'task' });
  assert.equal(f.calls.filter(url => !url.includes('/tasks/')).length, downloads);
  assert.ok(await access.authorize(f.config.app, f.state.handle, 'reopened', cached));
  options.listStatus = 403;
  await assert.rejects(f.controller.materialize({ ref: 'reopened', taskId: 'task' }), /403/);
  await assert.rejects(access.authorize(f.config.app, f.state.handle, 'reopened', cached));
});

test('artifact IPC accepts exact current cached files, preserves legacy paths and never edits the cache', async t => {
  const f = await fixture(t), ref = 'r', handlers = new Map();
  require('../main/pi-session/artifact-ipc').install({ app: f.config.app,
    session: { get: f.config.sessionOf }, workDir: () => f.cwd,
    BrowserWindow: {}, ipcMain: {handle: (name, callback) => handlers.set(name, callback)} });
  const call = (name, ...args) => handlers.get('pi-session-' + name)({}, ref, ...args);
  const [first, second] = await Promise.all([
    f.controller.materialize({ ref, taskId: 'task', previewOnly: true }),
    f.controller.materialize({ ref, taskId: 'task' }),
  ]);
  const css = first.artifacts.find(file => file.attachmentId === 'css').path;
  assert.equal(second.artifacts.find(file => file.attachmentId === 'css').path, css);
  assert.equal((await call('read-output', css)).text, f.bytes.get('css'));
  assert.equal(Buffer.from((await call('read-output-binary', css)).data, 'base64').toString(), f.bytes.get('css'));
  assert.equal((await call('write-output', css, 'modified')).ok, false);
  const guessed = path.join(path.dirname(css), 'another.txt');
  await fs.writeFile(guessed, 'unrelated');
  assert.equal((await call('read-output', guessed)).ok, false);
  assert.equal((await call('read-output-binary', guessed)).ok, false);
  const old = path.join(f.cwd, '.soduwork-attachments', 'task', 'old.txt');
  await fs.mkdir(path.dirname(old), { recursive: true }); await fs.writeFile(old, 'old result');
  assert.equal((await call('read-output', old)).text, 'old result');
  f.state.owner = 'another-owner';
  assert.equal((await call('read-output', css)).ok, false);
  assert.equal((await call('read-output-binary', css)).ok, false);
});

test('historical requirement cards load their exact page and supporting files when opened concurrently', async t => {
  const f = await fixture(t), ref = 'reader', access = require('../main/pi-session/task-attachment-access.cjs');
  const open = attachmentId => f.controller.materialize({ ref, taskId: 'task', attachmentId });
  const add = (id, filename, body, round, role) => {
    f.bytes.set(id, body);
    f.rows.push(attachment(id, filename, body, { role, evidenceMeta: { identifier: 'same-run', round } }));
  };
  add('first', 'index.html', '<h1>first</h1>', 1, 'output');
  add('first-css', 'style.css', 'body{color:red}', 1, 'supporting');
  add('next', 'index.html', '<h1>next</h1>', 2, 'output');
  add('next-css', 'style.css', 'body{color:blue}', 2, 'supporting');
  const [first, next] = await Promise.all([open('first'), open('next')]);
  assert.deepEqual(first.artifacts.map(row => row.attachmentId), ['first', 'first-css']);
  assert.deepEqual(next.artifacts.map(row => row.attachmentId), ['next', 'next-css']);
  assert.notEqual(first.artifacts[0].path, next.artifacts[0].path);
  for (const row of [...first.artifacts, ...next.artifacts]) {
    assert.equal(await fs.readFile(row.path, 'utf8'), f.bytes.get(row.attachmentId));
    assert.ok(await access.authorize(f.config.app, f.state.handle, ref, row.path));
  }
  assert.equal((await open('first')).artifacts[0].path, first.artifacts[0].path);
  assert.equal(f.calls.filter(url => url.includes('/attachments/first?')).length, 1);
  f.rows.splice(f.rows.findIndex(row => row.id === 'first-css'), 1);
  await open('next');
  await assert.rejects(access.authorize(f.config.app, f.state.handle, ref, first.artifacts[0].path));
  await assert.rejects(open('missing'), /权限|刷新/);
});

test('ambiguous unversioned files preserve the requested attachment ID without borrowing sibling assets', async t => {
  const f = await fixture(t);
  f.rows.splice(0, f.rows.length);
  for (const [id, name] of [['old', 'index.html'], ['new', 'index.html'], ['style', 'style.css']]) {
    f.bytes.set(id, id);
    f.rows.push(attachment(id, name, id));
  }
  const old = await f.controller.materialize({ ref: 'r', taskId: 'task', attachmentId: 'old' });
  assert.deepEqual(old.artifacts.map(row => row.attachmentId), ['old']);
  assert.equal(await fs.readFile(old.artifacts[0].path, 'utf8'), 'old');
});

test('an owner-authorized passive history can open only its published task attachments without a workspace', async t => {
  const f = await fixture(t), access = require('../main/pi-session/task-attachment-access.cjs');
  let allowed = [];
  const handle = f.state.handle = { localReplica: true, readOnly: true, sessionId: 'reader',
    snapshot: () => ({ historyOutputTaskIds: allowed }) };
  const open = () => f.controller.materialize({ ref: 'r', taskId: 'task', attachmentId: 'page' });
  await assert.rejects(open(), /不属于/);
  assert.equal(f.calls.length, 0);
  allowed = ['task'];
  await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task' }), /选择/);
  assert.equal(f.calls.length, 0);
  const taskRows = f.rows.filter(row => row.evidenceMeta?.identifier === 'ui-new-3');
  for (const row of taskRows) row.evidenceMeta.conversationId = handle.sessionId;
  for (const [id, meta] of [['foreign', { identifier: 'ui-new-3', conversationId: 'other' }],
    ['unbound', { identifier: 'ui-new-3' }], ['no-turn', { conversationId: handle.sessionId }]]) {
    f.rows.push(attachment(id, id + '.txt', 'private', { evidenceMeta: meta }));
    await assert.rejects(f.controller.materialize({ ref: 'r', taskId: 'task', attachmentId: id }), /权限|刷新/);
  }
  const { artifacts, cwd } = await open();
  assert.equal(cwd, '');
  assert.deepEqual(artifacts.map(row => row.attachmentId), taskRows.map(row => row.id));
  const page = artifacts.find(row => row.attachmentId === 'page');
  const grant = await access.authorize(f.config.app, handle, 'r', page.path);
  const runtime = require('../main/conversation/artifact-runtime');
  assert.equal((await runtime.previewInput(handle, 'r', page.path)).ok, false);
  const preview = await runtime.previewInput(handle, 'r', page.path, grant);
  t.after(() => runtime.closeRef('r'));
  assert.equal(preview.ok, true, preview.reason);
  const resource = new URL('assets/style.css', preview.url);
  assert.equal(await (await fetch(resource)).text(), f.bytes.get('css'));
  allowed = [];
  assert.equal((await fetch(resource)).status, 404);
  await assert.rejects(access.authorize(f.config.app, handle, 'r', page.path));
});
