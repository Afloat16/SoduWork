'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const outputs = require('../main/pi-session/outputs');
const runtime = require('../main/conversation/artifact-runtime');

test('closing a preview releases connections with unfinished request headers', { timeout: 5000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-preview-close-'));
  const entry = path.join(root, 'index.html');
  fs.writeFileSync(entry, '<h1>Preview cleanup</h1>');
  let socket;
  t.after(() => { socket?.destroy(); runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const result = await runtime.previewInput({ cwd: root }, 'closing-preview', entry);
  assert.equal(result.ok, true);
  const url = new URL(result.url);
  socket = require('node:net').connect({ host: '127.0.0.1', port: Number(url.port) });
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.write('GET / HTTP/1.1\r\n');
  const closed = new Promise(resolve => socket.once('close', resolve));
  runtime.closeRef('closing-preview');
  await closed;
  assert.equal(runtime._records.size, 0);
});

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, options, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        bytes: Buffer.concat(chunks),
      }));
      response.on('error', reject);
    }).on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Preview request timed out')));
  });
}

test('typed artifacts hide absolute paths and keep stable opaque ids', () => {
  const root = path.join(os.tmpdir(), 'soduwork-artifact-id');
  const first = {
    path: path.join(root, 'site', 'index.html'),
    relative: 'site/index.html', name: 'index.html', size: 10, at: 10,
  };
  const second = { ...first, at: 99, size: 20 };
  const a = require('../main/conversation/delivery-contract').infer([first]).items[0];
  const b = require('../main/conversation/delivery-contract').infer([second]).items[0];
  assert.equal(a.artifactId, b.artifactId);
  const publicRows = runtime.decorate('chat-1', { items: [a] });
  assert.equal(publicRows[0].artifactId, a.artifactId);
  assert.equal(Object.hasOwn(publicRows[0], 'path'), false);
  assert.deepEqual(publicRows[0].actions, ['preview', 'open', 'reveal']);
});

test('explicit input HTML uses the bounded HTTP runtime without scanning or publishing deliverables', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-input-runtime-'));
  try {
    const folder = path.join(root, 'page'); fs.mkdirSync(folder);
    const entry = path.join(folder, 'input & page.html');
    fs.writeFileSync(entry, '<h1>Original input</h1>');
    fs.writeFileSync(path.join(folder, 'module.mjs'), 'export const ready = true;');
    fs.writeFileSync(path.join(root, 'private.txt'), 'Outside the selected page directory');
    const session = { cwd: root, outputSnapshot() { throw Error('Input preview must not scan outputs'); } };
    const first = await runtime.previewInput(session, 'input-a', entry);
    assert.equal(first.ok, true); assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.match((await request(first.url)).body, /Original input/);
    assert.match((await request(new URL('module.mjs', first.url).href)).headers['content-type'], /javascript/);
    assert.equal((await request(new URL('/%2e%2e%2fprivate.txt', first.url).href)).status, 404);
    assert.equal((await runtime.previewInput(session, 'input-a', entry)).url, first.url);
    assert.notEqual((await runtime.previewInput(session, 'input-b', entry)).url, first.url);
    fs.writeFileSync(entry, '<h1>Changed input content</h1>');
    const changed = await runtime.previewInput(session, 'input-a', entry);
    assert.match((await request(changed.url)).body, /Changed input content/);
    assert.equal(fs.existsSync(path.join(root, '.soduwork')), false);
    fs.unlinkSync(entry);
    assert.equal((await request(new URL('/route-without-extension', changed.url).href)).status, 404);
  } finally { runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('input preview rejects foreign paths, directories, unsupported files and junction escapes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-input-boundary-'));
  try {
    const cwd = path.join(root, 'workspace'), outside = path.join(root, 'outside');
    fs.mkdirSync(cwd); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.html'), '<h1>Outside</h1>');
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'Plain input');
    fs.symlinkSync(outside, path.join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const session = { cwd };
    for (const target of [outside, path.join(outside, 'secret.html'), cwd,
      path.join(cwd, 'notes.txt'), path.join(cwd, 'linked/secret.html'), path.join(cwd, 'missing.html')]) {
      assert.equal((await runtime.previewInput(session, 'input-boundary', target)).ok, false, target);
    }
    assert.equal([...runtime._records.values()].some(record => record.ref === 'input-boundary'), false);
  } finally { runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('closing a conversation during input HTTP startup cannot leave a serving record behind', { timeout: 5000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-input-close-'));
  try {
    const entry = path.join(root, 'input.html'); fs.writeFileSync(entry, '<h1>Input</h1>');
    const opening = runtime.previewInput({ cwd: root }, 'closing-input', entry);
    runtime.closeRef('closing-input');
    assert.equal((await opening).ok, false);
    assert.equal([...runtime._records.values()].some(record => record.ref === 'closing-input'), false);
    assert.equal((await runtime.previewInput({ cwd: root }, 'next-input', entry)).ok, true);
  } finally { runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('managed website runtime serves a complete package, supports SPA routes and blocks traversal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-artifact-runtime-'));
  try {
    fs.mkdirSync(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, 'index.html'),
      '<!doctype html><script src="assets/app.js"></script><h1>SoduWork artifact</h1>');
    fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'window.SODUWORK_ARTIFACT_OK=true;');
    const snapshot = outputs.scan(root, 0, Date.now() - 5000);
    const session = { cwd: root, outputSnapshot: () => snapshot };
    const artifact = snapshot.delivery.items.find((item) => item.kind === 'website');
    assert.ok(artifact && artifact.artifactId);

    const launched = await runtime.preview(session, 'chat-managed', artifact.artifactId);
    assert.equal(launched.ok, true);
    assert.match(launched.url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
    const page = await request(launched.url);
    assert.equal(page.status, 200);
    assert.match(page.body, /SoduWork artifact/);
    assert.equal(page.headers['cache-control'], 'no-store');

    const base = new URL(launched.url);
    const asset = await request(new URL('/assets/app.js', base).href);
    assert.equal(asset.status, 200);
    assert.match(asset.body, /SODUWORK_ARTIFACT_OK/);
    const route = await request(new URL('/orders/42', base).href);
    assert.equal(route.status, 200);
    assert.match(route.body, /SoduWork artifact/);
    const escaped = await request(new URL('/%2e%2e%2foutside.txt', base).href);
    assert.equal(escaped.status, 404);

    const status = await runtime.action(session, 'chat-managed', artifact.artifactId, 'status', {});
    assert.equal(status.status, 'running');
  } finally {
    runtime.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('website runtimes are isolated per conversation and restart when the artifact changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-artifact-isolation-'));
  try {
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>version one</h1>');
    let snapshot = outputs.scan(root, 0, Date.now() - 5000);
    const session = { cwd: root, outputSnapshot: () => snapshot };
    const artifactId = snapshot.delivery.items[0].artifactId;

    const first = await runtime.preview(session, 'chat-a', artifactId);
    const parallel = await runtime.preview(session, 'chat-b', artifactId);
    assert.equal(first.ok, true);
    assert.equal(parallel.ok, true);
    assert.notEqual(first.url, parallel.url);

    runtime.closeRef('chat-a');
    const stoppedA = await runtime.action(session, 'chat-a', artifactId, 'status', {});
    const runningB = await runtime.action(session, 'chat-b', artifactId, 'status', {});
    assert.equal(stoppedA.status, 'stopped');
    assert.equal(runningB.status, 'running');

    fs.writeFileSync(path.join(root, 'index.html'), '<h1>version two is longer</h1>');
    snapshot = outputs.scan(root, 0, Date.now() - 5000);
    const restarted = await runtime.preview(session, 'chat-b', artifactId);
    const updated = await request(restarted.url);
    assert.match(updated.body, /version two is longer/);

    fs.unlinkSync(path.join(root, 'index.html'));
    const stoppedAfterDelete = await runtime.action(session, 'chat-b', artifactId, 'stop', {});
    assert.equal(stoppedAfterDelete.status, 'stopped');
  } finally {
    runtime.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('video artifacts stream from an opaque loopback URL and honor byte ranges', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-video-runtime-'));
  try {
    const bytes = Buffer.from('0123456789abcdef');
    fs.writeFileSync(path.join(root, 'demo.mp4'), bytes);
    const snapshot = outputs.scan(root, 0, Date.now() - 5000);
    const session = { cwd: root, outputSnapshot: () => snapshot };
    const artifact = snapshot.delivery.items.find((item) => item.kind === 'video');
    assert.ok(artifact && artifact.artifactId);
    const launched = await runtime.preview(session, 'chat-video', artifact.artifactId);
    assert.equal(launched.ok, true);
    assert.match(launched.url, /^http:\/\/127\.0\.0\.1:\d+\/demo\.mp4$/);
    const ranged = await new Promise((resolve, reject) => {
      const req = http.get(launched.url, { headers: { Range: 'bytes=4-8' } }, (response) => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers['content-range'], 'bytes 4-8/16');
    assert.equal(ranged.headers['accept-ranges'], 'bytes');
    assert.equal(ranged.headers['content-type'], 'video/mp4');
    assert.equal(ranged.body.toString(), '45678');
  } finally { runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('video suffix ranges return the requested tail without changing explicit or open-ended ranges', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-video-suffix-'));
  context.after(() => { runtime.closeRef('video-suffix'); fs.rmSync(root, { recursive: true, force: true }); });
  const bytes = Buffer.from('0123456789abcdef');
  fs.writeFileSync(path.join(root, 'demo.mp4'), bytes);
  const snapshot = outputs.scan(root, 0, Date.now() - 5000);
  const session = { cwd: root, outputSnapshot: () => snapshot };
  const artifact = snapshot.delivery.items.find(item => item.kind === 'video');
  const launched = await runtime.preview(session, 'video-suffix', artifact.artifactId);
  assert.equal(launched.ok, true);
  for (const [range, start, end] of [
    ['bytes=-1', 15, 15], ['bytes=-3', 13, 15], ['bytes=-8', 8, 15], ['bytes=-9', 7, 15],
    ['bytes=-16', 0, 15], ['bytes=-20', 0, 15], ['bytes=-0003', 13, 15],
    ['bytes=-9007199254740993', 0, 15], ['bytes=-' + '9'.repeat(400), 0, 15],
    ['bytes=4-8', 4, 8], ['bytes=4-', 4, 15], ['bytes=4-99', 4, 15], ['bytes=4-' + '9'.repeat(400), 4, 15],
  ]) {
    await context.test(range, async () => {
      const response = await request(launched.url, { headers: { Range: range } });
      assert.equal(response.status, 206);
      assert.equal(response.headers['content-range'], `bytes ${start}-${end}/${bytes.length}`);
      assert.equal(response.headers['content-length'], String(end - start + 1));
      assert.equal(response.headers['accept-ranges'], 'bytes');
      assert.equal(response.body, bytes.subarray(start, end + 1).toString());
    });
  }
  for (const range of ['bytes=-0', 'bytes=-000', 'bytes=16-', 'bytes=4-3', 'bytes=-', 'bytes=0-1,3-4',
    'bytes=' + '9'.repeat(400) + '-', 'bytes=-abc']) {
    await context.test('reject ' + range, async () => {
      const response = await request(launched.url, { headers: { Range: range } });
      assert.equal(response.status, 416);
      assert.equal(response.headers['content-range'], 'bytes */16');
      assert.equal(response.body, '');
    });
  }
});

test('zero-length suffix ranges are also rejected for a one-byte video', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-video-zero-suffix-'));
  context.after(() => { runtime.closeRef('video-zero-suffix'); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'one.mp4'), 'x');
  const snapshot = outputs.scan(root, 0, Date.now() - 5000);
  const session = { cwd: root, outputSnapshot: () => snapshot };
  const artifact = snapshot.delivery.items.find(item => item.kind === 'video');
  const launched = await runtime.preview(session, 'video-zero-suffix', artifact.artifactId);
  assert.equal(launched.ok, true);
  const valid = await request(launched.url, { headers: { Range: 'bytes=-1' } });
  assert.equal(valid.status, 206);
  assert.equal(valid.body, 'x');
  for (const range of ['bytes=-0', 'bytes=-000']) {
    await context.test(range, async () => {
      const response = await request(launched.url, { headers: { Range: range } });
      assert.equal(response.status, 416);
      assert.equal(response.headers['content-range'], 'bytes */1');
      assert.equal(response.body, '');
    });
  }
});

test('video full reads and HEAD keep complete representation headers', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-video-head-'));
  context.after(() => { runtime.closeRef('video-head'); fs.rmSync(root, { recursive: true, force: true }); });
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  const file = path.join(root, 'binary.mp4');
  fs.writeFileSync(file, bytes);
  const launched = await runtime.previewInput({ cwd: root }, 'video-head', file);
  assert.equal(launched.ok, true);
  const full = await request(launched.url);
  assert.equal(full.status, 200);
  assert.equal(full.headers['content-length'], String(bytes.length));
  assert.equal(full.headers['content-range'], undefined);
  assert.deepEqual(full.bytes, bytes);
  const tail = await request(launched.url, { headers: { Range: 'bytes=-9' } });
  assert.equal(tail.status, 206);
  assert.deepEqual(tail.bytes, bytes.subarray(-9));
  for (const range of ['', 'bytes=-3', 'bytes=-0', 'bytes=4-8', 'bytes=900-', 'bytes=0-1,3-4', 'bytes=invalid']) {
    await context.test('HEAD ' + (range || 'without Range'), async () => {
      const response = await request(launched.url, { method: 'HEAD', headers: range ? { Range: range } : {} });
      assert.equal(response.status, 200);
      assert.equal(response.headers['content-length'], String(bytes.length));
      assert.equal(response.headers['content-range'], undefined);
      assert.equal(response.headers['content-type'], 'video/mp4');
      assert.equal(response.headers['accept-ranges'], 'bytes');
      assert.equal(response.bytes.length, 0);
    });
  }
});

test('empty video representations ignore Range and return zero bytes', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-video-empty-'));
  context.after(() => { runtime.closeRef('video-empty'); fs.rmSync(root, { recursive: true, force: true }); });
  const file = path.join(root, 'empty.mp4');
  fs.writeFileSync(file, '');
  const launched = await runtime.previewInput({ cwd: root }, 'video-empty', file);
  assert.equal(launched.ok, true);
  for (const method of ['GET', 'HEAD']) {
    for (const range of ['', 'bytes=-3', 'bytes=-0', 'bytes=0-', 'bytes=0-1,3-4', 'bytes=invalid']) {
      await context.test(method + ' ' + (range || 'without Range'), async () => {
        const response = await request(launched.url, { method, headers: range ? { Range: range } : {} });
        assert.equal(response.status, 200);
        assert.equal(response.headers['content-length'], '0');
        assert.equal(response.headers['content-range'], undefined);
        assert.equal(response.bytes.length, 0);
      });
    }
  }
});

test('output snapshots identify files changed in the active turn', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-artifact-turn-'));
  try {
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>now</h1>');
    const current = outputs.scan(root, 0, Date.now() - 5000);
    const old = outputs.scan(root, 0, Date.now() + 5000);
    assert.equal(current.delivery.items[0].changedInTurn, true);
    assert.equal(old.delivery.items[0].changedInTurn, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary images have a readable index without being promoted to primary deliverables', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-image-index-'));
  try {
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
    for (const name of ['图标-透明底.png', '截图.png']) fs.writeFileSync(path.join(root, name), bytes);
    fs.writeFileSync(path.join(root, 'report.md'), '# Primary result');
    let scans = 0;
    const session = { cwd: root, outputSnapshot: () => { scans++; return outputs.scan(root, 0, 0); } };
    const snapshot = runtime.snapshot(session);
    assert.equal(scans, 1, 'listing must not rescan once per image');
    assert.equal(snapshot.delivery.items.length, 1, 'delivery acceptance is unchanged');
    const images = snapshot.items.filter(file => file.kind === 'image');
    assert.equal(images.length, 2);
    for (const item of images) {
      assert.equal(item.primary, false);
      const publicRow = runtime.decorate('image-index', { items: [item] })[0];
      assert.ok(publicRow.artifactId);
      assert.equal(Object.hasOwn(publicRow, 'path'), false);
      const full = await runtime.action(session, 'image-index', item.artifactId, 'image-full', {});
      assert.equal(full.ok, true);
      assert.deepEqual(Buffer.from(full.data, 'base64'), bytes);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('command screenshots stay available as process evidence without becoming deliverables', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-process-image-'));
  try {
    const image = path.join(root, '04-command-output.png');
    fs.writeFileSync(image, 'fixture');
    const session = { cwd: root, outputSnapshot: () => outputs.scan(root, 0, 0) };
    const snapshot = runtime.snapshot(session);
    assert.equal(snapshot.delivery.items.length, 0);
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.items[0].primary, false);
    assert.equal(snapshot.items[0].processEvidence, true);
    assert.equal(runtime.decorate('process-image', { items: snapshot.items })[0].processEvidence, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a declared image stays primary and is not duplicated by the scanned image index', () => {
  const root = path.join(os.tmpdir(), 'soduwork-declared-image');
  const file = { name: 'preview.png', path: path.join(root, 'preview.png'), relative: 'preview.png', size: 10, at: 4 };
  const declared = { ...file, artifactId: 'declared-image', primary: true, kind: 'image' };
  const snapshot = runtime.snapshot({ cwd: root, outputSnapshot: () => ({ files: [file], delivery: { items: [declared] } }) });
  assert.deepEqual(snapshot.items, [declared]);
  assert.deepEqual(snapshot.delivery.items, [declared]);
  const legacy = runtime.snapshot({ cwd: root, outputs: () => [file] });
  assert.equal(legacy.items.length, 1);
  assert.ok(legacy.items[0].artifactId);
});

test('numbered verification shots stay evidence beside the HTML result, while declared images remain primary', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-verification-images-'));
  try {
    const names = ['verify-shot1.png', 'verify-shot2.png', 'verification-shot-3.png', 'verify-chart.png'];
    fs.writeFileSync(path.join(root, 'pelican-bicycle.html'), '<!doctype html><title>Pelican</title>');
    for (const name of names) fs.writeFileSync(path.join(root, name), 'fixture');
    const session = { cwd: root, outputSnapshot: () => outputs.scan(root, 0, 0) };
    const snapshot = runtime.snapshot(session);
    assert.deepEqual(snapshot.delivery.items.map(file => file.name), ['pelican-bicycle.html']);
    for (const name of names.slice(0, 3)) {
      const item = snapshot.items.find(file => file.name === name);
      assert.equal(item.processEvidence, true, name);
      assert.equal(item.primary, false, name);
      assert.equal(runtime.decorate('verification', { items: [item] })[0].processEvidence, true);
    }
    assert.equal(snapshot.items.find(file => file.name === 'verify-chart.png').processEvidence, false);
    fs.mkdirSync(path.join(root, '.soduwork'));
    fs.writeFileSync(path.join(root, '.soduwork', 'delivery.json'), JSON.stringify({
      schemaVersion: 1, deliverables: [{ path: 'verify-shot1.png', kind: 'image', title: 'Requested screenshot' }],
    }));
    const declared = runtime.snapshot(session).items.find(file => file.name === 'verify-shot1.png');
    assert.notEqual(declared.primary, false, 'explicit screenshot deliverables must still work');
    assert.notEqual(declared.processEvidence, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('opening a historical image by its ordinary ID avoids loading the entire output list', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-old-image-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'screen.png'), artifactId = 'saved-screen';
  fs.writeFileSync(file, 'image from the saved receipt');
  let prepared = false;
  const session = { cwd, historyArtifacts: {
    authorize() {},
    snapshotAsync() { throw Error('Unexpected full scan'); },
    findImage(id) { return id === artifactId ? { artifactId, path: file } : null; },
    prepare(target) { return prepared = target === file; },
    verify(target, opened) { return prepared && target === file && (!opened || opened.isFile()); },
  } };
  const result = await runtime.action(session, 'historical', artifactId, 'image-full', {});
  assert.equal(result.ok, true);
  assert.equal(Buffer.from(result.data, 'base64').toString(), 'image from the saved receipt');
  assert.equal((await runtime.action(session, 'historical', 'missing', 'image-full', {})).ok, false);
  session.historyArtifacts.prepare = () => false;
  assert.equal((await runtime.action(session, 'historical', artifactId, 'image-full', {})).ok, false);
});

test('inline thumbnails reuse only resized pixels after verifying the current file and scope', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-thumbnails-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'shot.png');
  fs.writeFileSync(file, 'pixel-a');
  let authorized = true, decodes = 0, opaque = true, width = 1920;
  const session = { cwd, sessionId: 'first', historyArtifacts: {
    authorize() { if (!authorized) throw Error('unauthorized'); },
    findImage: artifactId => ({ artifactId, path: file }), verify: () => true,
  } };
  const nativeImage = { createFromBuffer(bytes) {
    decodes++;
    return {
      isEmpty: () => false, getSize: () => ({ width, height: 1080 }),
      resize(options) {
        assert.equal(options.width, 720);
        return { toBitmap: () => Buffer.from([1, 2, 3, opaque ? 255 : 0]),
          toJPEG: () => Buffer.from('jpeg:' + bytes), toPNG: () => Buffer.from('png:' + bytes) };
      },
    };
  } };
  const read = (mode = 'image') => runtime.action(session, 'ref', 'shot', mode, { nativeImage });
  const preview = await read();
  assert.equal(preview.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(preview.data, 'base64').toString(), 'jpeg:pixel-a');
  assert.deepEqual(await read(), preview);
  assert.equal(Buffer.from((await read('image-full')).data, 'base64').toString(), 'pixel-a');
  assert.equal(decodes, 1);
  authorized = false;
  await assert.rejects(read(), /unauthorized/);
  authorized = true;
  session.sessionId = 'second';
  await read();
  assert.equal(decodes, 2, 'another session cannot inherit a cached preview');
  opaque = false;
  fs.writeFileSync(file, 'pixel-b');
  const changed = await read();
  assert.equal(changed.mimeType, 'image/png');
  assert.equal(Buffer.from(changed.data, 'base64').toString(), 'png:pixel-b');
  width = 50000;
  fs.writeFileSync(file, 'pixel-c');
  assert.equal((await read()).ok, false, 'the pixel limit still applies');
});

test('a gallery drops bytes if the owner or file changes during an asynchronous read', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-gallery-read-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'shot.png');
  fs.writeFileSync(file, 'before');
  const session = { cwd, deliveryOwner: 'first', historyArtifacts: {
    authorize() {}, findImage: artifactId => ({ artifactId, path: file }), verify: () => true,
  } };
  const open = fs.promises.open;
  let change;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const fd = await open(...args);
    if (args[0] === file) {
      const read = fd.read.bind(fd);
      fd.read = async (...args) => { const result = await read(...args); change(); return result; };
    }
    return fd;
  });
  const preview = () => runtime.action(session, 'ref', 'shot', 'image', {});
  change = () => { session.deliveryOwner = 'second'; };
  await assert.rejects(preview(), { code: 'ARTIFACT_SOURCE_CHANGED' });
  change = () => fs.appendFileSync(file, 'new');
  await assert.rejects(preview(), /成果文件已改变/);
});

test('inline animated images and small PNGs keep their original bytes', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-inline-media-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  const session = { cwd, historyArtifacts: {
    authorize() {}, findImage: artifactId => ({ artifactId, path: path.join(cwd, artifactId) }), verify: () => true,
  } };
  const nativeImage = { createFromBuffer() { assert.fail('unnecessary main process decode'); } };
  for (const [name, bytes] of [['one.gif', Buffer.from('GIF89a')], ['two.webp', Buffer.from('RIFF')], ['three.png', png]]) {
    fs.writeFileSync(path.join(cwd, name), bytes);
    const reply = await runtime.action(session, 'ref', name, 'image', { nativeImage });
    assert.equal(reply.mimeType, 'image/' + name.split('.')[1]);
    assert.deepEqual(Buffer.from(reply.data, 'base64'), bytes);
  }
});

test('the image index still rejects unlisted, deleted and out-of-workspace files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-image-boundary-'));
  try {
    const work = path.join(root, 'work'); fs.mkdirSync(work);
    const file = path.join(work, '图标.png'), outside = path.join(root, 'outside.png');
    fs.writeFileSync(file, 'fixture'); fs.writeFileSync(outside, 'private');
    const snapshot = outputs.scan(work, 0, 0);
    const session = { cwd: work, outputSnapshot: () => snapshot };
    const id = runtime.snapshot(session).items[0].artifactId;
    assert.equal((await runtime.action(session, 'scope', 'not-listed', 'image-full', {})).ok, false);
    const other = { cwd: root, outputSnapshot: () => ({ files: [], delivery: { items: [] } }) };
    assert.equal((await runtime.action(other, 'other-scope', id, 'image-full', {})).ok, false);
    snapshot.files.push({ path: outside, name: 'outside.png', relative: '../outside.png' });
    const escaped = runtime.snapshot(session).items.find(item => item.name === 'outside.png');
    assert.equal((await runtime.action(session, 'scope', escaped.artifactId, 'image-full', {})).ok, false);
    fs.unlinkSync(file);
    assert.equal((await runtime.action(session, 'scope', id, 'image-full', {})).ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('two chats in one project open their own turn revisions after the working copy changes', async t => {
  const drafts = require('../main/conversation/delivery-workspace.cjs');
  const journal = require('../main/conversation/file-change-journal');
  const history = require('../main/conversation/device-history-artifacts.cjs');
  const storage = require('../main/conversation/device-artifact-archive.cjs');
  const versions = require('../main/conversation/artifact-versions.cjs');
  const links = require('../components/panels/chat-output-links');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-turn-links-')));
  const profile = path.join(root, 'profile'), project = path.join(root, 'project');
  fs.mkdirSync(profile); fs.mkdirSync(project);
  t.after(() => { runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const makeChat = id => {
    const workspace = drafts.allocate(project), cwd = drafts.ensure(project, workspace);
    const handle = { cwd: project, sessionId: id, deliveryWorkspace: workspace, outputs: () => {
      const file = path.join(cwd, 'report.md');
      if (!fs.existsSync(file)) return [];
      const stat = fs.statSync(file);
      return [{ path: file, relative: 'report.md', name: 'report.md', size: stat.size, at: Math.round(stat.mtimeMs) }];
    } };
    let saved, allowed = true, turnSnapshots = 0;
    const imageRequests = [];
    const guard = () => { if (!allowed) throw Error('Inactive conversation'); };
    runtime.bindTurnArchives(handle, async requested => {
      if (requested instanceof Set) imageRequests.push(...requested);
      const turns = await versions.readers(profile, id, saved?.archive, guard);
      for (const { reader } of turns) {
        const snapshot = reader.snapshot;
        reader.snapshot = () => { turnSnapshots++; return snapshot(); };
      }
      return turns;
    });
    async function write(turnId, text) {
      const before = await journal.snapshot(cwd);
      const entries = typeof text === 'string' ? { 'report.md': text } : text;
      for (const [relative, bytes] of Object.entries(entries)) {
        const target = path.join(cwd, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
      }
      const change = journal.compare(before, await journal.snapshot(cwd), { turnId });
      const captured = await history.capture({ row: { id, cwd }, previous: saved, journal: change, verifiedTurn: true });
      saved = await storage.preserve(profile, id, captured, saved, guard);
    }
    return { cwd, handle, write, imageRequests, snapshotCount: () => turnSnapshots, revoke() { allowed = false; } };
  };
  const a = makeChat('chat-A'), b = makeChat('chat-B');
  await a.write('a-one', 'A / first');
  await a.write('a-two', 'A / next revision');
  await b.write('b-one', 'B / separate conversation');
  async function cards(chat) {
    const snapshot = await runtime.viewSnapshotAsync(chat.handle);
    return runtime.decorate(chat.handle.sessionId, snapshot);
  }
  const first = links.filesForTurn(await cards(a), 'a-one', false);
  const next = links.filesForTurn(await cards(a), 'a-two', true);
  const sibling = links.filesForTurn(await cards(b), 'b-one', true);
  assert.deepEqual(first.map(file => file.relative), ['report.md']);
  assert.deepEqual(next.map(file => file.relative), ['report.md']);
  assert.deepEqual(sibling.map(file => file.relative), ['report.md']);
  const ids = [first[0], next[0], sibling[0]].map(file => file.artifactId);
  assert.equal(new Set(ids).size, 3);
  const initialSnapshots = [a.snapshotCount(), b.snapshotCount()];
  fs.unlinkSync(path.join(a.cwd, 'report.md'));
  fs.writeFileSync(path.join(b.cwd, 'report.md'), 'later edit');
  const read = (chat, id) => runtime.action(chat.handle, chat.handle.sessionId, id, 'read', {});
  assert.equal((await read(a, ids[0])).text, 'A / first');
  assert.equal((await read(a, ids[1])).text, 'A / next revision');
  assert.equal((await read(b, ids[2])).text, 'B / separate conversation');
  assert.equal((await read(b, ids[0])).ok, false);
  await assert.rejects(runtime.resolveVersionGroup(a.handle, [ids[0], ids[1]]), /原件不可用/);
  assert.deepEqual([a.snapshotCount(), b.snapshotCount()], initialSnapshots,
    'Opening an issued version or checking selected versions must not enumerate whole turns again');
  await b.write('photo', { 'screen.png': 'frozen screenshot' });
  const image = (await cards(b)).find(row => row.turnId === 'photo' && row.relative === 'screen.png');
  const photoSnapshots = b.snapshotCount();
  const photo = await runtime.action(b.handle, b.handle.sessionId, image.artifactId, 'image-full', {});
  assert.equal(Buffer.from(photo.data, 'base64').toString(), 'frozen screenshot');
  assert.deepEqual(b.imageRequests, [image.versionId]);
  assert.equal(b.snapshotCount(), photoSnapshots);
  const html = '<link rel="stylesheet" href="../theme.css"><h1>first</h1>';
  await b.write('web-first', { 'site/page/index.html': html, 'site/theme.css': 'body{color:red}' });
  await b.write('web-second', { 'site/page/index.html': html.replace('first', 'second'), 'site/theme.css': 'body{color:blue}' });
  const web = (await cards(b)).find(file => file.turnId === 'web-first' && file.kind === 'website');
  assert.ok(web);
  const preview = await runtime.action(b.handle, b.handle.sessionId, web.artifactId, 'preview', {});
  assert.equal(preview.ok, true);
  assert.equal((await request(preview.url)).body, html);
  assert.equal((await request(new URL('../theme.css', preview.url))).body, 'body{color:red}');
  assert.equal((await request(new URL('/file-from-another-turn.css', preview.url))).status, 404);
  const originalStyle = 'body{background:url(icon.png)}', originalImage = 'original image';
  const mixedHtml = '<link rel="stylesheet" href="/ASSETS/style.css">';
  await a.write('site-assets', { 'web/Assets/Style.CSS': originalStyle, 'web/Assets/Icon.PNG': originalImage });
  const aliasExists = fs.existsSync(path.join(a.cwd, 'web', 'ASSETS', 'style.css'));
  await a.write('site-entry', { 'web/index.html': mixedHtml, 'ASSETS/style.css': 'unrelated root file' });
  const mixedCard = (await cards(a)).find(file => file.turnId === 'site-entry' && file.relative === 'web/index.html');
  assert.ok(mixedCard);
  await a.write('site-modified', { 'web/Assets/Style.CSS': 'new style', 'web/Assets/Icon.PNG': 'new image' });
  fs.rmSync(a.cwd, { recursive: true });
  fs.rmSync(project, { recursive: true, force: true });
  await t.test('frozen preview resolves source-volume spellings after removing the project', async () => {
    const result = await runtime.preview(a.handle, a.handle.sessionId, mixedCard.artifactId);
    assert.equal(result.ok, true, result.reason);
    assert.equal((await request(result.url)).body, mixedHtml);
    const css = await request(new URL('/ASSETS/style.css', result.url));
    const image = await request(new URL('/ASSETS/icon.png', result.url));
    if (aliasExists) {
      assert.equal(css.body, originalStyle);
      assert.equal(image.body, originalImage);
    } else {
      assert.equal(css.status, 404);
      assert.equal(image.status, 404);
    }
    assert.equal((await request(new URL('ASSETS/private.png', result.url))).status, 404);
  });
  await t.test('frozen download packages original bytes at the referenced paths after removing the project', async () => {
    const packages = require('../main/conversation/delivery-package-worker');
    const job = packages.prepare(a.handle, [mixedCard.artifactId]);
    if (!aliasExists) { await assert.rejects(job, /缺少已保存的依赖/); return; }
    const result = await job;
    const digest = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
    assert.deepEqual(new Map(result.manifest.files.map(row => [row.path, row.sha256])),
      new Map([['web/index.html', digest(mixedHtml)], ['web/ASSETS/style.css', digest(originalStyle)],
        ['web/ASSETS/icon.png', digest(originalImage)]]));
  });
  b.revoke();
  assert.equal((await request(preview.url)).status, 404);
  a.revoke();
  await assert.rejects(read(a, ids[0]), /Inactive conversation/);
});

test('snapshot-only readers keep previously issued single links and exclude replaced versions from bundles', async () => {
  const rows = ['a', 'b', 'c'].map(key => ({ artifactId: key, relative: key + '.txt', path: key,
    versionId: key.repeat(64) }));
  rows[0].supersededBy = rows[1].versionId;
  const ids = rows.map(row => 'version:' + row.versionId);
  const handle = { historyArtifacts: { snapshotAsync: async () => ({ items: [] }) } };
  const reader = { authorize() {}, snapshot: () => ({ items: rows }), verify: () => true };
  runtime.bindTurnArchives(handle, () => [{ turnId: 'turn', reader }]);
  const group = selected => runtime.resolveVersionGroup(handle, selected);
  assert.deepEqual((await runtime.viewSnapshotAsync(handle)).items.map(row => row.artifactId), ids.slice(1));
  assert.equal((await group([ids[0]])).items[0].artifactId, ids[0]);
  assert.deepEqual((await group(ids.slice(1))).items.map(row => row.artifactId), ids.slice(1));
  await assert.rejects(group([ids[0], ids[1]]), /原件不可用/);
});

test('only a backup made inside the final delivery turn is folded into its card', async () => {
  const receipt = { sessionId: 'chat', adapterId: 'pi' };
  const page = { artifactId: 'art_site', relative: 'site.html', kind: 'website', primary: true, path: 'site.html' };
  const draft = { ...page, versionId: 'a'.repeat(64), versionHash: '1'.repeat(64), at: 120,
    historicalSource: receipt, historicalVersion: ['1', '1', '10', '140000000', '140000000'] };
  const stamp = ['1', '2', '10', '210000000', '210000000'];
  const final = { ...page, versionId: 'b'.repeat(64), versionHash: '2'.repeat(64), at: 180,
    historicalSource: { ...receipt, completedTurn: true }, historicalVersion: stamp, currentStamps: [[], stamp] };
  const user = { role: 'user', sentAt: 100 }, reply = { role: 'assistant', completedAt: 200 };
  const state = { messages: [user, reply] };
  const handle = { snapshot: () => state, historyArtifacts: { snapshotAsync: async () => ({ items: [] }) } };
  const reader = row => ({ authorize() {}, snapshot: () => ({ items: [row] }), verify: () => true });
  const early = { turnId: 'pi-archive:early', reader: reader(draft) };
  const last = { turnId: 'retry', userMessageIndex: 0, reader: reader(final) };
  runtime.bindTurnArchives(handle, () => [last, early]);
  const ids = async () => (await runtime.viewSnapshotAsync(handle)).items.map(file => file.versionId);
  assert.deepEqual(await ids(), [final.versionId]);
  const old = await runtime.resolveVersionGroup(handle, ['version:' + draft.versionId]);
  assert.equal(old.items[0].versionHash, draft.versionHash);
  draft.versionHash = final.versionHash;
  assert.deepEqual(await ids(), [final.versionId], 'identical rewrite with a new mtime');
  const both = [final.versionId, draft.versionId];
  state.history = { truncated: true };
  assert.deepEqual(await ids(), both);
  delete state.history;
  user.sentAt = 150;
  assert.deepEqual(await ids(), both, 'previous turn with the same name and bytes');
  user.sentAt = 100;
  final.historicalSource.failedTurn = true;
  assert.deepEqual(await ids(), both);
  delete final.historicalSource.failedTurn;
  final.historicalSource.adapterId = 'codex';
  assert.deepEqual(await ids(), both, 'independent execution segment');
  receipt.adapterId = 'codex';
  early.turnId = 'legacy-archive:early';
  assert.deepEqual(await ids(), [final.versionId]);
  final.currentStamps = [['1', '4', '10', '180000000', '180000000'], ['1', '5', '10', '310000000', '310000000']];
  assert.deepEqual(await ids(), [final.versionId], 'unchanged final copied into a new archive');
  last.userMessageIndex = 2;
  const previous = { role: 'assistant', completedAt: 90 };
  state.messages.unshift({ role: 'user', sentAt: 50 }, previous);
  assert.deepEqual(await ids(), [final.versionId], 'disjoint requests');
  previous.completedAt = 150;
  assert.deepEqual(await ids(), both, 'queued request overlaps the previous delivery');
  delete previous.completedAt;
  assert.deepEqual(await ids(), both, 'unknown end of previous request');
});

function frozenWireFixture(turnId, versionHash, authorize = () => {}) {
  const item = { artifactId: 'document:winter.md', relative: 'winter.md', name: 'winter.md',
    kind: 'document', size: 357, primary: true, versionId: 'a'.repeat(64), versionHash };
  const handle = { adapterId: 'opencode', historyArtifacts: { snapshotAsync: async () => ({ items: [] }) } };
  const reader = { authorize, snapshot: () => ({ items: [item] }), verify: () => true };
  runtime.bindTurnArchives(handle, () => [{ turnId, userMessageIndex: 0, reader }]);
  return { item, handle, async wire() {
    return runtime.decorate('frozen-wire', await runtime.viewSnapshotAsync(handle));
  } };
}

test('frozen artifact wire preserves verified SHA-256 for OpenCode submissions and legacy archive turns', async t => {
  const fingerprint = require('node:crypto').createHash('sha256').update('Synthetic winter essay').digest('hex');
  for (const turnId of ['ui-synthetic-submission', 'opencode-submission', 'legacy-archive:session', 'pi-archive:session']) {
    await t.test(turnId, async () => {
      let authorizations = 0;
      const f = frozenWireFixture(turnId, fingerprint, () => { authorizations++; });
      const [row] = await f.wire();
      assert.ok(authorizations > 0, 'the host must authorize the frozen reader before publishing metadata');
      assert.equal(row.artifactId, 'version:' + f.item.versionId);
      assert.equal(row.versionId, f.item.versionId);
      assert.equal(row.turnId, turnId);
      assert.equal(row.versionHash, fingerprint, 'the published attachment can match the verified frozen bytes');
      assert.equal(row.originalArtifactId, 'document:winter.md');
      assert.equal(row.archivedReadOnly, true);
      assert.equal(Object.hasOwn(row, 'path'), false, 'the fingerprint does not expose an archive path');
    });
  }
});

test('frozen artifact wire omits missing or malformed content fingerprints', async t => {
  const fingerprints = [undefined, null, 123, {}, '', 'not-a-digest', 'g'.repeat(64),
    'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'a'.repeat(64) + '\n'];
  for (const turnId of ['ui-synthetic-submission', 'legacy-archive:session', 'pi-archive:session']) {
    await t.test(turnId, async () => {
      for (const fingerprint of fingerprints) {
        const f = frozenWireFixture(turnId, fingerprint);
        const [row] = await f.wire();
        assert.equal(row.versionId, f.item.versionId, 'an absent optional fingerprint does not invalidate the version');
        assert.equal(Object.hasOwn(row, 'versionHash'), false, String(JSON.stringify(fingerprint)));
      }
    });
  }
});

test('ordinary items and unauthorized archive readers cannot publish frozen version identities or hashes', async () => {
  const f = frozenWireFixture('ui-synthetic-submission', 'a'.repeat(64), () => { throw Error('Archive access revoked'); });
  await assert.rejects(f.wire(), /Archive access revoked/);
  const [untrusted] = runtime.decorate('untrusted-item', { items: [f.item] });
  for (const field of ['versionId', 'versionHash', 'turnId', 'originalArtifactId', 'archivedReadOnly'])
    assert.equal(Object.hasOwn(untrusted, field), false, field);
  const cloned = { ...f.item, turnId: 'legacy-archive:forged' };
  const [ordinary] = runtime.decorate('ordinary-item', { items: [cloned] });
  for (const field of ['versionId', 'versionHash', 'turnId', 'originalArtifactId', 'archivedReadOnly'])
    assert.equal(Object.hasOwn(ordinary, field), false, field);
});

test('legacy frozen aliases require a matching regular file receipt on the archive volume', t => {
  const { index } = require('../main/conversation/frozen-file-index.cjs');
  const { stamp } = require('../main/conversation/runtime-artifacts.cjs');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-frozen-index-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  fs.mkdirSync(first); fs.mkdirSync(second);
  const relative = 'Assets/Style Sheet.css', alias = relative.toUpperCase();
  function receipt(dir, body) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, body);
    return { root: dir, relative, stamp: stamp(fs.lstatSync(file, { bigint: true })) };
  }
  const old = receipt(first, 'old'), other = receipt(second, 'other');
  const insensitive = fs.existsSync(path.join(first, alias));
  const accepted = index([old]);
  assert.equal(accepted.get(relative), old);
  assert.equal(accepted.get(alias), insensitive ? old : undefined);
  fs.symlinkSync(path.join(first, 'Assets'), path.join(first, 'Linked'), 'junction');
  assert.equal(accepted.get('Linked/Style Sheet.css'), undefined);
  assert.equal(accepted.get('../first/' + relative), undefined);
  // An explicit empty list is a source-volume decision, even if the archive
  // now resides on a volume where more spellings resolve to the same file.
  assert.equal(index([{ ...old, aliases: [] }]).get(alias), undefined);
  assert.equal(index([old, other]).get(alias), undefined);
  fs.linkSync(path.join(first, relative), path.join(first, 'hard.css'));
  assert.equal(accepted.get('hard.css'), undefined);
  fs.unlinkSync(path.join(first, 'hard.css'));
  fs.unlinkSync(path.join(first, relative));
  fs.writeFileSync(path.join(first, relative), 'replaced asset');
  assert.equal(accepted.get(alias), undefined);
});
