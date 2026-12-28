'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { Readable, PassThrough } = require('node:stream');
const { validateSource, download } = require('./desktop-plugins/dsh-market-source.cjs');

const source = 'https://market.invalid/catalog.json';
const json = Buffer.from('{"format":1,"title":"目录","plugins":[]}');

function mockTransport(t, reply) {
  return t.mock.method(https, 'request', (url, options, receive) => {
    const request = new EventEmitter();
    request.setTimeout = (ms, timeout) => { request.idle = ms; request.timeout = timeout; };
    request.destroy = error => request.emit('error', error);
    request.end = () => reply({ url, request, options, receive });
    return request;
  });
}

function response(body, headers = {}, statusCode = 200) {
  return Object.assign(Readable.from([body]), { statusCode, headers });
}

test('market source accepts only HTTPS DNS names on the default TLS port', () => {
  assert.equal(validateSource('https://MaRkEt.invalid:443/./catalog.json'), source);
  for (const bad of [null, 12, 'file:///index.json', 'http://market.invalid/', 'https://user@market.invalid/',
    'https://u:p@market.invalid/', 'https://@market.invalid/', 'https://market.invalid:8080/',
    'https://127.0.0.1/', 'https://0x7f000001/', 'https://2130706433/', 'https://[::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://localhost/', 'https://a.local/', 'https://a.localhost/',
    'https://metadata.google.internal/', 'https://host/', source + '#hash', source + '\r\nX: 1',
    'https:///market.invalid/', 'https://market.invalid./', source + 'a'.repeat(4096)]) {
    assert.throws(() => validateSource(bad), { code: 'DSH_MARKET_INVALID_SOURCE' });
  }
});

test('DNS answers are validated together and passed to the TLS socket without resolving twice', async t => {
  const records = ['8.8.8.8', '2606:4700:4700::1111'].map(address => ({ address, family: net.isIP(address) }));
  const lookup = t.mock.method(dns, 'lookup', (host, opts, done) => {
    assert.equal(host, 'market.invalid');
    assert.equal(opts.all, true);
    done(null, records);
  });
  mockTransport(t, ({ url, request, options, receive }) => {
    assert.equal(url, source);
    assert.equal(options.method, 'GET');
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(request.idle, 30000);
    options.lookup('market.invalid', { all: true }, (error, answers) => {
      if (error) return request.destroy(error);
      assert.deepEqual(answers, records);
      receive(response(json));
    });
  });
  assert.deepEqual(await download(source), json);
  assert.equal(lookup.mock.callCount(), 1);
  for (const address of ['127.0.0.2', '169.254.169.254', '10.0.0.2', '100.64.0.1', '172.16.0.1',
    '192.168.0.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '::1', 'fe80::1', 'fc00::2',
    '::ffff:192.168.0.1', '2001:db8::1', '2002:c0a8:1::1', '3fff::2', '64:ff9b::a00:1']) {
    records.push({ address, family: net.isIP(address) });
    await assert.rejects(download(source), { code: 'DSH_MARKET_DOWNLOAD_FAILED' });
    records.pop();
  }
});

test('downloads identity, gzip and brotli JSON without following a redirect or trusting an encoding chain', async t => {
  let next;
  const transport = mockTransport(t, ({ receive }) => receive(next));
  for (const [encoding, body] of [['identity', json], ['gzip', zlib.gzipSync(json)], ['br', zlib.brotliCompressSync(json)]]) {
    next = response(body, { 'content-encoding': encoding, 'content-length': String(body.length) });
    assert.deepEqual(await download(source), json);
  }
  next = response(json, { location: 'https://localhost/' }, 302);
  await assert.rejects(download(source), { code: 'DSH_MARKET_HTTP_ERROR' });
  assert.equal(transport.mock.callCount(), 4);
  assert.equal(next.destroyed, true);
  next = response(json, { 'content-encoding': 'gzip, br' });
  await assert.rejects(download(source), { code: 'DSH_MARKET_ENCODING' });
  next = response(json, { 'content-encoding': 'gzip' });
  await assert.rejects(download(source), { code: 'DSH_MARKET_DOWNLOAD_FAILED' });
});

test('rejects oversized content-length and bounds decompressed bytes without a length', async t => {
  let next = response(json, { 'content-length': String(64 * 1024 * 1024 + 1) });
  mockTransport(t, ({ receive }) => receive(next));
  await assert.rejects(download(source), { code: 'DSH_MARKET_TOO_LARGE' });
  const member = zlib.gzipSync(Buffer.alloc(1024 * 1024));
  next = response(Buffer.concat(Array(65).fill(member)), { 'content-encoding': 'gzip' });
  await assert.rejects(download(source), { code: 'DSH_MARKET_TOO_LARGE' });
});

test('abort stops an open response and the idle deadline rejects a stalled connection', async t => {
  const controller = new AbortController();
  const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
  const transport = mockTransport(t, ({ request, receive }) => {
    if (controller.signal.aborted) return request.timeout();
    receive(stream);
    setImmediate(() => controller.abort());
  });
  await assert.rejects(download(source, AbortSignal.abort()), { code: 'DSH_MARKET_ABORTED' });
  assert.equal(transport.mock.callCount(), 0);
  await assert.rejects(download(source, controller.signal), { code: 'DSH_MARKET_ABORTED' });
  assert.equal(stream.destroyed, true);
  await assert.rejects(download(source), { code: 'DSH_MARKET_TIMEOUT' });
});
