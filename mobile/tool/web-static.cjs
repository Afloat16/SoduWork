'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const gzip = require('node:util').promisify(require('node:zlib').gzip);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf' };

// Plain HTTP LAN browsers support gzip; do not depend on HTTPS-only Brotli.
function acceptsGzip(value = '') {
  const encodings = new Map(value.toLowerCase().split(',').map(part => {
    const [name, ...parameters] = part.trim().split(';');
    const quality = parameters.map(item => item.trim()).find(item => item.startsWith('q='));
    return [name, quality === undefined ? 1 : Number(quality.slice(2))];
  }));
  return (encodings.get('gzip') ?? encodings.get('*') ?? 0) > 0;
}

function createStaticHandler(publicRoot) {
  const root = path.resolve(publicRoot);
  // Cache build assets only, never API replies. Bound memory and coalesce reads
  // so several phones cannot repeatedly compress the same large font/WASM.
  const cache = new Map();
  const pending = new Map();
  const limit = 64 * 1024 * 1024;
  let cacheBytes = 0;
  async function asset(target, stat) {
    const signature = [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(':');
    const existing = cache.get(target);
    if (existing?.signature === signature) {
      cache.delete(target); cache.set(target, existing);
      return existing;
    }
    if (existing) { cacheBytes -= existing.cost; cache.delete(target); }
    const key = target + ':' + signature;
    if (pending.has(key)) return pending.get(key);
    const loading = (async () => {
      const bytes = await fs.promises.readFile(target);
      const compressible = /\.(?:html|js|css|json|wasm|svg|ttf|otf|txt)$/i.test(target);
      const encoded = compressible && bytes.length >= 1024 ? await gzip(bytes) : null;
      const compressed = encoded && encoded.length < bytes.length ? encoded : null;
      const entry = {signature, bytes, compressed, cost: bytes.length + (compressed?.length || 0),
        etag: 'W/"' + createHash('sha256').update(bytes).digest('hex') + '"'};
      if (entry.cost <= limit) {
        // Another version may have finished while this read was in flight.
        const previous = cache.get(target);
        if (previous) { cacheBytes -= previous.cost; cache.delete(target); }
        while (cacheBytes + entry.cost > limit || cache.size >= 128) {
          const oldest = cache.keys().next().value;
          cacheBytes -= cache.get(oldest).cost; cache.delete(oldest);
        }
        cache.set(target, entry); cacheBytes += entry.cost;
      }
      return entry;
    })();
    pending.set(key, loading);
    try { return await loading; } finally { pending.delete(key); }
  }
  return async (request, response) => {
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    let url, pathname;
    try {
      url = new URL(request.url, 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
    }
    catch { response.writeHead(400).end(); return; }
    if (pathname === '/' || pathname === '/mobile-preview') {
      response.writeHead(302, { Location: '/mobile-preview/' }).end(); return;
    }
    if (!pathname.startsWith('/mobile-preview/')) { response.writeHead(404).end(); return; }
    const target = path.resolve(root, '.' + pathname + (pathname.endsWith('/') ? 'index.html' : ''));
    if (!target.startsWith(root + path.sep)) { response.writeHead(403).end(); return; }
    try {
      const stat = await fs.promises.stat(target);
      if (!stat.isFile()) { response.writeHead(404).end(); return; }
      const entry = await asset(target, stat);
      if (response.destroyed) return;
      const html = path.extname(target) === '.html';
      const immutable = pathname.startsWith('/mobile-preview/shared-conversation/') &&
        /\.(?:css|js)$/.test(target) &&
        entry.etag === 'W/"' + url.searchParams.get('v') + '"';
      const headers = {'Content-Type': types[path.extname(target)] || 'application/octet-stream',
        // Only exact, content-addressed public renderer code can skip revalidation.
        'Cache-Control': html ? 'no-store' : immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache',
        'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding', ETag: entry.etag};
      const matches = String(request.headers['if-none-match'] || '').split(',')
        .map(item => item.trim()).some(item => item === '*' || item.replace(/^W\//, '') === entry.etag.slice(2));
      if (!html && matches) { response.writeHead(304, headers).end(); return; }
      const compressed = entry.compressed && acceptsGzip(request.headers['accept-encoding']);
      const bytes = compressed ? entry.compressed : entry.bytes;
      if (compressed) headers['Content-Encoding'] = 'gzip';
      headers['Content-Length'] = bytes.length;
      response.writeHead(200, headers);
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch { if (!response.destroyed) response.writeHead(404).end(); }
  };
}

function latestCandidate(base, entryTarget) {
  const name = fs.readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^\d{8}T\d{9}Z-[a-f0-9]{6}$/.test(entry.name))
    .map(entry => entry.name).filter(candidate => {
      try {
        const metadata = JSON.parse(fs.readFileSync(path.join(base, candidate, 'candidate.json'), 'utf8'));
        return (metadata.entryTarget || 'lib/main.dart') === entryTarget;
      } catch { return false; }
    }).sort().at(-1);
  if (!name) throw Error('No candidate for ' + entryTarget + '; build and stage first');
  return { name, publicRoot: path.join(base, name, 'public') };
}

module.exports = { createStaticHandler, latestCandidate };
