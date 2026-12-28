'use strict';

// Historical account directory only. Old JSON, checkpoints and queued payloads
// are left untouched, even when they share the same database file.
const fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
function create(file, { persistent = false } = {}) {
  const target = path.resolve(file) + '.sqlite';
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  let connection;
  function access(fn) {
    const db = connection || new DatabaseSync(target);
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    if (persistent) connection = db;
    try { return fn(db); } finally { if (!persistent) db.close(); }
  }
  function transaction(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  access(db => {
    db.exec('PRAGMA journal_mode=WAL;');
    if (db.prepare('PRAGMA user_version').get().user_version > 1) throw Error('Unsupported conversation directory version');
    transaction(db, () => {
      db.exec('CREATE TABLE IF NOT EXISTS directory(scope TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(scope,id));' +
        'CREATE TABLE IF NOT EXISTS cursors(scope TEXT PRIMARY KEY,value INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);');
      if (!db.prepare("SELECT 1 FROM metadata WHERE key='lifecycle-tombstones'").get()) {
        // Previous clients discarded deleted directory rows but advanced the
        // cursor past them. Reconcile once from the beginning to recover those
        // ownership-scoped tombstones without touching checkpoints or uploads.
        db.exec('DELETE FROM cursors;');
        db.prepare("INSERT INTO metadata VALUES('lifecycle-tombstones','done')").run();
      }
      db.exec('PRAGMA user_version=1;');
    });
  });
  return {
    directory: scope => access(db => ({ cursor: db.prepare('SELECT value FROM cursors WHERE scope=?').get(scope)?.value || 0,
      items: db.prepare('SELECT value FROM directory WHERE scope=?').all(scope).map(row => JSON.parse(row.value)) })),
    saveDirectory: (scope, items, cursor) => access(db => transaction(db, () => {
      // A directory page shares these statements across all of its rows.
      const previousRow = db.prepare('SELECT value FROM directory WHERE scope=? AND id=?');
      const saveRow = db.prepare('INSERT OR REPLACE INTO directory VALUES(?,?,?)');
      for (const item of items) {
        if (!item?.id) continue;
        const previous = previousRow.get(scope, item.id);
        if (previous && Number(JSON.parse(previous.value).revision || 0) > Number(item.revision || 0)) continue;
        // Retain deletion tombstones so a native transcript cannot reappear
        // after restart while the directory cursor already passed its deletion.
        saveRow.run(scope, item.id, JSON.stringify(item));
      }
      // A single lifecycle receipt is not a complete directory page. Advancing
      // its cursor would skip unrelated conversations changed before that row.
      if (Number.isSafeInteger(cursor) && cursor >= 0) db.prepare(
        'INSERT INTO cursors VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET value=MAX(value,excluded.value)').run(scope, cursor);
    })),
    close() { connection?.close(); connection = null; },
  };
}
function createWorker(file, options = {}) {
  const { Worker } = require('node:worker_threads');
  const worker = new Worker(path.join(__dirname, 'account-sync-worker.cjs'), { workerData: { file, options } });
  let serial = 0, failure;
  const pending = new Map();
  worker.on('message', reply => {
    const request = pending.get(reply.id); if (!request) return;
    pending.delete(reply.id);
    reply.error ? request.reject(Error(reply.error)) : request.resolve(reply.value);
    if (!pending.size) worker.unref();
  });
  const fail = error => { failure = error; for (const request of pending.values()) request.reject(error); pending.clear(); };
  worker.on('error', fail); worker.on('exit', code => fail(Error('Conversation directory worker exited: ' + code)));
  function call(method, ...args) {
    if (failure) return Promise.reject(failure);
    worker.ref();
    return new Promise((resolve, reject) => {
      const id = ++serial; pending.set(id, { resolve, reject });
      try { worker.postMessage({ id, method, args }); }
      catch (error) { pending.delete(id); if (!pending.size) worker.unref(); reject(error); }
    });
  }
  worker.unref();
  const api = Object.fromEntries(['directory', 'saveDirectory'].map(method => [method, (...args) => call(method, ...args)]));
  api.close = async () => { try { await call('close'); } finally { await worker.terminate(); } };
  return api;
}
module.exports = { create, createWorker };
