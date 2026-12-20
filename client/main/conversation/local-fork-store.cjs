'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const fail = () => { throw Error('分支已变化或不可用，请重新打开。'); };
const digest = text => crypto.createHash('sha256').update(text).digest('hex');

function create(root) {
  const filename = path.join(root, 'local-chat-forks.sqlite');
  const marker = id => path.join(root, 'local-fork-bindings', digest(id));
  const marked = id => typeof id === 'string' && Boolean(id) && fs.existsSync(marker(id));
  let db, index;
  function facts(write = false) {
    if (!db && !write && !fs.existsSync(filename)) return null;
    if (!db) sql('SELECT 1');
    if (!index) index = require('./local-fork-facts.cjs').create(db);
    return index;
  }
  function sql(query) {
    if (!db) {
      const database = new (require('node:sqlite').DatabaseSync)(filename);
      try {
        database.exec(`PRAGMA secure_delete=ON;
          CREATE TABLE IF NOT EXISTS forks(
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT UNIQUE NOT NULL,
            source TEXT, checksum TEXT, draft TEXT DEFAULT '', version INTEGER DEFAULT 0,
            intent TEXT, child TEXT UNIQUE, updated INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS fork_list ON forks(owner,child,updated DESC);
          CREATE TABLE IF NOT EXISTS fork_labels(
            id TEXT PRIMARY KEY, family TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT,
            UNIQUE(family,ordinal));
          CREATE TRIGGER IF NOT EXISTS clear_fork_label AFTER UPDATE OF source ON forks
            WHEN NEW.source IS NULL BEGIN UPDATE fork_labels SET name=NULL WHERE id=NEW.id; END;
          CREATE TABLE IF NOT EXISTS cleared_forks(id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS fork_summaries(
            child TEXT PRIMARY KEY, owner TEXT NOT NULL, content TEXT, fingerprint TEXT, updated INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS fork_memory ON fork_summaries(owner,updated DESC);`);
        db = database;
      } catch (error) { database.close(); throw error; }
    }
    return db.prepare(query);
  }
  function decode(row) {
    if (!row?.source || row.checksum !== digest(row.source)) fail();
    const { id, draft, version, child } = row;
    const title = sql('SELECT name FROM fork_labels WHERE id=?').get(id)?.name;
    return { id, draft, version, child, ...JSON.parse(row.source), ...(title ? { title } : {}) };
  }
  function get(owner, id) {
    return decode(sql('SELECT * FROM forks WHERE owner=? AND id=?').get(owner, id));
  }
  function child(owner, sessionId) {
    // An unavailable branch database must not block unrelated conversations.
    if (!marked(sessionId)) return null;
    const row = sql('SELECT * FROM forks WHERE child=?').get(sessionId);
    if (!row) fail();
    if (row.owner !== owner) fail();
    return decode(row);
  }
  function confirm(owner, token, snapshot) {
    const source = JSON.stringify(snapshot);
    sql('BEGIN IMMEDIATE').run();
    try {
      const id = crypto.randomUUID();
      const created = sql(`INSERT INTO forks (id,owner,token,source,checksum,updated)
        VALUES(?,?,?,?,?,?) ON CONFLICT(token) DO NOTHING`)
        .run(id, owner, token, source, digest(source), Date.now()).changes;
      if (created && snapshot.baseTitle) {
        // Allocate once for the entire family, including unsent drafts in other windows.
        const family = digest(JSON.stringify([owner, snapshot.root, snapshot.baseTitle]));
        const ordinal = sql('SELECT COALESCE(MAX(ordinal),1)+1 AS n FROM fork_labels WHERE family=?').get(family).n;
        const suffix = ' (' + ordinal + ')';
        const title = Array.from(snapshot.baseTitle).slice(0, 120 - suffix.length).join('').trimEnd() + suffix;
        sql('INSERT INTO fork_labels VALUES(?,?,?,?)').run(id, family, ordinal, title);
      }
      const row = sql('SELECT * FROM forks WHERE owner=? AND token=?').get(owner, token);
      if (row?.source !== source) fail();
      const result = decode(row);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction !== false) db.exec('ROLLBACK');
      throw error;
    }
  }
  function edit(owner, id, version, draft) {
    if (typeof draft !== 'string' || Buffer.byteLength(draft) > 256 * 1024 ||
        !sql(`UPDATE forks SET draft=?,version=version+1,updated=?
          WHERE owner=? AND id=? AND version=? AND source IS NOT NULL AND intent IS NULL`)
          .run(draft, Date.now(), owner, id, version).changes) fail();
    return get(owner, id);
  }
  function reserve(owner, id, intent) {
    if (!intent || !sql(`UPDATE forks SET intent=? WHERE owner=? AND id=? AND source IS NOT NULL
      AND child IS NULL AND (intent IS NULL OR intent=?)`).run(intent, owner, id, intent).changes) fail();
    return get(owner, id);
  }
  function release(owner, id, intent) {
    sql('UPDATE forks SET intent=NULL WHERE owner=? AND id=? AND intent=? AND child IS NULL')
      .run(owner, id, intent);
  }
  function bind(owner, id, intent, sessionId) {
    if (!sessionId || !sql('SELECT 1 FROM forks WHERE owner=? AND id=? AND intent=? AND (child IS NULL OR child=?)')
      .get(owner, id, intent, sessionId)) fail();
    const file = marker(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!marked(sessionId)) fs.writeFileSync(file, id, { flag: 'wx', mode: 0o600 });
    if (fs.readFileSync(file, 'utf8') !== id) fail();
    if (!sql(`UPDATE forks SET child=?,draft='' WHERE owner=? AND id=? AND intent=?
      AND (child IS NULL OR child=?)`).run(sessionId, owner, id, intent, sessionId).changes) fail();
  }
  function rollback(owner, id, token, sessionId) {
    // Only an unpublished, token-owned allocation can give its number back.
    if (sessionId && fs.readFileSync(marker(sessionId), 'utf8') !== id) fail();
    sql('BEGIN IMMEDIATE').run();
    try {
      if (!sql('DELETE FROM forks WHERE owner=? AND id=? AND token=? AND child IS ?')
        .run(owner, id, token, sessionId || null).changes) fail();
      sql('DELETE FROM fork_labels WHERE id=?').run(id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (sessionId) fs.unlinkSync(marker(sessionId));
  }
  function remove(owner, id) {
    if (!sql(`UPDATE forks SET draft='',source=NULL,checksum=NULL
      WHERE owner=? AND id=? AND intent IS NULL`).run(owner, id).changes) fail();
  }
  function list(owner) {
    if (!db && !fs.existsSync(filename)) return [];
    return sql(`SELECT id,version,updated,name AS forkTitle
      FROM forks LEFT JOIN fork_labels USING(id)
      WHERE owner=? AND child IS NULL AND source IS NOT NULL AND intent IS NULL ORDER BY updated DESC`).all(owner);
  }
  function summarize(owner, sessionId, summary) {
    if (!child(owner, sessionId) || !summary?.goal || !summary.result) return false;
    const text = JSON.stringify(summary);
    // A cleared row is a tombstone. Duplicate deliveries do not reorder the list.
    return Boolean(sql(`INSERT INTO fork_summaries(child,owner,content,fingerprint,updated)
      SELECT ?,?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM cleared_forks JOIN forks USING(id) WHERE child=?)
      ON CONFLICT(child) DO UPDATE SET content=excluded.content,fingerprint=excluded.fingerprint,
      updated=max(fork_summaries.updated+1,excluded.updated)
      WHERE content IS NOT NULL AND fingerprint<>excluded.fingerprint AND owner=excluded.owner`)
      .run(sessionId, owner, text, digest(text), Date.now(), sessionId).changes);
  }
  function checkedSummary(row) {
    if (!row?.content || digest(row.content) !== row.fingerprint) fail();
    return JSON.parse(row.content);
  }
  function summaries(owner, offset = 0) {
    if (!db && !fs.existsSync(filename)) return [];
    return sql(`SELECT child,content,updated,fingerprint FROM fork_summaries WHERE owner=? AND content IS NOT NULL
      AND fingerprint IS NOT NULL ORDER BY updated DESC,child LIMIT 21 OFFSET ?`)
      .all(owner, offset).map(row => ({ child: row.child, updated: row.updated, ...checkedSummary(row) }));
  }
  function note(owner, id, updated) {
    const row = sql('SELECT content,fingerprint FROM fork_summaries WHERE owner=? AND child=? AND updated=?')
      .get(owner, id, updated);
    const { goal, result } = checkedSummary(row);
    const clean = value => value.replace(/[<>]/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\\`*[\]#|~]/g, '\\$&').replace(/(?<![\p{L}\d])_|_(?![\p{L}\d])/gu, '\\_');
    return '## 分支笔记\n\n目标　' + clean(goal) + '\n\n结果　' + clean(result);
  }
  function forget(owner, sessionId) {
    if (!sql(`UPDATE fork_summaries SET content=NULL,fingerprint=NULL WHERE owner=? AND child=?`)
      .run(owner, sessionId).changes) fail();
  }
  function forgetAll(owner) {
    // Bind suppression to existing draft ids, including those without a child yet.
    sql('BEGIN IMMEDIATE').run();
    try {
      sql('INSERT OR IGNORE INTO cleared_forks SELECT id FROM forks WHERE owner=?').run(owner);
      sql('DELETE FROM fork_summaries WHERE owner=?').run(owner);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction !== false) db.exec('ROLLBACK');
      throw error;
    }
  }
  function erase(sessionId) {
    facts()?.erase(sessionId);
    if (!marked(sessionId)) return;
    sql('UPDATE forks SET draft=?,source=NULL,checksum=NULL WHERE child=?').run('', sessionId);
    sql('DELETE FROM fork_summaries WHERE child=?').run(sessionId);
  }
  return { marked, get, child, confirm, edit, reserve, release, bind, rollback, remove, list, summarize, summaries, forget, erase,
    facts, note, forgetAll, close() { db?.close(); db = null; index = null; } };
}

module.exports = { create, digest };
