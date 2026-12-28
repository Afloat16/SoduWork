'use strict';

const crypto = require('node:crypto');
const { classify, decision, assess, extract, terms, rank, sensitive, canRecall } = require('./local-fork-recall.cjs');
const retrieval = require('./local-fork-retrieval.cjs');
const RULE_VERSION = 3;
const hash = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const key = (owner, word) => hash([owner, word]);

// Deferring to whichever repository is active is portable. Concrete values
// or additional conditions scoped to a particular workspace remain local.
function workspaceScoped(text) {
  const scope = /(?:本|这个|当前|此|该)(?:项目|工程|仓库|对话|会话|分支|工作区|工作空间|工作目录|目录|文件夹)|\b(?:this|current)\s+(?:project|repo(?:sitory)?|chat|conversation|workspace|working directory|folder|branch)\b/i;
  const subject = text.replace(/(?:遵守|遵循|参照|服从)(?:本|当前)(?:项目|仓库)(?:约定|规范|规则|要求)[。.]?$/, '');
  return scope.test(subject);
}

// Protecting a decision from compaction does not make it a cross-chat instruction.
function portable(text) {
  return !workspaceScoped(text) && /^(?:个人约定|(?:请)?记住.{0,10}(?:全局|所有项目|所有对话)|always\b)/i.test(text);
}

// Keep source coordinates and scoped hashes, not a second transcript.
function create(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS facts(
      locator TEXT PRIMARY KEY, owner TEXT NOT NULL, chat TEXT NOT NULL, position INTEGER NOT NULL,
      offset INTEGER NOT NULL, length INTEGER NOT NULL, revision TEXT NOT NULL, fingerprint TEXT NOT NULL,
      globalRule INTEGER NOT NULL, version INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS facts_chat ON facts(chat);
    CREATE TABLE IF NOT EXISTS protected_facts(locator TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS epochs(owner TEXT PRIMARY KEY, generation INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS erased_sources(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS source_receipts(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, chat TEXT NOT NULL, revision TEXT NOT NULL, branch INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT -1, version INTEGER NOT NULL DEFAULT 0,
      retryAt INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS receipts_pending ON source_receipts(owner,version,retryAt);
    CREATE INDEX IF NOT EXISTS receipts_chat ON source_receipts(chat);
    CREATE TABLE IF NOT EXISTS postings(term TEXT NOT NULL,locator TEXT NOT NULL,PRIMARY KEY(term,locator));
    CREATE INDEX IF NOT EXISTS facts_locator ON postings(locator);
    CREATE TABLE IF NOT EXISTS decisions(
      locator TEXT PRIMARY KEY, topic TEXT NOT NULL, choice TEXT NOT NULL,
      correction INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS decisions_topic ON decisions(topic,retired);
    CREATE TABLE IF NOT EXISTS forgotten(owner TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(owner,fingerprint));`);
  const hidden = db.prepare('SELECT 1 FROM forgotten WHERE owner=? AND fingerprint=?');
  const erased = db.prepare('SELECT 1 FROM erased_sources WHERE id=?');
  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try { run(); db.exec('COMMIT'); }
    catch (error) {
      // SQLITE_FULL may already have rolled back the entire transaction.
      if (db.isTransaction !== false) db.exec('ROLLBACK');
      throw error;
    }
  }
  function noteDecision(locator, owner, chat, item) {
    const pair = decision(item.text);
    if (!pair) return;
    const topic = key(owner, pair.topic);
    db.prepare('INSERT INTO decisions(locator,topic,choice,correction) VALUES(?,?,?,?)')
      .run(locator, topic, key(owner, pair.value), Number(pair.replace));
    // Use transcript positions, never event delivery order. Forgetting a correction
    // must not reactivate the value it superseded.
    db.prepare(`UPDATE decisions SET retired=1 WHERE topic=? AND locator IN (
      SELECT locator FROM facts WHERE owner=? AND chat=? AND (position,offset) < (
        SELECT position,offset FROM facts JOIN decisions USING(locator)
          WHERE owner=? AND chat=? AND topic=? AND correction=1
          ORDER BY position DESC,offset DESC LIMIT 1))`).run(topic, owner, chat, owner, chat, topic);
  }
  function enqueue(owner, chat, text, branch, submission) {
    if (typeof text !== 'string' || !text.trim() || sensitive(text) || erased.get(hash(chat))) return;
    const revision = hash(text);
    const id = hash([owner, chat, submission || crypto.randomUUID(), revision]);
    db.prepare('INSERT OR IGNORE INTO source_receipts(id,owner,chat,revision,branch) VALUES(?,?,?,?,?)')
      .run(id, owner, chat, revision, Number(branch));
    return id;
  }
  function pending(owner) {
    return db.prepare(`SELECT * FROM source_receipts WHERE owner=? AND version<? AND retryAt<=?
      ORDER BY retryAt,rowid LIMIT 8`).all(owner, RULE_VERSION, Date.now());
  }
  function delay(owner) {
    return db.prepare('SELECT min(retryAt) AS due FROM source_receipts WHERE owner=? AND version<?')
      .get(owner, RULE_VERSION).due;
  }
  function defer(job) {
    const wait = Math.min(300000, 500 * 4 ** Math.min(6, job.attempts));
    db.prepare('UPDATE source_receipts SET retryAt=?,attempts=attempts+1 WHERE id=? AND version<?')
      .run(Date.now() + wait, job.id, RULE_VERSION);
  }
  function resolve(job, messages) {
    // Re-read after asynchronous I/O. Erasing the source cancels pending work.
    const row = db.prepare('SELECT * FROM source_receipts WHERE id=? AND owner=? AND version<?')
      .get(job.id, job.owner, RULE_VERSION);
    if (!row) return false;
    const matches = item => item?.role === 'user' && !item.taskId && !item.attachments?.length &&
      typeof item.text === 'string' && hash(item.text) === row.revision;
    let position = row.position;
    if (position < 0) {
      // The archive stores text, not submission IDs. A delayed receipt must not
      // steal an earlier occurrence or guess between indistinguishable turns.
      const bound = db.prepare(`SELECT position FROM source_receipts
        WHERE owner=? AND chat=? AND revision=? AND position>=0`).all(row.owner, row.chat, row.revision);
      const used = new Set(bound.map(item => item.position));
      for (let i = 0; i < messages.length; i++) {
        if (used.has(i) || !matches(messages[i])) continue;
        if (position >= 0) return false;
        position = i;
      }
    }
    if (!matches(messages[position])) return false;
    transaction(() => {
      write(row.owner, row.chat, position, messages[position].text, Boolean(row.branch));
      db.prepare('UPDATE source_receipts SET position=?,version=?,retryAt=0,attempts=0 WHERE id=?')
        .run(position, RULE_VERSION, row.id);
    });
    return true;
  }
  function record(owner, chat, position, text, branch) {
    transaction(() => write(owner, chat, position, text, branch));
  }
  function write(owner, chat, position, text, branch) {
    if (erased.get(hash(chat))) return;
    const rows = extract(text);
    if (!rows.length) return;
    const put = db.prepare('INSERT OR IGNORE INTO facts VALUES(?,?,?,?,?,?,?,?,?,?)');
    const index = db.prepare('INSERT OR IGNORE INTO postings VALUES(?,?)');
    const revision = hash(text);
    for (const item of rows) {
      const fingerprint = key(owner, item.text);
      if (hidden.get(owner, fingerprint)) continue;
      const locator = hash([owner, chat, position, revision, item.start, item.end]);
      // Only an explicit personal rule from an original conversation may travel.
      const globalRule = !branch && item.tier === 'protected' && portable(item.text);
      const added = put.run(locator, owner, chat, position, item.start, item.end - item.start, revision, fingerprint,
        Number(globalRule), RULE_VERSION).changes;
      // Re-index new derived keys on a verified old receipt without reactivating retired values.
      if (item.tier === 'protected') {
        for (const token of retrieval.keys(retrieval.profiles(item.text, false))) index.run(key(owner, token), locator);
      }
      if (!added) continue;
      if (item.tier === 'protected') db.prepare('INSERT OR IGNORE INTO protected_facts VALUES(?)').run(locator);
      noteDecision(locator, owner, chat, item);
      for (const term of new Set(terms(item.text))) index.run(key(owner, term), locator);
    }
  }
  function visible(owner, text) { return !hidden.get(owner, key(owner, text)); }
  function remove(sql, ...bindings) {
    db.prepare('DELETE FROM protected_facts WHERE locator IN (SELECT locator FROM facts WHERE ' + sql + ')').run(...bindings);
    db.prepare('DELETE FROM postings WHERE locator IN (SELECT locator FROM facts WHERE ' + sql + ')').run(...bindings);
    db.prepare('DELETE FROM decisions WHERE locator IN (SELECT locator FROM facts WHERE ' + sql + ')').run(...bindings);
    db.prepare('DELETE FROM facts WHERE ' + sql).run(...bindings);
  }
  function edited(owner, previous, next) {
    if (previous === next) return;
    // Record removed statements even if their source receipt is still waiting
    // for the archive. A late write checks the same owner-scoped fingerprint.
    const statements = content => {
      // A whole-line Markdown emphasis edit preserves the original fingerprint.
      const plain = String(content || '').replace(/^[ \t]*\*\*([^*\r\n]+)\*\*[ \t]*$/gm, '$1');
      const values = extract(plain).map(item => item.text);
      const prefix = '(?:个人约定|请记住|记住|长期要求|始终|务必长期|以后(?:都|一律|禁止|必须)|最终决定|确认采用|纠正一下|我确认|已决定|remember that\\b|always\\b)';
      const embedded = new RegExp('(?:^|[^\\p{L}\\d])(' + prefix + '[^。！？!?；\\r\\n]{0,1200}[。！？!?；]?)', 'giu');
      for (const match of plain.matchAll(embedded)) values.push(match[1].trim());
      return new Set(values.filter(value => classify(value) === 'protected' && !workspaceScoped(value)).map(value => key(owner, value)));
    };
    const removed = statements(previous);
    if (!removed.size) return;
    for (const kept of statements(next)) removed.delete(kept);
    if (!removed.size) return;
    transaction(() => {
      const hide = db.prepare('INSERT OR IGNORE INTO forgotten VALUES(?,?)');
      for (const fingerprint of removed) hide.run(owner, fingerprint);
      remove('owner=? AND fingerprint IN (SELECT fingerprint FROM forgotten WHERE owner=?)', owner, owner);
    });
  }
  function forget(owner, text) {
    const fingerprint = key(owner, text);
    transaction(() => {
      db.prepare('INSERT OR IGNORE INTO forgotten VALUES(?,?)').run(owner, fingerprint);
      remove('owner=? AND fingerprint=?', owner, fingerprint);
    });
  }
  const allowed = db.prepare(`SELECT 1 FROM facts f LEFT JOIN decisions d USING(locator)
    WHERE f.locator=? AND f.owner=? AND (d.topic IS NULL OR (d.retired=0 AND NOT EXISTS (
      SELECT 1 FROM decisions other JOIN facts peer USING(locator)
      WHERE other.topic=d.topic AND other.retired=0 AND other.choice<>d.choice AND peer.owner=f.owner
      AND ((?='' AND peer.globalRule=1) OR peer.chat=?))))`);
  function verifySource(row, messages) {
    const source = messages?.[row.position];
    if (source?.role !== 'user' || typeof source.text !== 'string' || hash(source.text) !== row.revision ||
        sensitive(source.text)) return;
    const text = source.text.slice(row.offset, row.offset + row.length);
    if (key(row.owner, text) === row.fingerprint) return text;
  }
  async function catalog(owner, before, read, usage) {
    const records = db.prepare(`SELECT facts.rowid AS cursor,facts.* FROM facts JOIN protected_facts USING(locator)
      WHERE owner=? AND facts.rowid<? ORDER BY facts.rowid DESC LIMIT 21`).all(owner, before || Number.MAX_SAFE_INTEGER);
    const pages = new Map(), items = [];
    let incomplete = false;
    for (const row of records.slice(0, 20)) {
      if (!pages.has(row.chat)) {
        try { pages.set(row.chat, await read(row.chat)); }
        catch { pages.set(row.chat, []); }
      }
      const messages = pages.get(row.chat);
      const text = verifySource(row, messages);
      if (!text) { incomplete = true; continue; }
      if (classify(text) !== 'protected') continue;
      const turn = messages.slice(0, row.position + 1).filter(item => item.role === 'user').length;
      items.push({ text, turn, sessionId: row.chat, start: row.offset, end: row.offset + row.length,
        globalRule: Boolean(row.globalRule) && portable(text), locator: row.locator });
    }
    const rows = items.filter(item => {
      const scope = item.globalRule ? '' : item.sessionId;
      return allowed.get(item.locator, owner, scope, scope) && visible(owner, item.text);
    }).map(({ locator, ...item }) => usage?.has(locator) ? { ...item, usage: usage.get(locator) } : item);
    return { rows, incomplete, next: records.length === 21 ? records[19].cursor : null };
  }
  async function recall(owner, query, read, localId = '') {
    if (!canRecall(query)) return [];
    const candidates = new Map(), archives = new Map();
    const hits = db.prepare(`SELECT facts.*,p.locator IS NOT NULL AS priority FROM postings JOIN facts USING(locator)
      LEFT JOIN protected_facts p USING(locator)
      WHERE term=? AND owner=? AND ((?='' AND globalRule=1) OR chat=?)
      ORDER BY priority DESC, globalRule DESC, position DESC, facts.locator LIMIT 33`);
    // Authorize both before reading history and after any asynchronous reads.
    const expansion = require('./local-fork-expansion.cjs');
    const words = expansion.queryKeys(query, terms);
    const probes = expansion.plan(query) ? [] : retrieval.keys(retrieval.profiles(query, true));
    const keys = [...words, ...probes];
    let incomplete = keys.length > 64;
    for (const word of keys.slice(0, 64)) {
      const rows = hits.all(key(owner, word), owner, localId, localId);
      if (rows.length > 32) incomplete = true;
      for (const row of rows.slice(0, 32)) {
        const hit = candidates.get(row.locator);
        if (hit) hit.count++;
        else if (candidates.size < 128) candidates.set(row.locator, { ...row, count: 1 });
        else incomplete = true;
      }
    }
    const verified = [];
    for (const row of [...candidates.values()].sort((a, b) => b.count - a.count || b.priority - a.priority)) {
      if (!archives.has(row.chat)) {
        if (archives.size >= 8) { incomplete = true; continue; }
        archives.set(row.chat, await read(row.chat));
      }
      const text = verifySource(row, archives.get(row.chat));
      if (!text) { incomplete = true; continue; }
      // A database created by a previous version may have broader scope flags.
      if (!localId && !portable(text)) continue;
      verified.push({ text, chat: row.chat, position: row.position, locator: row.locator });
    }
    // Forget, erase and correction can race the asynchronous source reads.
    const active = verified.filter(row => visible(owner, row.text) &&
      allowed.get(row.locator, owner, localId, localId));
    const ranked = rank(query, assess(active, localId)).sort((a, b) =>
      Number(b.tier === 'protected') - Number(a.tier === 'protected'));
    return ranked.slice(0, 3).map(row => row.expanded && (incomplete || ranked.length > 3)
      ? { ...row, incomplete: true } : row);
  }
  function supports(owner, chat, candidate, history) {
    if (!chat || !candidate.reviewOnly || candidate.structure?.leadOnly || !Array.isArray(history)) return false;
    const user = history.findLastIndex(message => message.role === 'user');
    if (user < 0) return false;
    const last = history[user];
    if (last.taskId || last.attachments?.length || typeof last.text !== 'string' || !canRecall(last.text) ||
        last.text.length > 1200 || /换个|换话题|不再|无关|不要|取消/.test(last.text)) return false;
    // Only corroborate with a completed input from this exact device chat.
    if (!db.prepare(`SELECT 1 FROM source_receipts WHERE owner=? AND chat=? AND revision=?
        AND position>=0 AND version=? LIMIT 1`).get(owner, chat, hash(last.text), RULE_VERSION)) return false;
    const topic = new Set(terms(candidate.text.replace(/^个人约定[：:]/, '')));
    return extract(last.text).some(item => visible(owner, item.text) &&
      new Set(terms(item.text).filter(term => topic.has(term))).size >= 2);
  }
  function active(owner, scope, row) {
    return Boolean(visible(owner, row.text) && allowed.get(row.locator, owner, scope, scope));
  }
  function epoch(owner) {
    return db.prepare('SELECT generation FROM epochs WHERE owner=?').get(owner)?.generation || 0;
  }
  function reset(owner) {
    transaction(() => {
      db.prepare(`INSERT INTO epochs VALUES(?,1)
        ON CONFLICT(owner) DO UPDATE SET generation=generation+1`).run(owner);
      db.prepare('DELETE FROM source_receipts WHERE owner=? AND branch=0').run(owner);
      db.prepare(`INSERT OR IGNORE INTO forgotten SELECT owner,fingerprint FROM facts
        WHERE owner=? AND globalRule=1`).run(owner);
      remove('owner=? AND globalRule=1', owner);
    });
  }
  function erase(chat) {
    transaction(() => {
      db.prepare('INSERT OR IGNORE INTO erased_sources VALUES(?)').run(hash(chat));
      db.prepare('DELETE FROM source_receipts WHERE chat=?').run(chat);
      remove('chat=?', chat);
    });
  }
  return { record, enqueue, pending, delay, defer, resolve, recall, catalog, visible, forget, erase, epoch, reset,
    supports, active, edited };
}

module.exports = { create };
