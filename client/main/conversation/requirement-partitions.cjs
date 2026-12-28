'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const access = require('./history-access');
const runtime = require('../platform-connections/runtime.cjs');
const { assertNoLinks } = require('../plugin-resources');
const snapshots = require('./metadata-snapshot.cjs');

const prefix = 'rq-ordinary-';
const MAX_BYTES = 4096;
const directories = new Map();
function catalog(app) {
  const root = app.getPath('userData'), directory = path.join(root, 'requirement-chat-partitions');
  try {
    assertNoLinks(root, directory);
    const stat = fs.statSync(directory, { bigint: true }), stamp = [stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
    const cached = directories.get(directory);
    if (cached?.stamp === stamp) return cached.keys;
    const keys = new Set(fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0, -5)));
    directories.set(directory, { stamp, keys }); return keys;
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw error;
  }
}
function hash(id) { return crypto.createHash('sha256').update(id).digest('hex'); }
function location(app, key) {
  return path.join(app.getPath('userData'), 'requirement-chat-partitions', key + '.json');
}
function parse(bytes, key) {
  const row = JSON.parse(bytes);
  if (row.version !== 1 || typeof row.logicalId !== 'string' || hash(row.logicalId) !== key ||
      row.ordinaryId !== prefix + key || typeof row.hub !== 'string' || !/^[a-f0-9]{32}$/.test(row.owner)) throw Error();
  return row;
}
function read(app, id) {
  if (typeof id !== 'string' || !id || !app?.getPath) return null;
  const match = /^rq-ordinary-([a-f0-9]{64})$/.exec(id);
  const key = match ? match[1] : hash(id);
  try {
    const file = location(app, key);
    return parse(snapshots.read(app.getPath('userData'), file, { maxBytes: MAX_BYTES }).bytes, key);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('需求会话分段记录无法读取，请检查本地存储。');
  }
}
function persist(app, row) {
  const file = location(app, hash(row.logicalId)), temp = file + '.' + crypto.randomUUID() + '.tmp';
  assertNoLinks(app.getPath('userData'), file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
    const saved = read(app, row.logicalId);
    if (saved && (saved.owner !== row.owner || saved.hub !== row.hub)) throw Error('需求会话归属已变化');
    if (!saved) require('../verified-file-replace.cjs').replaceFileSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
function forOwner(part, actor) {
  return Boolean(actor?.owner && part.hub === actor.identity?.hub && (part.owner === actor.owner || runtime.scopeMatches(part.owner, actor.identity, actor.candidates)));
}
// Old releases created a stripped ordinary copy before binding a requirement.
// Only a branch on which someone actually continued chatting is independent history.
function matches(part, id) {
  if (id.startsWith('rq-view-')) return false;
  if (id.startsWith(prefix)) return part?.ordinaryId === id && part.ordinaryActive === true;
  return !part || id === part.logicalId;
}
function assertVisible(app, id) {
  if (typeof id !== 'string' || !matches(read(app, id), id)) throw Error('需求会话分段不可用，请重新打开原会话');
}
// A device history read needs only the lifecycle of legacy backing branches.
// Normal conversations, including requirements, need no sidecar lookup.
function visibleDeviceBranch(app, id) {
  if (id.startsWith('rq-view-')) return false;
  if (!id.startsWith(prefix)) return true;
  try { return matches(read(app, id), id); } catch { return false; }
}
function filter(app, entries) {
  const records = entries && new Map(entries.filter(entry => entry.name === 'requirement-chat-partitions')
    .map(entry => [entry.file.slice(0, -5), entry.bytes]));
  const keys = records || catalog(app);
  return row => {
    const id = row?.id;
    if (typeof id !== 'string') return true;
    if (id.startsWith('rq-view-')) return false;
    const backing = id.startsWith(prefix);
    if (!keys.size) return !backing;
    const key = backing ? id.slice(prefix.length) : hash(id);
    if (!keys.has(key)) return !backing;
    try { return matches(records ? parse(records.get(key), key) : read(app, id), id); }
    catch (_) { return false; }
  };
}
function visibleRows(app, rows) { return (rows || []).filter(filter(app)); }

async function ensure({ app, handle, identity, assertCurrent }) {
  const id = handle?.sessionId;
  if (id?.startsWith(prefix)) throw Error('请从需求入口打开账号的执行段');
  if (!id || handle.localReplica) return;
  const row = handle.historyRow?.();
  if (!row || row.id !== id || row.cloud || row.cached || row.accountConversation || row.accountProjection ||
      row.remoteProjection || row.source || row.deviceTransferId || handle.snapshot?.()?.cloudHandoff) return;
  const previous = read(app, id);
  if (previous) {
    if (!forOwner(previous, access.actor(app, identity))) throw Error('请切回获取这项需求的账号与服务。');
    return;
  }
  await assertCurrent();
  persist(app, { version: 1, logicalId: id, ordinaryId: prefix + hash(id), owner: runtime.scope(identity), hub: identity.hub });
}
module.exports = { read, ensure, assertVisible, filter, visibleRows, visibleDeviceBranch, MAX_BYTES };
