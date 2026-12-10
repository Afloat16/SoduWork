'use strict';

// Historical routes supply enrollment IDs only. A route never grants access:
// the authenticated account must still reproduce the saved owner fingerprint.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { accountScopeKey } = require('../device-auth-request');
const runtime = require('../platform-connections/runtime.cjs');
const sessions = new WeakMap();
const deviceId = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/;

const snapshots = require('./metadata-snapshot.cjs');
let cachedDatabase;

function databaseState(root, file) {
  function version(suffix, bytes) {
    try {
      const { revision, stat } = snapshots.read(root, file + suffix, {
        prefix: true, maxBytes: bytes, maxFileBytes: Number.MAX_SAFE_INTEGER,
      });
      if (stat.nlink !== 1n) throw Error('Linked account directory');
      // Only the WAL-index headers describe transactions. Reader lock slots
      // outside them may change when this read-only connection closes.
      return [stat.dev, stat.ino, stat.size, suffix === '-shm' ? '' : stat.mtimeNs, revision].join(':');
    } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  }
  const main = version('', 100);
  if (!main) return null;
  const wal = version('-wal', 32), shm = version('-shm', 96);
  require('../plugin-resources').assertNoLinks(root, file + '-journal');
  if (fs.existsSync(file + '-journal') || Boolean(wal) !== Boolean(shm)) return null;
  return { stamp: [main, wal, shm].join('|'), wal: Boolean(wal) };
}

function directoryDevices(db, hub, account) {
  const prefix = JSON.stringify([hub, account]).slice(0, -1);
  const devices = new Set();
  const add = id => { if (typeof id === 'string' && deviceId.test(id)) devices.add(id); };
  for (const [table, column, length] of [['directory', 'scope', 3], ['checkpoints', 'key', 4]]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
    if (table === 'directory') {
      // A replacement registration can cache Hub rows uploaded by the old
      // device. Only source device IDs leave the indexed account range.
      const sources = db.prepare(`SELECT DISTINCT json_extract(CASE WHEN json_valid(value) THEN value END,'$.sourceClientId') AS id
        FROM directory WHERE scope>? AND scope<?`).iterate(prefix + ',', prefix + '-');
      for (const { id } of sources) add(id);
    }
    const route = db.prepare(`SELECT ${column} AS route FROM ${table} WHERE ${column}>? AND ${column}<? ORDER BY ${column} LIMIT 1`);
    // The three-element JSON tuple sorts after all four-element checkpoint
    // keys for that device. Seek directly to the next distinct registration.
    let start = prefix + ',';
    for (let result; (result = route.get(start, prefix + '-'));) {
      start = result.route;
      let parts;
      try { parts = JSON.parse(start); } catch (_) { continue; }
      if (!Array.isArray(parts) || parts.length !== length || parts[0] !== hub || parts[1] !== account ||
          typeof parts[2] !== 'string' || JSON.stringify(parts) !== start) continue;
      add(parts[2]);
      start = JSON.stringify(parts.slice(0, 3));
    }
  }
  return [...devices];
}

function readDevices(root, hub, account, withProof = false) {
  const proof = { backupDevice: '', backupRevision: '', routes: [], directoryStamp: '' };
  const result = () => withProof ? proof : [...new Set([proof.backupDevice, ...proof.routes].filter(Boolean))];
  try {
    const backup = snapshots.read(root, path.join(root, 'device-auth.json.bak'));
    const doc = JSON.parse(backup.bytes.toString('utf8'));
    const key = require('node:crypto').createHash('sha256').update(hub).digest('hex').slice(0, 24);
    const row = doc.v === 1 && doc.profiles?.[key];
    if (row?.hub === hub && typeof row.clientId === 'string' && deviceId.test(row.clientId)) {
      proof.backupDevice = row.clientId;
      proof.backupRevision = backup.revision;
    }
  } catch (_) { /* The backup is optional. */ }
  const file = path.join(root, 'account-conversations-sync', 'outbox.json.sqlite');
  let db;
  try {
    const state = databaseState(root, file);
    if (!state) return result();
    if (cachedDatabase?.file !== file || cachedDatabase.stamp !== state.stamp)
      cachedDatabase = { file, stamp: state.stamp, routes: new Map() };
    const key = JSON.stringify([hub, account]);
    let routes = cachedDatabase.routes.get(key);
    if (!routes) {
      // Immutable mode avoids creating sidecars for a checkpointed WAL database.
      db = new (require('node:sqlite').DatabaseSync)(pathToFileURL(file).href +
        (state.wal ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true });
      db.exec('PRAGMA trusted_schema=OFF; BEGIN');
      routes = directoryDevices(db, hub, account);
      if (databaseState(root, file)?.stamp !== state.stamp) return result();
      cachedDatabase.routes.set(key, routes);
    }
    proof.routes = routes;
    proof.directoryStamp = state.stamp;
  } catch (_) { /* Retry unavailable legacy storage on a later refresh. */ }
  finally { db?.close(); }
  return result();
}

async function prepare(app, captured, store, refresh = false) {
  if (!captured.authenticated || !captured.readScope || !store.legacyHistoryDevices) return;
  let current = sessions.get(app);
  if (current?.scope !== captured.readScope) {
    current = { scope: captured.readScope };
    sessions.set(app, current);
  }
  if (!current.pending && (refresh || !current.owners || current.stale)) {
    const hub = new URL(captured.identity.hub).origin;
    current.pending = Promise.resolve().then(() =>
      store.legacyHistoryDevices(app.getPath('userData'), hub, accountScopeKey(captured.identity), true)).then(proof => {
      const fingerprint = id => runtime.legacyScope(hub, id, captured.identity);
      const directory = new Set(proof.routes.map(fingerprint));
      const backup = proof.backupDevice && fingerprint(proof.backupDevice);
      const owners = new Set(directory);
      if (backup) owners.add(backup);
      current.proof = { backup, backupRevision: proof.backupRevision, directory, directoryStamp: proof.directoryStamp };
      current.stale = false;
      if (!current.owners || owners.size !== current.owners.size || [...owners].some(owner => !current.owners.has(owner)))
        current.owners = owners;
    }).catch(() => { current.owners = current.proof = undefined; }).finally(() => { current.pending = null; });
  }
  await current.pending;
}

function owners(app, captured) {
  const current = sessions.get(app);
  return captured.authenticated && current?.scope === captured.readScope ? current?.owners : undefined;
}

// Long-lived desktop previews release cached text synchronously. Verify the exact
// worker-observed sources without opening SQLite or enumerating registrations.
function verified(app, captured, required) {
  const known = owners(app, captured), current = sessions.get(app);
  if (!known || !required.length || required.some(owner => !known.has(owner))) return false;
  const proof = current.proof, root = app.getPath('userData');
  let backup = '', directory = false;
  if (proof.backup && required.includes(proof.backup)) {
    try {
      if (snapshots.read(root, path.join(root, 'device-auth.json.bak')).revision === proof.backupRevision)
        backup = proof.backup;
    } catch (_) { /* The backup may have been revoked. */ }
  }
  if (required.every(owner => owner === backup)) return true;
  if (required.every(owner => owner === backup || proof.directory.has(owner))) {
    try {
      const file = path.join(root, 'account-conversations-sync', 'outbox.json.sqlite');
      directory = databaseState(root, file)?.stamp === proof.directoryStamp;
    } catch (_) { /* Unverified routes cannot release a page. */ }
  }
  if (!directory) current.stale = true;
  return directory;
}

module.exports = { readDevices, prepare, owners, verified };
