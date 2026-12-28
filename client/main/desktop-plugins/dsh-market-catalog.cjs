'use strict';

// One disk snapshot per desktop account. Only the worker reads the full
// source; a failed refresh leaves the last validated snapshot untouched.
const fs = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const limit = 64 * 1024 * 1024;
const stale = () => Object.assign(Error('请刷新扩展索引后重新选择版本'), { code: 'DSH_INDEX_STALE' });
function catalog({ root, home, download = require('./dsh-market-source.cjs').download,
  createIndex = require('./dsh-market-index.cjs').createIndex }) {
  const file = path.join(home, 'market.snapshot');
  let current;

  async function parse(source, body) {
    if (!body.length || body.length > limit) throw stale();
    const revision = createHash('sha256').update(source).update('\n').update(body).digest('hex');
    const index = await createIndex({ root, source, data: JSON.parse(body.toString('utf8')) });
    return { source, revision, index };
  }

  async function header() {
    const fd = await fs.open(file, 'r').catch(err => { if (err.code !== 'ENOENT') throw err; });
    if (!fd) return {};
    try {
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await fd.read(buf);
      const end = buf.indexOf(10);
      if (end < 1 || end >= bytesRead) return {};
      const { source, revision } = JSON.parse(buf.toString('utf8', 0, end));
      if (typeof source !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) return {};
      return { source, revision };
    } catch { return {}; }
    finally { await fd.close(); }
  }

  async function load() {
    if (current) return current;
    if ((await fs.stat(file).catch(() => null))?.size > limit + 8192) throw stale();
    const { source, revision } = await header();
    if (!source) throw stale();
    const blob = await fs.readFile(file);
    const next = await parse(source, blob.subarray(blob.indexOf(10) + 1));
    if (revision !== next.revision) throw stale();
    current = next;
    return current;
  }

  async function search(options) {
    const { index, source, revision } = await load();
    return { ...index.search(options), source, revision };
  }

  async function refresh(options, signal) {
    const { source } = options;
    const body = await download(source, signal);
    const next = await parse(source, body);
    const metadata = Buffer.from(JSON.stringify({ source, revision: next.revision }) + '\n');
    if (metadata.length > 8192) throw stale();
    signal.throwIfAborted();
    const temp = file + '.' + randomUUID();
    try {
      await fs.writeFile(temp, metadata, { mode: 0o600, flag: 'wx' });
      await fs.appendFile(temp, body, { signal });
      signal.throwIfAborted();
      await fs.rename(temp, file);
      current = next;
    } finally { await fs.unlink(temp).catch(() => {}); }
    return search(options);
  }

  async function resolve({ name, version, revision }) {
    const snapshot = await load();
    if (revision !== snapshot.revision) throw stale();
    return snapshot.index.resolve(name, version);
  }
  async function marketPage(options) {
    const { revision, index } = await load();
    if (options.revision !== revision) throw stale();
    return index.marketPage(options);
  }
  return { refresh, search, resolve, header, marketPage };
}
module.exports = { catalog };
