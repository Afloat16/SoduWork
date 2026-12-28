'use strict';

const { automaticAccountCache, automaticCloudCache } = require('./history-cache-policy.cjs');

// Device-local replica state is independent of cloud/account lifecycle state.
// Production callers execute all SQLite and serialization work in a worker.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { needsBackup } = require('./device-artifact-archive.cjs');
const localHistory = require('./local-history-store.cjs');
const historyImages = require('./history-images.cjs');

const METHODS = ['register', 'join', 'importChunk', 'importPlan', 'importPage', 'sealImport', 'discardImport', 'get', 'sourceCopies', 'nativeRows', 'list', 'catalog', 'catalogVersion', 'page', 'directory', 'lifecycleRows', 'remoteLifecycleRows', 'lifecycle', 'cache', 'messages', 'changes', 'ack', 'workspace', 'close'];
const REMOTE_LIFECYCLE = "deleted=0 AND revision>0 AND json_extract(data,'$.cached')=1 AND coalesce(json_extract(data,'$.taskId'),'')<>''";
METHODS.push('savedCopyPrefix', 'archiveUpgradePage', 'markArchiveReviewed', 'saveDeviceHistory', 'deviceHistory', 'deviceHistoryVersion', 'requirementHistoryWindow', 'requirementToolDetail', 'requirementOutputReceipts', 'requirementArtifactHistory', 'previewGeneration', 'deviceHistoryAnchor', 'saveConversationTranscript', 'conversationTranscript', 'conversationTranscriptDigest');
METHODS.push('replyFileIndex', 'replyFileBytes');
METHODS.push('localHistoryPage', 'localHistoryWindow');
// Keep the worker payload compact. Never copy titles, task payloads or
// private contexts into the main-process membership index.
const CATALOG_FIELDS = ['cached', 'deviceHistory', 'continuedSavedCopy', 'savedCopyRunRef', 'cloud',
  'remoteProjection', 'accountProjection', 'accountConversation', 'creator', 'source', 'sourceSessionId',
  'workOwner', 'workOnly', 'deviceTransferId', 'importedHistory', 'importDigest', 'sourceClientId',
  'sourceLocalId', 'location', 'locationMode', 'adapterId', 'historyNativeOwners'];
function catalogOwnership(row) {
  const data = JSON.parse(row.data);
  const info = { id: row.id, localReplica: true, at: row.updated };
  for (const field of CATALOG_FIELDS) if (data[field] !== undefined) info[field] = data[field];
  if (data.nativeHistory === true) info.nativeHistory = true;
  if (automaticAccountCache(info)) info.automaticAccountCache = true;
  if (data.historyProtection === 'account' || data.cloud || data.remoteProjection ||
      data.accountProjection || data.accountConversation || data.acceptanceReview || data.requirementContext ||
      data.taskId || data.taskRef || data.activeTaskId || data.taskIds?.length || data.taskBindings?.length)
    info.historyProtection = 'account';
  return info;
}
function key(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f]/.test(value))
    throw Error('Invalid local conversation identity');
  return value;
}
function bounded(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw Error('Invalid history page size');
  return value;
}
function openDatabase(file) {
  const db = new DatabaseSync(file);
  try {
    // Concurrent first opens can get SQLITE_BUSY while promoting a read lock
    // to WAL, bypassing SQLite's busy handler. Retry only this setup step.
    const timeout = 5000, deadline = performance.now() + timeout;
    let remaining = timeout, delay = 10;
    for (;;) {
      db.exec(`PRAGMA busy_timeout=${remaining};`);
      try { db.exec('PRAGMA journal_mode=WAL;'); break; }
      catch (error) {
        const budget = deadline - performance.now();
        if (error.errcode !== 5 || budget <= 0) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(delay, budget));
        delay = Math.min(delay * 2, 100);
        remaining = Math.max(0, Math.floor(deadline - performance.now()));
      }
    }
    db.exec(`PRAGMA busy_timeout=${timeout}; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
    return db;
  } catch (error) { db.close(); throw error; }
}
function create(file, { maxImportBytes = 512 * 1024 * 1024 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  require('../plugin-resources').assertNoLinks(path.dirname(file), file);
  const useTailIndex = process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX !== '1';
  const db = openDatabase(file);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > 1) { db.close(); throw Error('Unsupported local replica store version'); }
  function transaction(fn, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS replicas(id TEXT PRIMARY KEY,data TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,deleted INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,catalog_revision INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS replica_page ON replicas(deleted,archived,updated DESC,id DESC);
      CREATE INDEX IF NOT EXISTS replica_external_history ON replicas(id) WHERE ${localHistory.external};
      CREATE INDEX IF NOT EXISTS replica_directory ON replicas(catalog_revision);
      CREATE INDEX IF NOT EXISTS replica_migration_source ON replicas(json_extract(data,'$.sourceLocalId')) WHERE deleted=0;
      CREATE INDEX IF NOT EXISTS replica_origin_id ON replicas(json_extract(data,'$.source.id'));
      CREATE INDEX IF NOT EXISTS replica_origin_conversation ON replicas(json_extract(data,'$.source.conversationId'));
      CREATE INDEX IF NOT EXISTS replica_origin_session ON replicas(json_extract(data,'$.sourceSessionId'));
      CREATE INDEX IF NOT EXISTS replica_remote_lifecycle_source ON replicas(
        json_extract(data,'$.source.account'),json_extract(data,'$.source.id')) WHERE ${REMOTE_LIFECYCLE};
      CREATE INDEX IF NOT EXISTS replica_remote_lifecycle_task ON replicas(
        json_extract(data,'$.source.account'),json_extract(data,'$.taskId')) WHERE ${REMOTE_LIFECYCLE};
      CREATE TABLE IF NOT EXISTS aliases(alias TEXT PRIMARY KEY,replica TEXT NOT NULL REFERENCES replicas(id));
      CREATE INDEX IF NOT EXISTS aliases_replica ON aliases(replica);
      CREATE TABLE IF NOT EXISTS messages(replica TEXT NOT NULL REFERENCES replicas(id),position INTEGER NOT NULL,
        data TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(replica,position));
      CREATE TABLE IF NOT EXISTS conversation_transcript(replica TEXT NOT NULL REFERENCES replicas(id),position INTEGER NOT NULL,
        data TEXT NOT NULL,digest TEXT NOT NULL,presentation TEXT,PRIMARY KEY(replica,position));
      CREATE TABLE IF NOT EXISTS artifact_archive_review(replica TEXT PRIMARY KEY REFERENCES replicas(id), digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history_turn_index(replica TEXT NOT NULL, position INTEGER NOT NULL,
        PRIMARY KEY(replica,position)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS history_turn_version(replica TEXT PRIMARY KEY,digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS device_history(replica TEXT PRIMARY KEY REFERENCES replicas(id),
        data TEXT NOT NULL,digest TEXT NOT NULL,updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS device_history_version ON device_history(replica,digest);
      ${historyImages.schema}
      ${localHistory.schema}
      CREATE TABLE IF NOT EXISTS reply_files(replica TEXT NOT NULL REFERENCES device_history(replica) ON DELETE CASCADE,
        turnId TEXT NOT NULL, userMessageIndex INTEGER NOT NULL, relative TEXT NOT NULL,
        answerHash TEXT NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(replica,turnId,relative)) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS delete_reply_files AFTER UPDATE OF deleted ON replicas WHEN NEW.deleted=1
        BEGIN DELETE FROM reply_files WHERE replica=NEW.id; END;
      CREATE TABLE IF NOT EXISTS import_chunks(replica TEXT NOT NULL,digest TEXT NOT NULL,offset INTEGER NOT NULL,
        body BLOB NOT NULL,PRIMARY KEY(replica,digest,offset));
      CREATE TABLE IF NOT EXISTS import_pages(replica TEXT NOT NULL,manifest TEXT NOT NULL,page INTEGER NOT NULL,
        digest TEXT NOT NULL,size INTEGER NOT NULL,count INTEGER NOT NULL,PRIMARY KEY(replica,manifest,page));
      CREATE TABLE IF NOT EXISTS import_messages(replica TEXT NOT NULL,manifest TEXT NOT NULL,page INTEGER NOT NULL,
        position INTEGER NOT NULL,data TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(replica,manifest,page,position));
      CREATE TABLE IF NOT EXISTS operations(revision INTEGER PRIMARY KEY AUTOINCREMENT,replica TEXT NOT NULL,
        action TEXT NOT NULL,actor TEXT NOT NULL,created INTEGER NOT NULL,acked INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS operations_pending ON operations(acked,revision);
      PRAGMA user_version=1;`);
    // The display metadata is optional. Upgrades preserve the original text and recovery digest.
    if (!db.prepare('PRAGMA table_info(conversation_transcript)').all().some(column => column.name === 'presentation'))
      db.exec('ALTER TABLE conversation_transcript ADD COLUMN presentation TEXT');
    db.prepare("INSERT OR IGNORE INTO metadata VALUES('workspace',?)").run(crypto.randomUUID());
    // A copied database keeps its digests, but its archived files may have new
    // identities. Recheck them through the normal account-scoped history list.
    if (file && file !== ':memory:') {
      const stat = fs.statSync(file, { bigint: true });
      const location = crypto.createHash('sha256').update(JSON.stringify([
        fs.realpathSync(file), String(stat.dev), String(stat.ino),
      ])).digest('hex');
      if (!stat.ino || db.prepare("SELECT value FROM metadata WHERE key='archive_review_location'").get()?.value !== location) {
        db.exec('DELETE FROM artifact_archive_review');
        db.prepare("INSERT OR REPLACE INTO metadata VALUES('archive_review_location',?)").run(location);
      }
    }
  });
  // Joined segment rows retire under the public identity. Delete their text
  // with the public conversation without treating a segment as its full prefix.
  const deleteTranscript = db.prepare(`DELETE FROM conversation_transcript WHERE replica=? OR replica IN
    (SELECT alias FROM aliases WHERE replica=?)`);
  // The digest follows the potentially large JSON payload on disk. The primary
  // key lookup walks its overflow pages just to reach the digest. Read it from
  // the small index instead, even when SQLite prefers the unique primary key.
  const historyVersion = db.prepare('SELECT digest FROM device_history INDEXED BY device_history_version WHERE replica=?');
  const replicaByAlias = db.prepare('SELECT r.* FROM replicas r JOIN aliases a ON r.id=a.replica WHERE a.alias=?');
  const otherAliases = db.prepare('SELECT alias FROM aliases WHERE replica=? AND alias<>?');
  const addAlias = db.prepare('INSERT OR IGNORE INTO aliases VALUES(?,?)');
  const exact = id => replicaByAlias.get(key(id));
  const resolve = id => {
    const wanted = key(id), direct = exact(wanted);
    if (direct) return direct;
    // Account directory IDs and native source IDs are authenticated aliases
    // persisted in replica metadata. Resolve them without title matching so a
    // stale account projection can still open its local transcript.
    return db.prepare(`SELECT * FROM replicas WHERE json_extract(data,'$.source.id')=? OR
      json_extract(data,'$.source.conversationId')=? OR json_extract(data,'$.sourceSessionId')=?
      ORDER BY updated DESC, id DESC LIMIT 1`).get(wanted, wanted, wanted);
  };
  function project(row, aliases) {
    if (!row) return null;
    return { ...JSON.parse(row.data), id: row.id, localReplica: true, archived: !!row.archived,
      deleted: !!row.deleted, replicaRevision: row.revision, replicaUpdatedAt: row.updated,
      revision: row.catalog_revision,
      historyAliasIds: aliases || otherAliases.all(row.id, row.id).map(r => r.alias) };
  }
  function projectPage(rows) {
    if (!rows.length) return [];
    const aliases = new Map(rows.map(row => [row.id, []]));
    for (const row of db.prepare(`SELECT replica,alias FROM aliases WHERE replica IN (${rows.map(() => '?').join(',')}) AND alias<>replica`)
      .iterate(...rows.map(row => row.id))) aliases.get(row.replica).push(row.alias);
    return rows.map(row => project(row, aliases.get(row.id)));
  }
  function catalogVersion(scoped) {
    const workspace = db.prepare("SELECT value FROM metadata WHERE key='workspace'").get().value;
    const revision = Number(db.prepare('SELECT coalesce(max(revision),0) AS revision FROM operations').get().revision);
    const result = { workspace, revision };
    if (scoped) result.dataVersion = db.prepare('PRAGMA data_version').get().data_version;
    return result;
  }
  function readCatalog(knownRevision, ownership, base, membershipOnly = false) {
    if (knownRevision !== undefined) bounded(knownRevision, 0, Number.MAX_SAFE_INTEGER);
    // Only the main-process scope can request a delta. A different writer,
    // workspace, revision rollback or large gap requires a complete inventory.
    const scoped = ownership && base !== undefined && base !== null;
    const result = catalogVersion(scoped);
    const { workspace, revision } = result;
    const matched = scoped && workspace === base.workspace && result.dataVersion === base.dataVersion;
    if (knownRevision === revision && (!scoped || matched)) return result;
    const delta = matched && base.incremental !== false && knownRevision < revision && revision - knownRevision <= 500;
    const args = delta ? [knownRevision] : [];
    const columns = ownership ? 'id,archived,deleted,data,updated' : 'id,archived,deleted';
    const where = delta ? ' WHERE catalog_revision>?' : '';
    const rows = db.prepare(`SELECT ${columns} FROM replicas${where} ORDER BY id`);
    const items = [], byId = new Map();
    for (const row of rows.iterate(...args)) {
      const item = { id: row.id, historyAliasIds: [], originIds: [], archived: !!row.archived, deleted: !!row.deleted };
      if (ownership) item.ownership = catalogOwnership(row);
      items.push(item);
      byId.set(row.id, item);
    }
    // Changed replicas include both ends of a join. Replace each alias list
    // wholesale, including a retired row that no longer owns any aliases.
    const aliases = delta ? ' WHERE replica IN (SELECT id FROM replicas WHERE catalog_revision>?)' : '';
    const claimed = new Set();
    for (const row of db.prepare(`SELECT replica,alias FROM aliases${aliases} ORDER BY alias`).iterate(...args)) {
      if (!scoped && !membershipOnly) claimed.add(row.alias);
      if (row.alias !== row.replica) byId.get(row.replica)?.historyAliasIds.push(row.alias);
    }
    // The scope allocates origins after filtering the merged inventory.
    if (scoped) return delta ? { ...result, changes: items } : { ...result, items };
    if (membershipOnly) return { ...result, items };
    // Source IDs locate downloaded content for legacy organization recovery.
    // They are not identity aliases: a local copy never owns the lifecycle or
    // execution authority of its account-authorized original.
    const origins = db.prepare(`SELECT id,json_extract(data,'$.source.id') AS source_id,
      json_extract(data,'$.source.conversationId') AS conversation_id,
      json_extract(data,'$.sourceSessionId') AS session_id FROM replicas ORDER BY updated DESC,id DESC`);
    for (const row of origins.iterate()) for (const alias of [row.source_id, row.conversation_id, row.session_id]) {
      if (claimed.has(alias)) continue;
      try { key(alias); } catch (_) { continue; }
      claimed.add(alias);
      if (alias !== row.id) byId.get(row.id).originIds.push(alias);
    }
    return { ...result, items };
  }
  function indexTurns(id, digest, messages) {
    const positions = new Set(db.prepare('SELECT position FROM history_turn_index WHERE replica=?').all(id).map(row => row.position));
    const add = db.prepare('INSERT INTO history_turn_index VALUES(?,?)');
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === 'user' && !positions.delete(i)) add.run(id, i);
    }
    const remove = db.prepare('DELETE FROM history_turn_index WHERE replica=? AND position=?');
    for (const position of positions) remove.run(id, position);
    db.prepare('INSERT OR REPLACE INTO history_turn_version VALUES(?,?)').run(id, digest);
  }
  function register(rows, { expectedRevision, expectedAbsent = false, expectedHistoryDigest, continueSavedCopy = false, onlyIfMissing = false, localBadge } = {}) {
    if (!Array.isArray(rows) || rows.length > 500) throw Error('Invalid local history batch');
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0))
      throw Error('Invalid local history revision');
    return transaction(() => rows.map(raw => {
      const id = key(raw.id), ids = [...new Set([id, ...(raw.historyAliasIds || [])].map(key))];
      if (ids.length > 100) throw Error('Too many conversation aliases');
      const resolved = ids.map(exact), matches = resolved.filter(Boolean), canonical = matches[0]?.id || id;
      if (matches.some(row => row.id !== canonical)) throw Error('Conflicting conversation aliases');
      const old = matches[0], previous = old ? JSON.parse(old.data) : {};
      // A transfer may spend time verifying files after inspecting the target.
      // Assert the predecessor inside the same transaction as the index write.
      if (expectedAbsent && old) throw Error('目标会话在接收期间已创建');
      if (expectedHistoryDigest !== undefined && historyVersion.get(canonical)?.digest !== expectedHistoryDigest)
        throw Error('目标会话正文在接收期间已变化');
      // A background repair cannot overwrite a more recent execution receipt.
      if (expectedRevision !== undefined && old?.catalog_revision !== expectedRevision) return project(old);
      // A card save only fills a gap. Keep a newer execution or lifecycle
      // record even if another window indexed it while the save was pending.
      if (onlyIfMissing && old) return project(old);
      if (old && id !== canonical) return project(old);
      // Provenance is immutable. Registering a refreshed snapshot cannot revive
      // a deleted replica, change local lifecycle intent, or claim another user.
      // The first local continuation replaces execution metadata; the original
      // capture's identity, lifecycle and creator stay with this sidebar row.
      if (previous.continuedSavedCopy && raw.cached) return project(old);
      if (!continueSavedCopy && automaticCloudCache(previous) && raw.runtimeConversationId === canonical) return project(old);
      if (continueSavedCopy && (!automaticCloudCache(previous) || old.deleted)) return project(old);
      const data = { ...(continueSavedCopy ? {} : previous), ...raw, id: canonical,
        creator: previous.creator || raw.creator || null, source: previous.source || raw.source || null };
      // Only the committed runtime manifest can promote a captured copy.
      // Subsequent native discovery and old imports cannot reassign its run.
      if (!continueSavedCopy) {
        if (previous.continuedSavedCopy) {
          data.continuedSavedCopy = true;
          data.savedCopyRunRef = previous.savedCopyRunRef;
        } else {
          delete data.continuedSavedCopy;
          delete data.savedCopyRunRef;
        }
      }
      // This receipt is issued only by cache() after verifying every message
      // in the captured run. Directory metadata alone cannot mint one.
      delete data.capturedRunRef;
      if (!continueSavedCopy && previous.capturedRunRef && data.ref === previous.ref) data.capturedRunRef = previous.capturedRunRef;
      // Both capture keys bind this same ID to the account, Hub and source conversation.
      if (raw.titleFromContent === true && automaticCloudCache(raw) && automaticCloudCache(previous)) {
        Object.assign(data, data.customTitle ? { title: data.customTitle, titleFromContent: false }
          : require('./cloud-title.cjs').directoryTitle(raw, previous));
      }
      // project() adds these from SQLite. Replaying that projection must not
      // turn its own catalog revision into a change on every history refresh.
      for (const field of ['historyAliasIds', 'revision', 'replicaRevision', 'replicaUpdatedAt', 'localReplica', 'archived', 'deleted'])
        delete data[field];
      const updated = Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.parse(raw.at) || old?.updated || Date.now();
      const encoded = JSON.stringify(data);
      // Badge refreshes are independent of catalog changes, including when
      // the only difference in the incoming metadata is JSON key order.
      const unchanged = old && old.updated === updated && matches.length === ids.length &&
        (old.data === encoded || isDeepStrictEqual(previous, JSON.parse(encoded)));
      if (!unchanged) {
        const revision = Number(db.prepare("INSERT INTO operations(replica,action,actor,created) VALUES(?,'upsert','{}',?)")
          .run(canonical, Date.now()).lastInsertRowid);
        db.prepare(`INSERT INTO replicas(id,data,updated,archived,catalog_revision) VALUES(?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated,catalog_revision=excluded.catalog_revision`)
          .run(canonical, encoded, updated, raw.archived === true ? 1 : 0, revision);
        if (old && !localHistory.isLocalHistoryRow(data))
          db.prepare('DELETE FROM local_history_version WHERE replica=?').run(canonical);
      }
      for (const [i, alias] of ids.entries()) if (!resolved[i]) addAlias.run(alias, canonical);
      if (localBadge !== undefined && rows.length === 1 && !old?.deleted) saveBadge(data, localBadge);
      if (unchanged) return project(old);
      return project(resolve(canonical));
    }));
  }
  function decodeImport(id, pointer) {
    key(id);
    if (!/^[a-f0-9]{64}$/.test(pointer?.sha256) || !Number.isSafeInteger(pointer.size) ||
        pointer.size < 0 || pointer.size > 128 * 1024 * 1024) throw Error('Invalid transcript import');
    const chunks = []; let size = 0;
    for (const part of db.prepare('SELECT offset,body FROM import_chunks WHERE replica=? AND digest=? ORDER BY offset').iterate(id, pointer.sha256)) {
      if (part.offset !== size) throw Error('Transcript import has a gap');
      size += part.body.length; chunks.push(Buffer.from(part.body));
      if (size > pointer.size) throw Error('Transcript import exceeds limit');
    }
    const content = Buffer.concat(chunks);
    if (size !== pointer.size || crypto.createHash('sha256').update(content).digest('hex') !== pointer.sha256)
      throw Error('Transcript import checksum mismatch');
    return JSON.parse(content.toString('utf8'));
  }
  function importPlan(id, pointer, supplied) {
    const old = resolve(id), previous = old && JSON.parse(old.data);
    if (previous?.importDigest === pointer.sha256 && previous.importSize === pointer.size) return null;
    const decoded = supplied || decodeImport(id, pointer);
    if (decoded?.format !== 'soduwork.account-history.pages.v1') return null;
    if (!Array.isArray(decoded.pages) || decoded.pages.length > 100000 || !Number.isSafeInteger(decoded.count) || decoded.count < 0 ||
        decoded.pages.some(page => page.scope !== pointer.scope || page.runnerId !== pointer.runnerId || page.schema !== 1 ||
          !/^[a-f0-9]{64}$/.test(page.sha256) || !Number.isSafeInteger(page.size) || page.size < 0 || page.size > 8 * 1024 * 1024 ||
          !Number.isSafeInteger(page.count) || page.count < 1) || decoded.pages.reduce((sum, page) => sum + page.count, 0) !== decoded.count)
      throw Error('Invalid transcript page manifest');
    const saved = new Map(db.prepare('SELECT page,digest,size,count FROM import_pages WHERE replica=? AND manifest=?')
      .all(id, pointer.sha256).map(page => [page.page, page]));
    return { ...decoded, pages: decoded.pages.map((page, index) => {
      const prior = saved.get(index);
      return { ...page, staged: !!prior && prior.digest === page.sha256 && prior.size === page.size && prior.count === page.count };
    }) };
  }
  const { saveConversationTranscript, conversationTranscript, conversationTranscriptDigest, reconcileNativeTail } =
    require('./conversation-transcript.cjs').create(db, exact, transaction);
  function listPage(options = {}, local = false) {
    const limit = bounded(options.limit, 50, 200) || 50;
    const cursor = options.after;
    if (cursor && (!Number.isFinite(cursor.at) || typeof cursor.id !== 'string')) throw Error('Invalid history cursor');
    const args = [options.archived ? 1 : 0];
    if (cursor) args.push(cursor.at, key(cursor.id));
    const rows = db.prepare(`SELECT * FROM replicas WHERE deleted=0 AND archived=?
      ${cursor ? 'AND (updated,id) < (?,?)' : ''}
      ${local ? 'AND id NOT IN (SELECT id FROM replicas INDEXED BY replica_external_history WHERE ' + localHistory.external + ')' : ''}
      ORDER BY updated DESC,id DESC LIMIT ?`).all(...args, limit + 1);
    const page = rows.slice(0, limit), last = page.at(-1);
    return { items: projectPage(page), next: rows.length > limit ? { at: last.updated, id: last.id } : null };
  }
  const images = historyImages.create(db);
  const { localHistoryPage, localHistoryWindow, indexSnapshot, saveBadge } = localHistory.create({
    db, exact, transaction, bounded, project, projectPage, readCatalog, listPage, historyVersion,
    readDeviceHistory: id => images.load(id, { summary: true }),
  });
  return {
    register, localHistoryPage, localHistoryWindow,
    importPlan,
    importPage(id, manifest, page, index) {
      const plan = importPlan(id, manifest), expected = plan?.pages[index];
      if (!Number.isSafeInteger(index) || index < 0 || !expected || ['scope', 'sha256', 'size', 'count', 'runnerId'].some(key => expected[key] !== page[key]))
        throw Error('Transcript page is not in the manifest');
      const old = db.prepare('SELECT digest,size,count FROM import_pages WHERE replica=? AND manifest=? AND page=?').get(id, manifest.sha256, index);
      if (old && old.digest === page.sha256 && old.size === page.size && old.count === page.count) return { ok: true, durable: true };
      const messages = decodeImport(id, page);
      if (!Array.isArray(messages) || messages.length !== page.count || messages.some(message => !['user', 'assistant'].includes(message?.role)))
        throw Error('Invalid transcript page');
      transaction(() => {
        messages.forEach((message, position) => {
          const data = JSON.stringify(message), digest = crypto.createHash('sha256').update(data).digest('hex');
          db.prepare('INSERT INTO import_messages VALUES(?,?,?,?,?,?)').run(id, manifest.sha256, index, position, data, digest);
        });
        db.prepare('INSERT INTO import_pages VALUES(?,?,?,?,?,?)').run(id, manifest.sha256, index, page.sha256, page.size, page.count);
        db.prepare('DELETE FROM import_chunks WHERE replica=? AND digest=?').run(id, page.sha256);
      });
      return { ok: true, durable: true };
    },
    importChunk(id, pointer, offset, encoded) {
      key(id);
      if (!/^[a-f0-9]{64}$/.test(pointer?.sha256) || !Number.isSafeInteger(pointer.size) || pointer.size < 0 || pointer.size > 128 * 1024 * 1024 ||
          !Number.isSafeInteger(offset) || offset < 0 || offset % (256 * 1024) || offset > pointer.size ||
          typeof encoded !== 'string' || encoded.length > 349528) throw Error('Invalid transcript import chunk');
      const replica = resolve(id), imported = replica && JSON.parse(replica.data);
      // A lost migration acknowledgement remains retryable after a local
      // deletion. The endpoint retains the immutable source object; no local
      // messages are rewritten by this receipt-only retry.
      if (imported?.importDigest === pointer.sha256 && imported.importSize === pointer.size)
        return { ok: true, durable: true, deleted: !!replica.deleted, offset, size: Math.min(256 * 1024, pointer.size - offset) };
      if (replica?.deleted) return { ok: false, deleted: true };
      const body = Buffer.from(encoded, 'base64');
      if (body.length !== Math.min(256 * 1024, pointer.size - offset)) throw Error('Invalid transcript import size');
      transaction(() => {
        const old = db.prepare('SELECT body FROM import_chunks WHERE replica=? AND digest=? AND offset=?').get(id, pointer.sha256, offset);
        if (old && !Buffer.from(old.body).equals(body)) throw Error('Transcript retry changed content');
        if (!old) {
          const used = db.prepare('SELECT COALESCE(SUM(length(body)),0) AS bytes FROM import_chunks').get().bytes;
          if (used + body.length > maxImportBytes) throw Error('Incomplete transcript imports exceed the local storage budget');
          db.prepare('INSERT INTO import_chunks VALUES(?,?,?,?)').run(id, pointer.sha256, offset, body);
        }
      });
      return { ok: true, offset, size: body.length };
    },
    sealImport(id, pointer, metadata) {
      key(id);
      if (!/^[a-f0-9]{64}$/.test(pointer?.sha256) || !Number.isSafeInteger(pointer.size) || pointer.size < 0 ||
          pointer.size > 128 * 1024 * 1024 || !metadata || typeof metadata !== 'object') throw Error('Invalid transcript import');
      const old = resolve(id);
      if (old && JSON.parse(old.data).importDigest === pointer.sha256 && JSON.parse(old.data).importSize === pointer.size)
        return { ok: true, durable: true, deleted: !!old.deleted, sha256: pointer.sha256, size: pointer.size };
      if (old?.deleted) return { ok: false, deleted: true };
      const decoded = decodeImport(id, pointer), plan = importPlan(id, pointer, decoded);
      const messages = plan ? null : Array.isArray(decoded) ? decoded : decoded.messages;
      if (!plan && (!Array.isArray(messages) || messages.some(message => !['user', 'assistant'].includes(message?.role)))) throw Error('Invalid migrated transcript');
      transaction(() => {
        if (plan) plan.pages.forEach((page, index) => {
          const saved = db.prepare('SELECT digest,size,count FROM import_pages WHERE replica=? AND manifest=? AND page=?').get(id, pointer.sha256, index);
          if (!saved || saved.digest !== page.sha256 || saved.size !== page.size || saved.count !== page.count)
            throw Error('Transcript pages are incomplete');
        });
        const source = metadata.sourceLocalId ? resolve(metadata.sourceLocalId) : null;
        const deleted = metadata.deleted === true || !!source?.deleted;
        const archived = source ? !!source.archived : metadata.archived === true;
        const data = { ...metadata, id, cached: true, cloud: false, localReplica: true,
          importDigest: pointer.sha256, importSize: pointer.size };
        const revision = Number(db.prepare("INSERT INTO operations(replica,action,actor,created) VALUES(?,'upsert','{}',?)").run(id, Date.now()).lastInsertRowid);
        db.prepare(`INSERT INTO replicas(id,data,updated,catalog_revision,archived,deleted) VALUES(?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET data=excluded.data,catalog_revision=excluded.catalog_revision`)
          .run(id, JSON.stringify(data), Date.parse(metadata.createdAt) || Date.now(), revision,
            archived ? 1 : 0, deleted ? 1 : 0);
        if (deleted) db.prepare('UPDATE replicas SET deleted=1 WHERE id=?').run(id);
        db.prepare('INSERT OR IGNORE INTO aliases VALUES(?,?)').run(id, id);
        deleteTranscript.run(id, id);
        db.prepare('DELETE FROM local_history_version WHERE replica=?').run(id);
        db.prepare('DELETE FROM messages WHERE replica=?').run(id);
        (deleted || plan ? [] : messages).forEach((message, position) => {
          const data = JSON.stringify(message);
          db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(id, position, data, crypto.createHash('sha256').update(data).digest('hex'));
        });
        if (plan && !deleted) db.prepare(`INSERT INTO messages(replica,position,data,digest)
          SELECT replica,row_number() OVER(ORDER BY page,position)-1,data,digest FROM import_messages
          WHERE replica=? AND manifest=?`).run(id, pointer.sha256);
        db.prepare('DELETE FROM import_chunks WHERE replica=?').run(id);
        db.prepare('DELETE FROM import_messages WHERE replica=?').run(id);
        db.prepare('DELETE FROM import_pages WHERE replica=?').run(id);
      });
      return { ok: true, durable: true, sha256: pointer.sha256, size: pointer.size, count: plan ? plan.count : messages.length };
    },
    join(id, aliases) {
      key(id);
      if (!Array.isArray(aliases) || aliases.length > 100) throw Error('Invalid native conversation aliases');
      return transaction(() => {
        const rows = [...new Map([id, ...aliases].map(key).map(exact).filter(Boolean).map(row => [row.id, row])).values()];
        if (!rows.length) return;
        if (rows.some(row => JSON.parse(row.data).cached)) throw Error('Cloud copies cannot be joined to native transcripts');
        // A child runtime may be discovered before its public conversation.
        // Always keep the trusted manifest's public identity as the canonical row.
        let winner = db.prepare('SELECT * FROM replicas WHERE id=?').get(id);
        if (!winner) {
          const seed = rows[0];
          db.prepare('INSERT INTO replicas(id,data,archived,deleted,revision,updated,catalog_revision) VALUES(?,?,?,?,?,?,0)')
            .run(id, JSON.stringify({ ...JSON.parse(seed.data), id }), seed.archived, seed.deleted, seed.revision, seed.updated);
          winner = db.prepare('SELECT * FROM replicas WHERE id=?').get(id);
        }
        if (!rows.some(row => row.id === winner.id)) rows.push(winner);
        if (rows.length === 1) return;
        const lifecycle = rows.slice().sort((a, b) => b.deleted - a.deleted || b.revision - a.revision)[0];
        for (const row of rows) {
          if (row.id === winner.id) continue;
          db.prepare('UPDATE aliases SET replica=? WHERE replica=?').run(winner.id, row.id);
          db.prepare('DELETE FROM messages WHERE replica=?').run(row.id);
          const retired = Number(db.prepare("INSERT INTO operations(replica,action,actor,created) VALUES(?,'delete','{}',?)")
            .run(row.id, Date.now()).lastInsertRowid);
          db.prepare('UPDATE replicas SET deleted=1,revision=?,catalog_revision=? WHERE id=?').run(retired, retired, row.id);
        }
        db.prepare('INSERT INTO aliases(alias,replica) VALUES(?,?) ON CONFLICT(alias) DO UPDATE SET replica=excluded.replica').run(id, id);
        db.prepare('UPDATE replicas SET archived=?,deleted=?,revision=? WHERE id=?')
          .run(lifecycle.archived, lifecycle.deleted, lifecycle.revision, winner.id);
        if (lifecycle.deleted) deleteTranscript.run(winner.id, winner.id);
        const revision = Number(db.prepare("INSERT INTO operations(replica,action,actor,created) VALUES(?,'upsert','{}',?)")
          .run(winner.id, Date.now()).lastInsertRowid);
        db.prepare('UPDATE replicas SET catalog_revision=? WHERE id=?').run(revision, winner.id);
      });
    },
    discardImport(id) {
      key(id);
      return transaction(() => {
        if (db.prepare('SELECT id FROM replicas WHERE id=?').get(id)) return { ok: false, sealed: true };
        for (const table of ['import_chunks', 'import_pages', 'import_messages'])
          db.prepare('DELETE FROM ' + table + ' WHERE replica=?').run(id);
        return { ok: true };
      });
    },
    saveConversationTranscript, conversationTranscript, conversationTranscriptDigest,
    get: id => project(resolve(id)),
    sourceCopies(ids) {
      if (!Array.isArray(ids) || ids.length > 200) throw Error('Invalid source history batch');
      const wanted = [...new Set(ids.map(key))];
      if (!wanted.length) return [];
      return projectPage(db.prepare(`SELECT * FROM replicas WHERE json_extract(data,'$.cached')=1
        AND json_extract(data,'$.source.id') IN (${wanted.map(() => '?').join(',')})`).all(...wanted));
    },
    nativeRows(ids, { includeDeleted = false } = {}) {
      if (!Array.isArray(ids) || ids.length > 200) throw Error('Invalid native history batch');
      const wanted = [...new Set(ids.map(key))];
      if (!wanted.length) return [];
      // Only explicit native identities participate. Download origin locators
      // are deliberately absent from this lookup and remain independent copies.
      return projectPage(db.prepare(`SELECT DISTINCT r.* FROM replicas r JOIN aliases a ON r.id=a.replica
        WHERE a.alias IN (${wanted.map(() => '?').join(',')}) ${includeDeleted === true ? '' : 'AND r.deleted=0'}
        AND coalesce(json_extract(r.data,'$.cached'),0)=0`).all(...wanted));
    },
    remoteLifecycleRows({ account, sourceIds = [], taskIds = [] }) {
      key(account);
      const identities = values => {
        if (!Array.isArray(values) || values.length > 200) throw Error('Invalid remote history batch');
        return [...new Set(values.map(key))];
      };
      const sources = identities(sourceIds), tasks = identities(taskIds), result = new Map();
      // Each lookup uses its own partial index. Do not deserialize transcripts,
      // aliases, or unrelated inventory merely to overlay one remote history page.
      for (const [field, values] of [['source.id', sources], ['taskId', tasks]]) {
        if (!values.length) continue;
        const query = `SELECT id,archived,revision,catalog_revision,
          json_extract(data,'$.source.id') AS source_id,json_extract(data,'$.source.hub') AS hub,
          json_extract(data,'$.taskId') AS task_id FROM replicas WHERE ${REMOTE_LIFECYCLE}
          AND json_extract(data,'$.source.account')=? AND json_extract(data,'$.${field}') IN (${values.map(() => '?').join(',')})`;
        for (const row of db.prepare(query).iterate(account, ...values)) result.set(row.id, {
          id: row.id, source: { id: row.source_id, hub: row.hub }, taskId: row.task_id,
          archived: !!row.archived, replicaRevision: row.revision, revision: row.catalog_revision,
        });
      }
      return [...result.values()];
    },
    lifecycleRows() {
      return db.prepare('SELECT id,archived,deleted,revision,catalog_revision FROM replicas WHERE archived=1 OR deleted=1').all().map(row => ({
        id: row.id, archived: !!row.archived, deleted: !!row.deleted, revision: row.catalog_revision,
        lifecycleRevision: row.revision, localReplica: true,
        historyAliasIds: db.prepare('SELECT alias FROM aliases WHERE replica=? AND alias<>?').all(row.id, row.id).map(item => item.alias),
      }));
    },
    workspace: () => db.prepare("SELECT value FROM metadata WHERE key='workspace'").get().value,
    catalogVersion: () => transaction(() => catalogVersion(true), false),
    catalog(knownRevision, ownership = false, base) {
      // Read the revision, rows and aliases from a single WAL snapshot.
      return transaction(() => readCatalog(knownRevision, ownership, base), false);
    },
    page(options = {}) {
      const localCatalog = this.catalog(options.catalogRevision);
      if (options.workspace !== undefined && options.workspace !== localCatalog.workspace)
        throw Error('Local history workspace changed');
      // Both projections execute in the same worker turn, so lifecycle intent
      // cannot change between membership validation and the visible page.
      const page = this.list({ after: options.after, limit: options.limit, archived: options.archived === true });
      return { ok: true, chats: page.items, next: page.next, localCatalog };
    },
    directory(after = 0, limit = 100) {
      bounded(after, 0, Number.MAX_SAFE_INTEGER); bounded(limit, 100, 200);
      const rows = db.prepare('SELECT * FROM replicas WHERE catalog_revision>? ORDER BY catalog_revision LIMIT ?').all(after, limit + 1);
      const page = rows.slice(0, limit);
      return { items: projectPage(page), cursor: page.at(-1)?.catalog_revision || after, hasMore: rows.length > limit };
    },
    list: options => listPage(options),
    lifecycle(id, action, actor = {}, { preserveCopies = false } = {}) {
      if (!['archive', 'restore', 'delete'].includes(action)) throw Error('Invalid replica operation');
      // Audit fields contain identities only, never tokens or a raw auth object.
      const audit = JSON.stringify({ account: String(actor.account || '').slice(0, 180),
        hub: String(actor.hub || '').slice(0, 1024), device: String(actor.device || '').slice(0, 180) });
      return transaction(() => {
        const row = resolve(id);
        if (!row) throw Error('Local conversation does not exist');
        if (row.deleted && action !== 'delete') throw Error('Deleted local copies require explicit restoration');
        if ((action === 'delete' && row.deleted) || (!row.deleted && action !== 'delete' && !!row.archived === (action === 'archive')))
          return { ok: true, unchanged: true, conversation: project(row) };
        const receipt = db.prepare('INSERT INTO operations(replica,action,actor,created) VALUES(?,?,?,?)').run(row.id, action, audit, Date.now());
        db.prepare('UPDATE replicas SET archived=?,deleted=?,revision=?,catalog_revision=? WHERE id=?')
          .run(action === 'archive' ? 1 : 0, action === 'delete' ? 1 : 0, Number(receipt.lastInsertRowid), Number(receipt.lastInsertRowid), row.id);
        if (action === 'delete') {
          db.prepare('DELETE FROM messages WHERE replica=?').run(row.id);
          db.prepare('DELETE FROM artifact_archive_review WHERE replica=?').run(row.id);
          db.prepare('DELETE FROM device_history WHERE replica=?').run(row.id);
          db.prepare('DELETE FROM history_turn_index WHERE replica=?').run(row.id);
          db.prepare('DELETE FROM history_turn_version WHERE replica=?').run(row.id);
          deleteTranscript.run(row.id, row.id);
        }
        // Migrated copies of this same local source are recovery records, not
        // independent cloud originals. A late import must obey its tombstone.
        if (action === 'delete' && !preserveCopies) {
          // Bind each alias directly so SQLite seeks the expression index;
          // an IN subquery can choose a scan of every active conversation.
          const lookup = db.prepare("SELECT id FROM replicas WHERE deleted=0 AND json_extract(data,'$.sourceLocalId')=?");
          const copies = db.prepare('SELECT alias FROM aliases WHERE replica=?').all(row.id)
            .flatMap(({ alias }) => lookup.all(alias));
          for (const copy of copies) {
            const revision = Number(db.prepare('INSERT INTO operations(replica,action,actor,created) VALUES(?,?,?,?)')
              .run(copy.id, action, audit, Date.now()).lastInsertRowid);
            db.prepare('UPDATE replicas SET deleted=1,revision=?,catalog_revision=? WHERE id=?').run(revision, revision, copy.id);
            db.prepare('DELETE FROM messages WHERE replica=?').run(copy.id);
            deleteTranscript.run(copy.id, copy.id);
          }
        }
        return { ok: true, conversation: project(resolve(row.id)) };
      });
    },
    archiveUpgradePage(after = '') {
      // Page metadata before opening any body. An older desktop can write
      // back to this database: a new digest makes that replica eligible again.
      const rows = db.prepare(`SELECT r.* FROM device_history AS h INDEXED BY device_history_version JOIN replicas AS r ON r.id=h.replica
        LEFT JOIN artifact_archive_review AS v ON v.replica=h.replica
        WHERE r.deleted=0 AND h.replica>? AND (v.digest IS NULL OR v.digest<>h.digest)
        ORDER BY h.replica LIMIT 16`).all(after);
      return projectPage(rows);
    },
    markArchiveReviewed(id, digest) {
      db.prepare(`INSERT INTO artifact_archive_review(replica,digest) SELECT replica,digest FROM device_history
        INDEXED BY device_history_version WHERE replica=? AND digest=? ON CONFLICT(replica) DO UPDATE SET digest=excluded.digest`).run(key(id), digest);
    },
    replyFileIndex(id) {
      return db.prepare(`SELECT turnId,userMessageIndex,relative,answerHash,sha256,length(bytes) AS size
        FROM reply_files WHERE replica=?`).all(key(id));
    },
    replyFileBytes(id, { turnId, relative, sha256, userMessageIndex, answerHash, size }) {
      return db.prepare(`SELECT bytes FROM reply_files WHERE replica=? AND turnId=? AND relative=? AND sha256=?
        AND userMessageIndex=? AND answerHash=? AND length(bytes)=?`)
        .get(key(id), turnId, relative, sha256, userMessageIndex, answerHash, size)?.bytes;
    },
    saveDeviceHistory(id, value, { expectedRevision, expectedTransferId, expectedHistoryDigest, expectedCatalogRevision, transcriptTail, replyFiles } = {}) {
      const data = JSON.stringify(value);
      if (!value || value.deferredHistoryImages || !Array.isArray(value.snapshot?.messages) || !Array.isArray(value.snapshot?.tools) ||
          Buffer.byteLength(data) > 128 * 1024 * 1024) throw Error('Invalid device history snapshot');
      return transaction(() => {
        const row = resolve(id);
        if (!row || row.deleted || expectedRevision !== row.revision) return { ok: false, stale: true };
        if (expectedTransferId !== undefined && (JSON.parse(row.data).deviceTransferId || '') !== expectedTransferId)
          return { ok: false, stale: true };
        if (expectedHistoryDigest !== undefined && (historyVersion.get(row.id)?.digest ?? null) !== expectedHistoryDigest)
          return { ok: false, stale: true };
        if (transcriptTail && expectedTransferId === '' && id === row.id && expectedCatalogRevision === row.catalog_revision &&
            value.coverage?.complete && !value.nativeConflict && !value.historyProtection && !value.imported &&
            !value.coverage.unresolvedTools?.length)
          reconcileNativeTail(id, transcriptTail, value.snapshot);
        const digest = crypto.createHash('sha256').update(data).digest('hex');
        if (historyVersion.get(row.id)?.digest !== digest) images.write(row.id, value, data, digest);
        indexSnapshot(row, value, digest);
        // Private to this database. Never add source text to a transcript,
        // portable bundle, artifact inventory or the replication queue.
        if (replyFiles?.length && id === row.id && expectedTransferId === '' && expectedHistoryDigest !== undefined &&
            !value.historyProtection && !value.imported) {
          const usage = db.prepare('SELECT count(*) AS count, total(length(bytes)) AS size FROM reply_files WHERE replica=?').get(id);
          const insert = db.prepare('INSERT OR IGNORE INTO reply_files VALUES(?,?,?,?,?,?,?)');
          const { MAX_FILES, MAX_BYTES } = require('./portable-workspace');
          for (const file of replyFiles) {
            if (usage.count >= MAX_FILES || usage.size + file.bytes.length > MAX_BYTES) break;
            if (insert.run(id, file.turnId, file.userMessageIndex, file.relative, file.answerHash, file.sha256, file.bytes).changes) {
              usage.size += file.bytes.length;
              usage.count++;
            }
          }
        }
        if (useTailIndex && db.prepare('SELECT digest FROM history_turn_version WHERE replica=?').get(row.id)?.digest !== digest)
          indexTurns(row.id, digest, value.snapshot.messages);
        if (!needsBackup(value.localArtifactHistory))
          this.markArchiveReviewed(row.id, digest);
        return { ok: true, digest };
      });
    },
    deviceHistoryAnchor(id, digest, position) {
      if (!useTailIndex) return null;
      const row = resolve(id);
      if (!row || row.deleted || !Number.isSafeInteger(position) || position < 0 || this.deviceHistoryVersion(id) !== digest) return null;
      if (db.prepare('SELECT digest FROM history_turn_version WHERE replica=?').get(row.id)?.digest !== digest) {
        const saved = this.deviceHistory(row.id, { summary: true });
        transaction(() => indexTurns(row.id, saved.digest, saved.snapshot.messages));
      }
      return db.prepare('SELECT max(position) AS position FROM history_turn_index WHERE replica=? AND position<=?')
        .get(row.id, position).position;
    },
    // Keep the metadata and the external-connection change counter in one SQLite read.
    // A second process can rewrite stored bytes without changing their recorded digest.
    previewGeneration(id, profile, refs) {
      const version = db.prepare(`SELECT h.digest, octet_length(h.data) AS bytes, r.catalog_revision AS catalog,
        r.revision AS lifecycle, v.data_version AS external,
        (SELECT digest FROM conversation_transcript WHERE replica=h.replica ORDER BY position DESC LIMIT 1) AS dialogue
        FROM device_history h INDEXED BY device_history_version JOIN replicas r ON r.id=h.replica CROSS JOIN pragma_data_version v
        WHERE h.replica=? AND r.deleted=0`).get(key(id));
      if (version && refs?.length) version.taskJournals = require('./requirement-runner-history.cjs').generation(profile, refs);
      return version;
    },
    requirementHistoryWindow(id, limit, before, profile, journals, toolBefore) {
      const body = require('./requirement-runner-history.cjs').project(this.deviceHistory(id, { summary: true }), profile, journals);
      return require('./requirement-history-preview.cjs').window(body,
        bounded(limit, 100, 2000), bounded(before, undefined, Number.MAX_SAFE_INTEGER), toolBefore);
    },
    requirementToolDetail(id, toolId, profile, journals) {
      const body = require('./requirement-runner-history.cjs').project(this.deviceHistory(id, { toolId }), profile, journals);
      const tool = body && require('../pi-session/tool-detail').find(body.snapshot.tools, toolId);
      return tool ? { digest: body.digest, tool } : null;
    },
    requirementArtifactHistory(id, expected, options) {
      const body = this.deviceHistory(id, { summary: true });
      if (!body || body.digest !== expected) return null;
      return require('./requirement-history-artifacts.cjs').project(body, options);
    },
    requirementOutputReceipts(root, hub, owner, id) {
      return require('./requirement-delivery-index.cjs').read({ getPath: () => root }, hub, owner, key(id));
    },
    deviceHistoryVersion(id) {
      const row = resolve(id);
      return row && !row.deleted ? historyVersion.get(row.id)?.digest : null;
    },
    deviceHistory(id, options) {
      return transaction(() => {
        const row = resolve(id);
        if (!row || row.deleted) return null;
        return images.load(row.id, options);
      }, false);
    },
    cache(id, messages, { start = 0, expectedRevision, complete = false, onlyIfEmpty = false, runSnapshot } = {}) {
      bounded(start, 0, 1000000000);
      if (!Array.isArray(messages) || (!onlyIfEmpty && messages.length > 200) || (onlyIfEmpty && start !== 0))
        throw Error('Invalid transcript batch');
      if (Buffer.byteLength(JSON.stringify(messages)) > (onlyIfEmpty ? require('./history-message.cjs').MAX_REPLAY_BYTES : 16 * 1024 * 1024))
        throw Error('Transcript batch exceeds local cache limit');
      return transaction(() => {
        const row = resolve(id);
        if (!row || row.deleted || row.revision !== expectedRevision || JSON.parse(row.data).continuedSavedCopy)
          return { ok: false, stale: true };
        if (onlyIfEmpty && db.prepare('SELECT 1 FROM messages WHERE replica=? LIMIT 1').get(row.id))
          return { ok: false, stale: true };
        for (let i = 0; i < messages.length; i++) {
          const message = messages[i];
          if (!message || !['user', 'assistant'].includes(message.role)) throw Error('Invalid conversation message');
          const data = JSON.stringify(message);
          if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw Error('Conversation message exceeds local cache limit');
          const digest = crypto.createHash('sha256').update(data).digest('hex');
          db.prepare(`INSERT INTO messages VALUES(?,?,?,?) ON CONFLICT(replica,position)
            DO UPDATE SET data=excluded.data,digest=excluded.digest WHERE messages.digest<>excluded.digest`)
            .run(row.id, start + i, data, digest);
        }
        if (complete) db.prepare('DELETE FROM messages WHERE replica=? AND position>=?').run(row.id, start + messages.length);
        const metadata = JSON.parse(row.data);
        let capturedRunRef;
        if (complete && runSnapshot?.ref && runSnapshot.ref === metadata.ref && automaticCloudCache(metadata)) {
          const digest = crypto.createHash('sha256');
          let count = 0;
          for (const item of db.prepare('SELECT position,digest FROM messages WHERE replica=? ORDER BY position').iterate(row.id)) {
            if (item.position !== count++) break;
            digest.update(item.digest);
          }
          if (count === runSnapshot.count && digest.digest('hex') === runSnapshot.digest)
            capturedRunRef = runSnapshot.ref;
        }
        if (metadata.capturedRunRef !== capturedRunRef) {
          if (capturedRunRef) metadata.capturedRunRef = capturedRunRef;
          else delete metadata.capturedRunRef;
          db.prepare('UPDATE replicas SET data=? WHERE id=?').run(JSON.stringify(metadata), row.id);
        }
        return { ok: true };
      });
    },
    savedCopyPrefix(id, revision) {
      const row = exact(id);
      if (!row || row.id !== id || row.deleted || row.catalog_revision !== revision ||
          !automaticCloudCache(project(row))) throw Error('历史记录已变化，请重新打开');
      const prefix = { messages: [], tools: [] };
      const { project: projectMessage, MAX_REPLAY_BYTES } = require('./history-message.cjs');
      let bytes = 0;
      for (const entry of db.prepare('SELECT data FROM messages WHERE replica=? ORDER BY position').iterate(id)) {
        bytes += Buffer.byteLength(entry.data);
        if (bytes > MAX_REPLAY_BYTES) throw Error('这条历史超过可载入的大小');
        const item = JSON.parse(entry.data);
        if (item.deleted || !['user', 'assistant'].includes(item.role)) continue;
        // Frozen transcript data cannot introduce local file handles, plugin
        // enrollments, task bindings or pending native operations.
        const { role, text, blocks, sentAt, id: messageId } = item;
        const message = projectMessage({ id: messageId, role, text, blocks, sentAt, done: true });
        for (const tool of item.historyTools || [])
          prefix.tools.push({ ...require('../pi-session/tool-detail').project(tool), after: prefix.messages.length });
        if (item.attachments?.length) message.attachments = item.attachments.map(file => ({ name: file.name, size: file.size }));
        prefix.messages.push(message);
      }
      if (!prefix.messages.length) throw Error('这条历史还没有可读取的正文');
      return { prefix, runRef: JSON.parse(row.data).capturedRunRef };
    },
    messages(id, { after = -1, limit = 100 } = {}) {
      if (!Number.isSafeInteger(after) || after < -1) throw Error('Invalid message cursor');
      bounded(limit, 100, 200);
      const row = resolve(id);
      if (!row || row.deleted) return { items: [], next: null, unavailable: true };
      const page = [];
      let bytes = 0, more = false;
      for (const entry of db.prepare("SELECT position,data FROM messages WHERE replica=? AND position>? AND json_extract(data,'$.deleted') IS NOT 1 ORDER BY position LIMIT ?").iterate(row.id, after, limit + 1)) {
        const size = Buffer.byteLength(entry.data);
        if (page.length >= limit || (page.length && bytes + size > 2 * 1024 * 1024)) { more = true; break; }
        page.push(entry); bytes += size;
      }
      return { items: page.map(r => ({ ...JSON.parse(r.data), position: r.position })),
        next: more ? page.at(-1).position : null };
    },
    changes(after = 0, limit = 100) {
      bounded(after, 0, Number.MAX_SAFE_INTEGER); bounded(limit, 100, 200);
      return db.prepare('SELECT * FROM operations WHERE revision>? ORDER BY revision LIMIT ?').all(after, limit)
        .map(row => ({ ...row, actor: JSON.parse(row.actor) }));
    },
    ack(revision) { bounded(revision, 0, Number.MAX_SAFE_INTEGER); db.prepare('UPDATE operations SET acked=1 WHERE revision=?').run(revision); },
    close() { db.close(); },
  };
}

function createWorker(file) {
  return require('./sqlite-worker-client.cjs').create(path.join(__dirname, 'replica-store-worker.cjs'), { file }, METHODS);
}
module.exports = { create, createWorker, METHODS };
