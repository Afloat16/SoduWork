'use strict';

const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const { Readable } = require('node:stream');

const MAX_BYTES = 512 * 1024 * 1024;
const MEDIA_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/flac', 'audio/aac',
  'video/mp4', 'video/ogg', 'video/webm', 'video/quicktime', 'font/woff', 'font/woff2',
]);
const reserved = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(address, prefix, 'ipv4');
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])
  reserved.addSubnet(address, prefix, 'ipv6');

function publicLookup(host, options, callback) {
  // Return the checked records to the connecting socket. No second resolution
  // takes place between address validation and the HTTPS handshake.
  dns.lookup(host, { all: true, family: options.family || 0 }, (error, rows) => {
    if (error) return callback(error);
    if (!rows.length || !rows.every(({ address, family }) => family === 4
      ? !reserved.check(address, 'ipv4')
      : family === 6 && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')))
      return callback(Error('媒体域名必须解析到公共地址'));
    if (options.all) return callback(null, rows);
    callback(null, rows[0].address, rows[0].family);
  });
}

function policy(urls = []) {
  const origins = [...new Set(urls.map(raw => new URL(raw).origin))].join(' ');
  const local = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'";
  if (!origins) return local;
  return local + ['img-src', 'media-src', 'font-src'].map(directive => "; " + directive + " 'self' data: blob: " + origins).join('');
}

async function serve(request, allowedUrls, localOrigin, assertCurrent, transport = https.request) {
  if (!['GET', 'HEAD'].includes(request.method) || !allowedUrls.includes(request.url))
    return new Response(null, { status: 403 });
  const headers = { 'Accept-Encoding': 'identity' };
  const range = request.headers?.get('range');
  if (range) {
    if (!/^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range)) return new Response(null, { status: 416 });
    headers.Range = range;
  }
  const deadline = AbortSignal.timeout(10 * 60 * 1000);
  const signal = request.signal ? AbortSignal.any([deadline, request.signal]) : deadline;
  const upstream = await new Promise((resolve, reject) => {
    const req = transport(request.url, { method: request.method, headers, agent: false, lookup: publicLookup,
      signal }, resolve);
    req.setTimeout(30000, () => req.destroy(Error('公共媒体读取超时')));
    req.once('error', reject);
    req.end();
  });
  try {
    assertCurrent();
    const type = String(upstream.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const length = upstream.headers['content-length'];
    if (![200, 206].includes(upstream.statusCode) || !MEDIA_TYPES.has(type) ||
        (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) ||
        (upstream.headers['content-encoding'] && upstream.headers['content-encoding'] !== 'identity')) {
      upstream.destroy();
      return new Response(null, { status: 502 });
    }
    const out = new Headers({ 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Access-Control-Allow-Origin': localOrigin });
    for (const key of ['content-length', 'content-range', 'accept-ranges'])
      if (upstream.headers[key] !== undefined) out.set(key, upstream.headers[key]);
    if (request.method === 'HEAD') {
      upstream.destroy();
      return new Response(null, { status: upstream.statusCode, headers: out });
    }
    let count = 0;
    const stream = Readable.from((async function* () {
      try {
        for await (const chunk of upstream) {
          assertCurrent();
          count += chunk.length;
          if (count > MAX_BYTES) throw Error('公共媒体响应过大');
          yield chunk;
        }
      } finally { upstream.destroy(); }
    })());
    stream.once('close', () => upstream.destroy());
    return new Response(Readable.toWeb(stream), { status: upstream.statusCode, headers: out });
  } catch (error) { upstream.destroy(); throw error; }
}
module.exports = { policy, serve, publicLookup };
