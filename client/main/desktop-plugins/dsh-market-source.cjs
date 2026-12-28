'use strict';

const https = require('node:https');
const net = require('node:net');
const { Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');
const { publicLookup } = require('../package-media-request.cjs');

const MAX_BYTES = 64 * 1024 * 1024;
const IDLE_MS = 30_000;
const DEADLINE_MS = 180_000;

function failure(code) {
  return Object.assign(Error(code), { code });
}

function validateSource(input) {
  const invalid = () => failure('DSH_MARKET_INVALID_SOURCE');
  if (typeof input !== 'string' || input.length > 4096 || !/^https:\/\/[^/?#]/i.test(input) ||
      /[\0-\x20\x7f\\#]/.test(input) || /^https:\/\/[^/?]*@/i.test(input)) throw invalid();
  let url;
  try { url = new URL(input); } catch { throw invalid(); }
  // Literal IPs bypass Node's lookup callback. Require a DNS name and the
  // default TLS port; all returned A and AAAA records are checked at connect.
  const host = url.hostname;
  if (url.href.length > 4096 || url.protocol !== 'https:' || url.port || url.username || url.password ||
      net.isIP(host) || host.length > 253 || !host.includes('.') ||
      /\.(?:localhost|local|internal|lan|home|home\.arpa|onion)$/i.test(host) ||
      !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) throw invalid();
  return url.href;
}

function byteLimit() {
  let count = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      count += chunk.length;
      if (count > MAX_BYTES) done(failure('DSH_MARKET_TOO_LARGE'));
      else done(null, chunk);
    },
  });
}

async function download(source, signal) {
  const url = validateSource(source);
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response, timedOut = false;
  try {
    active.throwIfAborted();
    response = await new Promise((resolve, reject) => {
      // No redirected requests, inherited cookies or pooled sockets. The
      // checked records are used directly for the original TLS hostname.
      const request = https.request(url, {
        method: 'GET', signal: active, lookup: publicLookup, agent: false, rejectUnauthorized: true,
        headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip, br' },
      }, resolve);
      request.once('error', reject);
      request.setTimeout(IDLE_MS, () => {
        timedOut = true;
        request.destroy(failure('DSH_MARKET_TIMEOUT'));
      });
      request.end();
    });
    if (response.statusCode !== 200) throw failure('DSH_MARKET_HTTP_ERROR');
    const length = response.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) {
      throw failure('DSH_MARKET_TOO_LARGE');
    }
    const encoding = (response.headers['content-encoding'] || 'identity').toLowerCase().trim();
    const stages = [response, byteLimit()];
    if (encoding === 'gzip') stages.push(zlib.createGunzip(), byteLimit());
    else if (encoding === 'br') stages.push(zlib.createBrotliDecompress(), byteLimit());
    else if (encoding !== 'identity') throw failure('DSH_MARKET_ENCODING');
    const chunks = [];
    stages.push(new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } }));
    await pipeline(stages, { signal: active });
    return Buffer.concat(chunks);
  } catch (error) {
    if (signal?.aborted) throw failure('DSH_MARKET_ABORTED');
    if (timedOut || deadline.aborted) throw failure('DSH_MARKET_TIMEOUT');
    if (error.code?.startsWith('DSH_MARKET_')) throw error;
    throw failure('DSH_MARKET_DOWNLOAD_FAILED');
  } finally {
    response?.destroy();
  }
}

module.exports = { validateSource, download };
