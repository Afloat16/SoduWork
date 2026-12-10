'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {gunzipSync} = require('node:zlib');
const {createStaticHandler} = require('./web-static.cjs');

async function fixture(t) {
  const base = path.resolve(__dirname, '../build');
  fs.mkdirSync(base, {recursive:true});
  const root = fs.mkdtempSync(path.join(base, 'static-transfer-test-'));
  const directory = path.join(root, 'mobile-preview');
  fs.mkdirSync(directory);
  const bytes = Buffer.from('const text = "中文加载资源";\n'.repeat(3000));
  fs.writeFileSync(path.join(directory, 'main.dart.js'), bytes);
  fs.writeFileSync(path.join(directory, 'index.html'), '<html>loader</html>');
  const server = http.createServer(createStaticHandler(root));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.ok(root.startsWith(base + path.sep));
    fs.rmSync(root, {recursive:true, force:true});
  });
  const request = (route = 'main.dart.js', headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({host:'127.0.0.1', port:server.address().port,
      path:'/mobile-preview/' + route, headers, method}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks)}));
      res.on('error', reject);
    });
    req.on('error', reject); req.end();
  });
  return {request, directory, bytes};
}

test('LAN assets compress losslessly and retain browser MIME and encoded length', async t => {
  const {request, bytes, directory} = await fixture(t);
  for (const name of ['main.dart.js', 'renderer.wasm', 'font.ttf']) {
    fs.writeFileSync(path.join(directory, name), bytes);
    const responses = await Promise.all(Array.from({length:4}, () => request(name, {'Accept-Encoding':'gzip, deflate'})));
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(response.headers['content-encoding'], 'gzip');
      assert.equal(Number(response.headers['content-length']), response.body.length);
      assert.ok(response.body.length < bytes.length / 4);
      assert.deepEqual(gunzipSync(response.body), bytes);
      assert.equal(response.headers.vary, 'Accept-Encoding');
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
    }
  }
  assert.equal((await request('renderer.wasm')).headers['content-type'], 'application/wasm');
});

test('gzip negotiation respects explicit refusal and identity clients', async t => {
  const {request, bytes} = await fixture(t);
  for (const encoding of ['', 'identity', 'gzip;q=0, *;q=1', 'br', 'gzip;q=invalid']) {
    const response = await request('main.dart.js', {'Accept-Encoding':encoding});
    assert.equal(response.headers['content-encoding'], undefined);
    assert.deepEqual(response.body, bytes);
  }
  for (const encoding of ['GZIP', 'deflate, gzip;q=0.5', '*;q=1']) {
    assert.equal((await request('main.dart.js', {'Accept-Encoding':encoding})).headers['content-encoding'], 'gzip');
  }
});

test('repeat navigation validates assets without retransmission; changed bytes invalidate old ETag', async t => {
  const {request, directory} = await fixture(t);
  const first = await request();
  assert.equal(first.headers['cache-control'], 'private, no-cache');
  for (const etag of [first.headers.etag, first.headers.etag.slice(2), '"other", ' + first.headers.etag, '*']) {
    const cached = await request('main.dart.js', {'If-None-Match':etag, 'Accept-Encoding':'gzip'});
    assert.equal(cached.status, 304);
    assert.equal(cached.body.length, 0);
    assert.equal(cached.headers.etag, first.headers.etag);
  }
  const updated = Buffer.from('new candidate contents');
  fs.writeFileSync(path.join(directory, 'main.dart.js'), updated);
  const next = await request('main.dart.js', {'If-None-Match':first.headers.etag});
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.etag, first.headers.etag);
  assert.deepEqual(next.body, updated);
});

test('HTML entry always refreshes and HEAD advertises the selected representation without a body', async t => {
  const {request} = await fixture(t);
  const entry = await request('');
  assert.equal(entry.headers['cache-control'], 'no-store');
  assert.equal((await request('', {'If-None-Match':entry.headers.etag})).status, 200);
  const get = await request('main.dart.js', {'Accept-Encoding':'gzip'});
  const head = await request('main.dart.js', {'Accept-Encoding':'gzip'}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-length'], get.headers['content-length']);
  assert.equal(head.headers['content-encoding'], 'gzip');
});

test('only exact per-file renderer code hashes permit private reuse across conversations', async t => {
  const {versionConversationAssets} = require('./build-shared-conversation.cjs');
  const {request, directory} = await fixture(t);
  const shared = path.join(directory, 'shared-conversation');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'entry.js'), 'const version = 1;');
  fs.writeFileSync(path.join(shared, 'editor.css'), 'body { margin: 0; }');
  const template = '<link href="editor.css?v=fafe"><script src="entry.js?v=fafe"></script>';
  const html = versionConversationAssets(template, shared);
  const urls = [...html.matchAll(/"([^"]+)"/g)].map(match => match[1]);
  for (const url of urls) {
    const reply = await request('shared-conversation/' + url);
    assert.equal(reply.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(reply.headers.etag, 'W/"' + new URLSearchParams(url.split('?')[1]).get('v') + '"');
  }
  fs.writeFileSync(path.join(shared, 'entry.js'), 'const version = 2;');
  assert.equal((await request('shared-conversation/' + urls[1])).headers['cache-control'], 'private, no-cache');
  const next = versionConversationAssets(template, shared);
  assert.ok(next.includes(urls[0]));
  assert.ok(!next.includes(urls[1]));
  fs.writeFileSync(path.join(directory, 'editor.css'), 'body { margin: 0; }');
  assert.equal((await request(urls[0])).headers['cache-control'], 'private, no-cache');
});

test('binary images stay intact and missing, malformed, traversal and write requests remain rejected', async t => {
  const {request, directory} = await fixture(t);
  const image = Buffer.alloc(2048, 123);
  fs.writeFileSync(path.join(directory, 'icon.png'), image);
  const response = await request('icon.png', {'Accept-Encoding':'gzip'});
  assert.equal(response.headers['content-encoding'], undefined);
  assert.deepEqual(response.body, image);
  assert.equal((await request('missing.js')).status, 404);
  assert.equal((await request('%GG')).status, 400);
  assert.equal((await request('..%2f..%2fsecret')).status, 403);
  assert.equal((await request('main.dart.js', {}, 'POST')).status, 405);
});
