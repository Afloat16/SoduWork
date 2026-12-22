'use strict';

// SQLite worker only. Local history is a passive display projection. Its rows
// can never establish ownership or authorize an action or a new turn.
const crypto = require('node:crypto');
const { display, MAX_MESSAGE_BYTES } = require('./history-message.cjs');
const { conversationTranscriptEntries } = require('./conversation-transcript.cjs');
const { protectedEvidence } = require('./history-evidence.cjs');
const MAX_PAGE_BYTES = 256 * 1024;

// Requirements, private cards and acceptance reviews do not change where the
// conversation began. Nonlocal rows go to the existing scoped reader instead.
const externalFields = ['cached', 'source', 'sourceLocalId', 'sourceSessionId', 'sourceClientId',
  'continuedSavedCopy', 'savedCopyRunRef', 'importedHistory', 'importDigest', 'deviceTransferId',
  'cloud', 'remoteProjection', 'accountProjection', 'accountConversation'];
function isLocalHistoryRow(row) {
  return !!row && !row.deleted && !externalFields.some(name => row[name]) && row.adapterId !== 'account-sync' &&
    (!row.location || row.location === 'local') && (!row.locationMode || row.locationMode === 'local');
}
const external = [
  ...externalFields.map(name => "coalesce(json_extract(data,'$." + name + "'),0) NOT IN (0,'')"),
  "coalesce(json_extract(data,'$.adapterId'),'')='account-sync'",
  ...['location', 'locationMode'].map(name => "coalesce(json_extract(data,'$." + name + "'),0) NOT IN (0,'','local')"),
].join(' OR ');

// Snapshot-only conversations get a rebuildable text index on their next
// native save, never a desktop-wide migration or a write from the read path.
// A join retires a segment without deleting its native snapshot.
const schema = `
  CREATE TABLE IF NOT EXISTS local_history_version(
    replica TEXT PRIMARY KEY REFERENCES device_history(replica) ON DELETE CASCADE,
    digest TEXT NOT NULL, checkpoint TEXT, total INTEGER NOT NULL, partial INTEGER NOT NULL,
    modelName TEXT, modelLabel TEXT, modelProviderId TEXT, previewAccessMode TEXT);
  CREATE TABLE IF NOT EXISTS local_history_text(
    replica TEXT NOT NULL REFERENCES local_history_version(replica) ON DELETE CASCADE,
    position INTEGER NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(replica,position)) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS retire_local_history AFTER UPDATE OF deleted ON replicas WHEN NEW.deleted=1
    BEGIN DELETE FROM local_history_version WHERE replica=NEW.id; END;`;

const string = value => typeof value === 'string' && value.length <= 512 ? value : '';
function modelFields({ modelName, modelLabel, modelProviderId, previewAccessMode } = {}) {
  const result = string(modelName) ? { modelName, modelLabel: string(modelLabel) || modelName, modelProviderId: string(modelProviderId) } : {};
  if (['readonly', 'standard', 'full'].includes(previewAccessMode)) result.previewAccessMode = previewAccessMode;
  return result;
}
function snapshotModel(body) {
  const selection = body.snapshot?.modelSelection;
  return modelFields({ modelName: selection?.name, modelLabel: selection?.model?.label, modelProviderId: selection?.providerId,
    previewAccessMode: body.snapshot?.accessPolicy?.mode });
}
const incomplete = body => !body.coverage?.complete || Boolean(body.nativeConflict || body.nativeReadError || body.taskOutputIncomplete);
const hash = (prior, data) => crypto.createHash('sha256').update(prior).update(data).digest('hex');

function pageOf(id, total, end, rows, expand = false) {
  const items = [];
  const budget = expand ? MAX_MESSAGE_BYTES : MAX_PAGE_BYTES;
  let bytes = 2;
  for (const entry of rows) {
    const position = end - items.length - 1;
    // Never spread the raw message. display() restores a public assistant text
    // block and shortens oversized text without copying private attachments,
    // tool parameters, model credentials or operation grants.
    const message = { role: entry.role, text: entry.text, done: entry.done !== false, id: id + ':' + position, position };
    let { row, size } = display(message, budget - 2, false, { nativePreview: true, wholeNativeMessage: true });
    // An assistant's projected block repeats its text. Expansion only needs a
    // single copy when duplicating the message would exceed the IPC budget.
    if (expand && row.historyDisplayTruncated && message.role === 'assistant' && message.text.length < budget) {
      const plain = Buffer.byteLength(JSON.stringify(message));
      if (plain + 2 <= budget) { row = message; size = plain; }
    }
    if (bytes + size + (items.length ? 1 : 0) > budget) break;
    bytes += size + (items.length ? 1 : 0);
    items.push(row);
    if (expand) break;
  }
  const start = end - items.length;
  return { items: items.reverse(), start, end, total, bytes, next: start || null };
}

function pageReader(db, table) {
  const records = db.prepare(`SELECT item.position,item.data,item.digest,
    CASE WHEN item.position=0 THEN '' ELSE (SELECT digest FROM ${table}
      WHERE replica=item.replica AND position=item.position-1) END AS prior
    FROM ${table} item WHERE item.replica=? AND item.position<? ORDER BY item.position DESC LIMIT ?`);
  // The compact text encoders put role first. Bound the search for an optional
  // turn anchor even on a conversation with a very long run of assistant rows.
  const user = db.prepare(`SELECT position FROM ${table} WHERE replica=? AND position BETWEEN ? AND ?
    AND substr(data,1,14)='{"role":"user"' ORDER BY position DESC LIMIT 1`);
  function* entries(id, end, limit) {
    let position = end;
    for (const item of records.iterate(id, end, limit)) {
      if (item.position !== --position) throw Error('Missing conversation text');
      if (item.prior === null || hash(item.prior, item.data) !== item.digest) throw Error('Conversation text checksum mismatch');
      const entry = JSON.parse(item.data);
      if (!['user', 'assistant'].includes(entry?.role) || typeof entry.text !== 'string') throw Error('Invalid conversation text');
      yield entry;
    }
    if (position !== Math.max(0, end - limit)) throw Error('Missing conversation text');
  }
  return (id, total, before, limit, expand) => {
    const end = Math.min(before ?? total, total);
    const page = pageOf(id, total, end, entries(id, end, limit), expand);
    if (page.start && page.items[0]?.role === 'assistant')
      page.userIndex = user.get(id, Math.max(0, page.start - 64), page.start - 1)?.position;
    page.nextIsUser = end < total && !!user.get(id, end, end);
    return page;
  };
}

function create({ db, exact, transaction, bounded, project, projectPage, readCatalog, listPage, historyVersion, readDeviceHistory }) {
  const externalRows = db.prepare('SELECT * FROM replicas INDEXED BY replica_external_history WHERE ' + external);
  const tip = db.prepare('SELECT position,digest FROM conversation_transcript WHERE replica=? ORDER BY position DESC LIMIT 1');
  const version = db.prepare('SELECT * FROM local_history_version WHERE replica=?');
  const externalVersion = db.prepare('PRAGMA data_version');
  const workspace = db.prepare("SELECT value FROM metadata WHERE key='workspace'");
  const transcriptPage = pageReader(db, 'conversation_transcript');
  const snapshotPage = pageReader(db, 'local_history_text');
  const putVersion = db.prepare(`INSERT INTO local_history_version VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(replica) DO UPDATE SET digest=excluded.digest,checkpoint=excluded.checkpoint,total=excluded.total,partial=excluded.partial,
      modelName=excluded.modelName,modelLabel=excluded.modelLabel,modelProviderId=excluded.modelProviderId,
      previewAccessMode=excluded.previewAccessMode`);
  const putText = db.prepare(`INSERT INTO local_history_text VALUES(?,?,?,?)
    ON CONFLICT(replica,position) DO UPDATE SET digest=excluded.digest,data=excluded.data
      WHERE local_history_text.digest<>excluded.digest`);

  function indexSnapshot(record, body, digest) {
    const id = record.id, prior = version.get(id);
    const row = JSON.parse(record.data);
    if (body.imported || !isLocalHistoryRow(row)) {
      if (prior) db.prepare('DELETE FROM local_history_version WHERE replica=?').run(id);
      return;
    }
    const last = tip.get(id);
    if (prior?.digest === digest && prior.checkpoint === (last?.digest ?? null)) return;
    // Never write a snapshot into the independent dialogue used by recovery.
    // Store only metadata if the dialogue already covers the visible text.
    const stopped = row.workOnly || protectedEvidence(row) || body.historyProtection;
    let visible = !last || stopped || body.snapshot.messages.length > last.position + 1
      ? conversationTranscriptEntries(body.snapshot.messages) : [];
    if (last && !stopped) {
      // Pi can split one answer into many native rows. Only an exact
      // extension of the dialogue establishes additional ordinary turns.
      let prefix = '';
      if (visible.length > last.position + 1) {
        for (let i = 0; i <= last.position; i++) {
          const { role, text } = visible[i];
          prefix = hash(prefix, JSON.stringify({ role, text }));
        }
      }
      if (prefix !== last.digest) visible = [];
    }
    const model = snapshotModel(body);
    putVersion.run(id, digest, last?.digest || null, visible.length, Number(incomplete(body)), model.modelName || null,
      model.modelLabel || null, model.modelProviderId || null, model.previewAccessMode || null);
    let previous = '';
    for (let i = 0; i < visible.length; i++) {
      const data = JSON.stringify(visible[i]);
      previous = hash(previous, data);
      putText.run(id, i, previous, data);
    }
    if (prior?.total > visible.length)
      db.prepare('DELETE FROM local_history_text WHERE replica=? AND position>=?').run(id, visible.length);
  }

  function localHistoryPage(options = {}) {
    return transaction(() => {
      const localCatalog = readCatalog(options.refresh === true ? undefined : options.catalogRevision, false, undefined, true);
      if (options.workspace !== undefined && options.workspace !== localCatalog.workspace)
        throw Object.assign(Error('Local history workspace changed'), { code: 'LOCAL_HISTORY_WORKSPACE_CHANGED' });
      const accountRows = [], rows = externalRows.all();
      for (let i = 0; i < rows.length; i += 200) accountRows.push(...projectPage(rows.slice(i, i + 200)));
      if (localCatalog.items) {
        const excluded = new Set(accountRows.map(row => row.id));
        localCatalog.items = localCatalog.items.filter(item => !excluded.has(item.id));
      }
      const { items: chats, next } = listPage(options, true);
      return { ok: true, chats, next, localCatalog, accountRows };
    }, false);
  }

  function localHistoryWindow(id, { limit: requested, before, ifRevision, expand = false } = {}) {
    if (typeof expand !== 'boolean' || (expand && !before)) throw Error('Invalid message expansion');
    const limit = expand ? 1 : bounded(requested, 40, 2000) || 40;
    bounded(before, undefined, Number.MAX_SAFE_INTEGER);
    const page = transaction(() => {
      // Only native aliases resolve here. An origin locator on a downloaded
      // copy cannot redirect an offline preview to another conversation.
      const row = project(exact(id));
      if (!isLocalHistoryRow(row)) return null;
      const last = tip.get(row.id);
      const digest = historyVersion.get(row.id)?.digest;
      const header = digest && version.get(row.id);
      const indexed = header && header.digest === digest ? header : undefined;
      const pageRevision = hash('', JSON.stringify([
        workspace.get().value, row.id, row.revision, row.replicaRevision, externalVersion.get().data_version,
        last?.position, last?.digest, digest, indexed?.checkpoint, indexed?.total,
      ]));
      if (!expand && ifRevision === pageRevision) return { row, pageRevision, unchanged: true };

      let damaged = false;
      const fromTranscript = () => {
        try {
          return { row, pageRevision, source: 'transcript', ...modelFields(indexed), ...(damaged ? { partial: true } : {}),
            ...transcriptPage(row.id, last.position + 1, before, limit, expand) };
        } catch {
          damaged = true;
        }
      };
      // A local chat can become a requirement after its last independent
      // dialogue checkpoint. Only the native snapshot then receives new turns.
      const preferSnapshot = last && digest && (indexed ? indexed.total && indexed.checkpoint === last.digest :
        row.workOnly || protectedEvidence(row));
      if (last && !preferSnapshot) {
        const result = fromTranscript();
        if (result) return result;
      }
      if (indexed?.total > 0) {
        try {
          return { row, pageRevision, source: 'snapshot', indexed: true, ...modelFields(indexed),
            partial: !!indexed.partial, ...snapshotPage(row.id, indexed.total, before, limit, expand) };
        } catch {
          damaged = true;
        }
      }
      // A legacy or externally changed snapshot may not have an index. Verify
      // exactly this record, with no archive discovery or writes on a read.
      if (digest) {
        try {
          const body = readDeviceHistory(row.id);
          if (body?.imported) return null;
          const visible = conversationTranscriptEntries(body?.snapshot?.messages);
          if (visible.length) {
            const end = Math.min(before ?? visible.length, visible.length);
            const recent = visible.slice(Math.max(0, end - limit), end).reverse();
            const page = pageOf(row.id, visible.length, end, recent, expand);
            const userIndex = visible.findLastIndex((item, i) => i < page.start && item.role === 'user');
            return { row, pageRevision, source: 'snapshot', ...page, ...snapshotModel(body), partial: incomplete(body),
              userIndex: userIndex < 0 ? undefined : userIndex, nextIsUser: visible[end]?.role === 'user' };
          }
        } catch {
          damaged = true;
        }
      }
      if (preferSnapshot) {
        const result = fromTranscript();
        if (result) return result;
      }
      return { row, pageRevision, source: 'missing', damaged, ...pageOf(row.id, 0, 0, []) };
    }, false);
    return expand && page?.end !== before ? null : page;
  }
  return { localHistoryPage, localHistoryWindow, indexSnapshot };
}

module.exports = { create, external, schema, isLocalHistoryRow, pageOf };
