'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { install } = require('../main/library-download.cjs');

function windowFixture() {
  const sender = new EventEmitter(), progress = [];
  const win = { webContents: sender, isDestroyed: () => false };
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  sender.getURL = () => pathToFileURL(path.join(__dirname, '../desk.html')).href;
  sender.send = (channel, details) => {
    assert.equal(channel, 'library-download-progress');
    progress.push(details);
  };
  return { sender, senderFrame: sender.mainFrame, win, progress };
}

async function setup(t, serve) {
  const downloads = await fs.mkdtemp(path.join(os.tmpdir(), 'library-download-test-'));
  t.after(() => fs.rm(downloads, { force: true, recursive: true }));
  const requests = [], revealed = [], handlers = new Map();
  const server = http.createServer((request, response) => {
    requests.push(request);
    serve(request, response);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hub = 'http://127.0.0.1:' + server.address().port;
  const identity = { hub, clientId: 'device-one' };
  let lifetime = new AbortController(), owner = 'a'.repeat(32), userId = 'user-a', remoteSession = true;
  const token = () => Buffer.from(JSON.stringify({ typ: 'device', cid: identity.clientId, uid: userId })).toString('base64url') + '.fixture';
  const event = windowFixture(), other = windowFixture();
  const services = {
    app: { getPath: () => downloads },
    ipcMain: { handle(name, callback) { handlers.set(name, callback); } },
    BrowserWindow: { fromWebContents(sender) { return [event, other].find(entry => entry.sender === sender)?.win; } },
    shell: { showItemInFolder(target) { revealed.push(target); } },
    deviceAuth: {
      identity: () => identity,
      localOwner: () => owner,
      lifetimeSignal: () => lifetime.signal,
      requestAdmission: () => {
        if (!remoteSession) throw Error('Fixture remote session unavailable');
        return { identity: { ...identity, session: token() }, signal: lifetime.signal };
      },
    },
  };
  const bridge = install(services);
  const payload = { ...identity, userId, requestId: 'request-1', id: 'fixture', filename: 'report.txt' };
  return { downloads, requests, payload, event, other, revealed,
    expireRemote() { remoteSession = false; },
    localLibrary(dialog) {
      require('../main/library-local.cjs').install({ ...services, dialog, trackDownload: bridge.trackLocal,
        ownerOf: () => owner });
      return (action, input) => handlers.get('library-local-call')(event, action, { ...input, owner, workRoot: downloads });
    },
    download(input, source = event) { return handlers.get('library-download-remote')(source, { ...payload, ...input }); },
    reveal(receipt, source = event) { return handlers.get('library-download-reveal')(source, { receipt }); },
    switchAccount() { lifetime.abort(); lifetime = new AbortController(); owner = 'b'.repeat(32); userId = 'user-b'; },
  };
}

test('whole download streams authenticated bytes, uses a free default name, and reveals through a window-owned receipt', async t => {
  const bytes = Buffer.from('资料\x00original', 'utf8');
  const ctx = await setup(t, (_request, response) => {
    response.setHeader('Content-Length', bytes.length);
    response.write(bytes.subarray(0, 4));
    response.end(bytes.subarray(4));
  });
  const first = path.join(ctx.downloads, 'report.txt');
  await fs.writeFile(first, 'old');
  const result = await ctx.download();
  assert.deepEqual(result, { ok: true, receipt: result.receipt, filename: 'report (1).txt' });
  assert.match(result.receipt, /^[a-f\d-]+$/i);
  assert.equal(ctx.requests[0].url, '/api/v1/library/items/fixture/download');
  assert.match(ctx.requests[0].headers.authorization, /^Device [a-z\d_\-.]+$/i);
  assert.equal(ctx.requests[0].headers['accept-encoding'], 'identity');
  assert.equal(await fs.readFile(first, 'utf8'), 'old');
  assert.deepEqual(await fs.readFile(path.join(ctx.downloads, result.filename)), bytes);
  assert.deepEqual((await fs.readdir(ctx.downloads)).sort(), ['report (1).txt', 'report.txt']);
  assert.deepEqual(ctx.event.progress[0], { requestId: 'request-1', phase: 'downloading', received: 0, total: null });
  assert.ok(ctx.event.progress.some(row => row.phase === 'downloading' && row.received > 0 && row.total === bytes.length));
  assert.deepEqual(ctx.event.progress.at(-1), { requestId: 'request-1', phase: 'saving', received: bytes.length, total: bytes.length });
  assert.equal((await ctx.reveal(result.receipt, ctx.other)).ok, false);
  assert.deepEqual(await ctx.reveal(result.receipt), { ok: true });
  assert.deepEqual(ctx.revealed, [path.join(await fs.realpath(ctx.downloads), result.filename)]);
  ctx.event.sender.emit('did-start-navigation', {}, '', false, true);
  assert.equal((await ctx.reveal(result.receipt)).ok, false);
});

test('library archive and delivery members preserve Unicode, literal hash and percent, with unknown totals', async t => {
  const ctx = await setup(t, (_request, response) => { response.write('bytes'); response.end(); });
  const memberPath = '素材/第1% #页.txt';
  const archive = await ctx.download({ member: { archive: true, path: memberPath } });
  const delivery = await ctx.download({ requestId: 'request-2', member: { path: memberPath } });
  assert.equal(archive.filename, '第1% #页.txt');
  assert.equal(delivery.filename, '第1% #页 (1).txt');
  assert.equal(ctx.requests[0].url, '/api/v1/library/items/fixture/archive/file?path=' + encodeURIComponent(memberPath));
  assert.equal(ctx.requests[1].url, '/api/v1/deliveries/fixture/files/' + memberPath.split('/').map(encodeURIComponent).join('/'));
  assert.ok(ctx.event.progress.every(row => row.total === null));
  assert.ok(ctx.event.progress.some(row => row.received === 5));
});

test('invalid inputs, cross-account claims and subframes are rejected before making a request', async t => {
  const ctx = await setup(t, (_request, response) => response.end());
  assert.equal((await ctx.download({ id: '..' })).code, 'LIBRARY_DOWNLOAD_INVALID');
  assert.equal((await ctx.download({ member: { path: 'assets/../other.txt' } })).code, 'LIBRARY_DOWNLOAD_INVALID');
  assert.equal((await ctx.download({ hub: ctx.payload.hub + '0' })).code, 'STALE_TASK_SCOPE');
  assert.equal((await ctx.download({ userId: 'user-b' })).code, 'STALE_TASK_SCOPE');
  assert.equal((await ctx.download({}, { ...ctx.event, senderFrame: {} })).code, 'STALE_TASK_SCOPE');
  assert.equal(ctx.requests.length, 0);
});

test('HTTP and incomplete-body failures are structured and leave no temp file or replacement', async t => {
  const ctx = await setup(t, (request, response) => {
    switch (request.url.split('/').at(-2)) {
      case 'denied': response.writeHead(403); break;
      case 'missing': response.writeHead(404); break;
      case 'transient': response.writeHead(503); break;
      case 'partial': response.writeHead(206); break;
      case 'truncated':
        response.setHeader('Connection', 'close');
        response.setHeader('Content-Length', 15);
        break;
    }
    response.end('short');
  });
  for (const [item, code, retryable] of [
    ['denied', 'AUTH', false], ['missing', 'NOT_FOUND', false], ['transient', 'SERVER', true],
    ['partial', 'INVALID', false], ['truncated', 'INCOMPLETE', true],
  ]) {
    const failed = await ctx.download({ id: item });
    assert.equal(failed.code, 'LIBRARY_DOWNLOAD_' + code, item);
    assert.equal(failed.retryable, retryable, item);
    assert.ok(failed.message);
    assert.equal(Object.hasOwn(failed, 'path'), false);
  }
  assert.deepEqual(await fs.readdir(ctx.downloads), []);
});

test('account switch aborts a streaming download and invalidates a previous receipt', async t => {
  let streamReady;
  const ready = new Promise(resolve => { streamReady = resolve; });
  const ctx = await setup(t, (request, response) => {
    if (request.url.includes('/hold/')) {
      response.write('pending');
      streamReady();
      return;
    }
    response.end('complete');
  });
  const saved = await ctx.download();
  const pending = ctx.download({ id: 'hold' });
  await ready;
  ctx.switchAccount();
  assert.equal((await pending).code, 'STALE_TASK_SCOPE');
  assert.equal((await ctx.reveal(saved.receipt)).ok, false);
  assert.equal((await ctx.download()).code, 'STALE_TASK_SCOPE');
  assert.deepEqual(await fs.readdir(ctx.downloads), ['report.txt']);
});

test('local export and reveal use the local owner after the remote session expires', async t => {
  const ctx = await setup(t, (_request, response) => response.end());
  const chosen = path.join(ctx.downloads, 'chosen.txt');
  let cancel = true;
  const call = ctx.localLibrary({
    async showSaveDialog(win, options) {
      assert.equal(win, ctx.event.win);
      assert.equal(path.basename(options.defaultPath), 'stored.txt');
      return cancel ? { canceled: true } : { filePath: chosen };
    },
  });
  const { item } = await call('upload', { name: 'stored.txt', dataBase64: Buffer.from('local').toString('base64') });
  ctx.expireRemote();
  assert.equal((await ctx.download()).code, 'LIBRARY_DOWNLOAD_AUTH');
  const payload = { id: item.id, requestId: 'local-export' };
  assert.deepEqual(await call('exportFile', payload), { ok: false, cancelled: true });
  cancel = false;
  const exported = await call('exportFile', payload);
  assert.equal(exported.ok, true, exported.message);
  assert.equal(exported.filename, 'chosen.txt');
  assert.equal(exported.path, chosen);
  assert.equal(await fs.readFile(chosen, 'utf8'), 'local');
  assert.deepEqual(ctx.event.progress, [{ requestId: 'local-export', phase: 'saving', received: 0, total: null }]);
  assert.deepEqual(await ctx.reveal(exported.receipt), { ok: true });
  ctx.switchAccount();
  assert.equal((await ctx.reveal(exported.receipt)).code, 'STALE_TASK_SCOPE');
});


test('tracked local export explains why a protected destination cannot be selected', async t => {
  const ctx = await setup(t, (_request, response) => response.end());
  const destination = path.join(ctx.downloads, 'SoduWorkLibrary', 'blocked.txt');
  const call = ctx.localLibrary({ async showSaveDialog() { return { filePath: destination }; } });
  const { item } = await call('upload', { name: 'stored.txt', dataBase64: Buffer.from('local').toString('base64') });
  assert.deepEqual(await call('exportFile', { id: item.id, requestId: 'local-protected' }), {
    ok: false,
    code: 'LIBRARY_DOWNLOAD_UNSAFE_PATH',
    message: '所选位置无法保存资料，请选择其他文件夹',
    retryable: false,
  });
  await assert.rejects(call('exportFile', { id: item.id }), /请导出到资料库内部目录以外的位置/);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
});

test('concurrent downloads of the same filename neither overwrite the existing file nor one another', async t => {
  const ctx = await setup(t, (request, response) => {
    const requestItem = request.url.split('/').at(-2);
    response.setHeader('Content-Length', requestItem.length);
    response.end(requestItem);
  });
  await fs.writeFile(path.join(ctx.downloads, 'report.txt'), 'existing');
  const records = await Promise.all([
    ctx.download({ id: 'first', requestId: 'request-a' }),
    ctx.download({ id: 'second', requestId: 'request-b' }),
  ]);
  assert.ok(records.every(record => record.ok), JSON.stringify(records));
  assert.deepEqual(records.map(record => record.filename).sort(), ['report (1).txt', 'report (2).txt']);
  assert.equal(await fs.readFile(path.join(ctx.downloads, records[0].filename), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(ctx.downloads, records[1].filename), 'utf8'), 'second');
  assert.equal(await fs.readFile(path.join(ctx.downloads, 'report.txt'), 'utf8'), 'existing');
  assert.deepEqual((await fs.readdir(ctx.downloads)).sort(), ['report (1).txt', 'report (2).txt', 'report.txt']);
});

function forceRemoteRenameFallback(t) {
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (source, target) => {
    if (path.basename(source).startsWith('.soduwork-download-')) {
      throw Object.assign(new Error('Synthetic managed volume rename result'), { code: 'EXDEV' });
    }
    return rename(source, target);
  });
}

test('managed volume fallback saves verified bytes in the reserved file and leaves no temporary files', async t => {
  forceRemoteRenameFallback(t);
  const bytes = Buffer.from([0, 1, 255, 42]);
  const ctx = await setup(t, (_request, response) => {
    response.setHeader('Content-Length', bytes.length);
    response.end(bytes);
  });
  const existing = path.join(ctx.downloads, 'report.txt');
  await fs.writeFile(existing, 'existing');
  const result = await ctx.download();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.filename, 'report (1).txt');
  assert.deepEqual(await fs.readFile(path.join(ctx.downloads, result.filename)), bytes);
  assert.equal(await fs.readFile(existing, 'utf8'), 'existing');
  assert.deepEqual((await fs.readdir(ctx.downloads)).sort(), ['report (1).txt', 'report.txt']);
  assert.deepEqual(await ctx.reveal(result.receipt), { ok: true });
});

test('managed volume fallback reclaims only its own partial file on write error and can retry', async t => {
  forceRemoteRenameFallback(t);
  const { Writable } = require('node:stream');
  const open = fs.open;
  let failedOnce = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[1] === 'r+' && !failedOnce) {
      failedOnce = true;
      handle.createWriteStream = () => new Writable({
        write(chunk, _encoding, done) {
          handle.write(chunk.subarray(0, 1)).then(
            () => done(Object.assign(new Error('Synthetic interrupted copy'), { code: 'EIO' })), done);
        },
      });
    }
    return handle;
  });
  const ctx = await setup(t, (_request, response) => response.end('download'));
  const existing = path.join(ctx.downloads, 'report.txt');
  await fs.writeFile(existing, 'existing');
  const failure = await ctx.download();
  assert.equal(failure.code, 'LIBRARY_DOWNLOAD_SAVE_FAILED');
  assert.equal(failure.retryable, true);
  assert.deepEqual(await fs.readdir(ctx.downloads), ['report.txt']);
  assert.equal(await fs.readFile(existing, 'utf8'), 'existing');
  const saved = await ctx.download({ requestId: 'after-failure' });
  assert.equal(saved.ok, true, saved.message);
  assert.equal(saved.filename, 'report (1).txt');
  assert.equal(await fs.readFile(path.join(ctx.downloads, saved.filename), 'utf8'), 'download');
});
