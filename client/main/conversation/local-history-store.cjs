'use strict';

// SQLite worker only. Local history is a passive display projection. Its rows
// can never establish ownership or authorize an action or a new turn.
const crypto = require('node:crypto');
const { display, MAX_MESSAGE_BYTES } = require('./history-message.cjs');
const { conversationTranscriptEntries, presentation, entriesDigest } = require('./conversation-transcript.cjs');
const { protectedEvidence } = require('./history-evidence.cjs');
const { legacyAutomationTitle, repairPersistedTitle } = require('../pi-session/session-helpers');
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
  CREATE TABLE IF NOT EXISTS local_history_badge(
    replica TEXT PRIMARY KEY REFERENCES replicas(id) ON DELETE CASCADE,
    scope TEXT NOT NULL, adapterId TEXT NOT NULL, cwd TEXT NOT NULL, activePath TEXT NOT NULL, missing INTEGER NOT NULL,
    modelName TEXT, modelLabel TEXT, modelProviderId TEXT, previewAccessMode TEXT);
  CREATE TRIGGER IF NOT EXISTS retire_local_badge AFTER UPDATE OF deleted ON replicas WHEN NEW.deleted=1
    BEGIN DELETE FROM local_history_badge WHERE replica=NEW.id; END;
  CREATE TABLE IF NOT EXISTS local_history_version(
    replica TEXT PRIMARY KEY REFERENCES device_history(replica) ON DELETE CASCADE,
    digest TEXT NOT NULL, checkpoint TEXT, total INTEGER NOT NULL, partial INTEGER NOT NULL,
    modelName TEXT, modelLabel TEXT, modelProviderId TEXT, previewAccessMode TEXT);
  CREATE TABLE IF NOT EXISTS local_history_text(
    replica TEXT NOT NULL REFERENCES local_history_version(replica) ON DELETE CASCADE,
    position INTEGER NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(replica,position)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS local_history_plain(
    replica TEXT PRIMARY KEY REFERENCES local_history_version(replica) ON DELETE CASCADE,
    digest TEXT NOT NULL);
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
const displayEntries = snapshot => conversationTranscriptEntries(snapshot?.messages,
  { includePresentation: true, turnMetrics: snapshot?.turnMetrics, tools: snapshot?.tools });

function pageOf(id, total, end, rows, expand = false) {
  const items = [], metrics = new Map();
  const budget = expand ? MAX_MESSAGE_BYTES : MAX_PAGE_BYTES;
  let bytes = 2;
  for (const entry of rows) {
    const position = end - items.length - 1;
    // Never spread the raw message. display() restores a public assistant text
    // block and shortens oversized text without copying private attachments,
    // tool parameters, model credentials or operation grants.
    const message = { role: entry.role, text: entry.text, done: entry.done !== false, id: id + ':' + position, position };
    const { elapsedMs, outcome, incomplete, ...fields } = presentation(entry);
    if (incomplete) message.done = false;
    Object.assign(message, fields);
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
    if (elapsedMs !== undefined || outcome) metrics.set(position, {
      ...(elapsedMs !== undefined ? { elapsedMs } : {}), ...(outcome ? { outcome } : {}),
    });
    if (expand) break;
  }
  const start = end - items.length;
  items.reverse();
  const page = { items, start, end, total, bytes, next: start || null };
  if (metrics.size) {
    let fromMessage = start;
    page.turnMetrics = [];
    for (const item of items) {
      if (item.role === 'user') fromMessage = item.position;
      const metric = metrics.get(item.position);
      if (metric) page.turnMetrics.push({ fromMessage, toMessage: item.position, ...metric });
    }
  }
  return page;
}

function pageReader(db, table) {
  const metadata = table === 'conversation_transcript' ? 'item.presentation' : 'NULL';
  const records = db.prepare(`SELECT item.position,item.data,item.digest,${metadata} AS presentation,
    CASE WHEN item.position=0 THEN '' ELSE (SELECT digest FROM ${table}
      WHERE replica=item.replica AND position=item.position-1) END AS prior
    FROM ${table} item WHERE item.replica=? AND item.position<? ORDER BY item.position DESC LIMIT ?`);
  // The compact text encoders put role first. Bound the search for an optional
  // turn anchor even on a conversation with a very long run of assistant rows.
  const user = db.prepare(`SELECT position FROM ${table} WHERE replica=? AND position BETWEEN ? AND ?
    AND substr(data,1,14)='{"role":"user"' ORDER BY position DESC LIMIT 1`);
  const size = db.prepare(`SELECT octet_length(data) AS bytes FROM ${table} WHERE replica=? AND position=?`);
  function* entries(id, end, limit, legacy) {
    let position = end;
    for (const item of records.iterate(id, end, limit)) {
      if (item.position !== --position) throw Error('Missing conversation text');
      if (item.prior === null || hash(item.prior, item.data) !== item.digest) throw Error('Conversation text checksum mismatch');
      const entry = JSON.parse(item.data);
      if (!['user', 'assistant'].includes(entry?.role) || typeof entry.text !== 'string') throw Error('Invalid conversation text');
      if (item.presentation) {
        try { entry.presentation = JSON.parse(item.presentation); }
        catch { /* A damaged display hint never invalidates verified dialogue. */ }
      }
      if (!entry.presentation && legacy) entry.presentation = legacy(position, entry, table);
      yield entry;
    }
    if (position !== Math.max(0, end - limit)) throw Error('Missing conversation text');
  }
  return (id, total, before, limit, expand, legacy) => {
    const end = Math.min(before ?? total, total);
    const page = pageOf(id, total, end, entries(id, end, limit, legacy), expand);
    if (page.start && page.items[0]?.role === 'assistant') {
      page.userIndex = user.get(id, Math.max(0, page.start - 64), page.start - 1)?.position;
      if (page.userIndex !== undefined && size.get(id, page.userIndex)?.bytes <= MAX_PAGE_BYTES) {
        try {
          const [anchor] = entries(id, page.userIndex + 1, 1, legacy);
          page.turnStartedAt = presentation(anchor).sentAt;
        } catch { /* An off-page anchor is optional. */ }
      }
    }
    page.nextIsUser = end < total && !!user.get(id, end, end);
    return page;
  };
}

function create({ db, exact, transaction, bounded, project, projectPage, readCatalog, listPage, historyVersion, readDeviceHistory }) {
  const externalRows = db.prepare('SELECT * FROM replicas INDEXED BY replica_external_history WHERE ' + external);
  const tip = db.prepare('SELECT position,digest,presentation FROM conversation_transcript WHERE replica=? ORDER BY position DESC LIMIT 1');
  const snapshotSize = db.prepare('SELECT octet_length(data) AS bytes FROM device_history WHERE replica=?');
  const version = db.prepare('SELECT * FROM local_history_version WHERE replica=?');
  // A display choice can change without changing the transcript digest. Keep
  // it out of replica metadata, portable snapshots and the execution path.
  const badge = db.prepare(`SELECT modelName,modelLabel,modelProviderId,previewAccessMode,missing FROM local_history_badge
    WHERE replica=? AND scope=? AND adapterId=? AND cwd=? AND activePath=?`);
  const putBadge = db.prepare('INSERT OR REPLACE INTO local_history_badge VALUES(?,?,?,?,?,?,?,?,?,?)');
  const dropBadge = db.prepare('DELETE FROM local_history_badge WHERE replica=?');
  function saveBadge(row, value) {
    if (!value || !isLocalHistoryRow(row)) return dropBadge.run(row.id);
    const model = modelFields(value);
    const key = [row.id, value.scope, row.adapterId, row.cwd, value.activePath];
    const previous = badge.get(...key);
    const missing = Number(value.missing === true);
    if (previous?.missing === missing && JSON.stringify(modelFields(previous)) === JSON.stringify(model)) return;
    putBadge.run(...key, missing, model.modelName || null, model.modelLabel || null, model.modelProviderId || null,
      model.previewAccessMode || null);
  }
  const plain = db.prepare('SELECT digest FROM local_history_plain WHERE replica=?');
  const externalVersion = db.prepare('PRAGMA data_version');
  const workspace = db.prepare("SELECT value FROM metadata WHERE key='workspace'");
  const transcriptPage = pageReader(db, 'conversation_transcript');
  const snapshotPage = pageReader(db, 'local_history_text');
  const hint = db.prepare('SELECT presentation FROM conversation_transcript WHERE replica=? AND position=?');
  const setHint = db.prepare('UPDATE conversation_transcript SET presentation=? WHERE replica=? AND position=?');
  const putVersion = db.prepare(`INSERT INTO local_history_version VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(replica) DO UPDATE SET digest=excluded.digest,checkpoint=excluded.checkpoint,total=excluded.total,partial=excluded.partial,
      modelName=excluded.modelName,modelLabel=excluded.modelLabel,modelProviderId=excluded.modelProviderId,
      previewAccessMode=excluded.previewAccessMode`);
  const putText = db.prepare(`INSERT INTO local_history_text VALUES(?,?,?,?)
    ON CONFLICT(replica,position) DO UPDATE SET digest=excluded.digest,data=excluded.data
      WHERE local_history_text.digest<>excluded.digest`);

  // A native tool or timing receipt can arrive after the last text checkpoint.
  // Only enrich an identical dialogue. A repeated prompt with a different
  // timestamp or a conflicting terminal state belongs to a different attempt.
  function enrichTail(id, last, visible) {
    const user = visible.findLastIndex(entry => entry.role === 'user');
    if (user < 0 || user === last.position || visible.at(-1).done === false || entriesDigest(visible) !== last.digest) return;
    const updates = [];
    for (const position of [user, last.position]) {
      const entry = visible[position], incoming = entry.presentation;
      let prior;
      try { prior = presentation({ role: entry.role, presentation: JSON.parse(hint.get(id, position).presentation) }); }
      catch { return; }
      if (Object.keys(prior).some(key => prior[key] !== incoming[key])) return;
      if (Object.keys(incoming).length > Object.keys(prior).length) updates.push(position);
    }
    for (const position of updates) {
      const fields = visible[position].presentation;
      if (position === last.position && (fields.stopReason || fields.outcome || fields.incomplete)) fields.nativeReceipt = true;
      setHint.run(JSON.stringify(fields), id, position);
    }
  }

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
    const mayEnrich = last && !stopped && !incomplete(body) && body.snapshot.messages.length >= last.position + 1 &&
      snapshotSize.get(id)?.bytes <= MAX_MESSAGE_BYTES;
    let visible = !last || stopped || mayEnrich || body.snapshot.messages.length > last.position + 1
      ? displayEntries(body.snapshot) : [];
    if (last && !stopped) {
      if (mayEnrich && visible.length === last.position + 1) enrichTail(id, last, visible);
      // Pi can split one answer into many native rows. Only an exact
      // extension of the dialogue establishes additional ordinary turns.
      if (visible.length <= last.position + 1 || entriesDigest(visible.slice(0, last.position + 1)) !== last.digest) visible = [];
    }
    const model = snapshotModel(body);
    putVersion.run(id, digest, last?.digest || null, visible.length, Number(incomplete(body)), model.modelName || null,
      model.modelLabel || null, model.modelProviderId || null, model.previewAccessMode || null);
    // Only skip the authorized preview when this exact snapshot is known to
    // contain no additional records. Older writers have no such marker.
    if (body.snapshot.tools?.length || body.localArtifactHistory || body.snapshot.messages.some(message =>
      message?.attachments?.length || message?.historyTools?.length || message?.plugins?.length)) {
      db.prepare('DELETE FROM local_history_plain WHERE replica=?').run(id);
    } else {
      db.prepare('INSERT OR REPLACE INTO local_history_plain VALUES(?,?)').run(id, digest);
    }
    let previous = '';
    for (let i = 0; i < visible.length; i++) {
      const data = JSON.stringify(visible[i]);
      previous = hash(previous, data);
      putText.run(id, i, previous, data);
    }
    if (prior?.total > visible.length)
      db.prepare('DELETE FROM local_history_text WHERE replica=? AND position>=?').run(id, visible.length);
  }

  // Only stale 40-character dispatch labels need a lookup before the native
  // refresh. Read one indexed, checksum-verified message, never the archive.
  function restoreAutomationTitle(row) {
    if (row.title !== legacyAutomationTitle || row.customTitle) return;
    for (const read of [transcriptPage, snapshotPage]) {
      try {
        const first = read(row.id, 1, 1, 1, false).items[0];
        if (first?.role === 'user') row.title = repairPersistedTitle(row.title, first.text);
        return;
      } catch { /* Older records may have only one of the two text indexes. */ }
    }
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
      for (const row of chats) {
        restoreAutomationTitle(row);
        delete row.historyBadge;
        if (!options.badgeScope || typeof row.adapterId !== 'string' || typeof row.cwd !== 'string' || row.workOnly ||
            require('./requirement-history-preview.cjs').eligible(row)) continue;
        const activePath = row.runtimeConversationId ? row.path : '';
        if (typeof activePath !== 'string' || row.runtimeConversationId && !activePath) continue;
        const saved = badge.get(row.id, options.badgeScope, row.adapterId, row.cwd, activePath);
        if (saved) row.historyBadge = { ...modelFields(saved), missing: saved.missing === 1 };
      }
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
      if (!before) restoreAutomationTitle(row);
      const last = tip.get(row.id);
      const digest = historyVersion.get(row.id)?.digest;
      const header = digest && version.get(row.id);
      const indexed = header && header.digest === digest ? header : undefined;
      const hasDetails = digest ? plain.get(row.id)?.digest !== digest || (last?.digest ?? null) !== indexed?.checkpoint
        : Boolean(row.path || row.cwd || row.runtimeConversationId || row.deviceHistory);
      const pageRevision = hash('', JSON.stringify([
        workspace.get().value, row.id, row.revision, row.replicaRevision, externalVersion.get().data_version,
        last?.position, last?.digest, last?.presentation, digest, indexed?.checkpoint, indexed?.total, hasDetails,
      ]));
      if (!expand && ifRevision === pageRevision) return { row, pageRevision, unchanged: true };

      let damaged = false;
      // Old text indexes have no timing or terminal markers. Only consult a
      // small, verified on-device snapshot of this chat, never a native runtime.
      let fallback, matchesTranscript;
      function legacy(position, entry, table) {
        if (!fallback) {
          fallback = [];
          if (!digest || snapshotSize.get(row.id)?.bytes > MAX_MESSAGE_BYTES) return;
          try {
            const body = readDeviceHistory(row.id);
            if (body && !body.imported && !body.nativeConflict) fallback = displayEntries(body.snapshot);
          } catch { /* Legacy metadata is optional. */ }
        }
        if (table === 'conversation_transcript') {
          // Equal reply text alone cannot associate a receipt with a turn.
          matchesTranscript ??= fallback.length === last.position + 1 && entriesDigest(fallback) === last.digest;
          if (!matchesTranscript) return;
        }
        const saved = fallback[position];
        if (saved?.role === entry.role && saved.text === entry.text) return saved.presentation;
      }
      const fromTranscript = () => {
        try {
          return { row, pageRevision, hasDetails, source: 'transcript', ...modelFields(indexed), ...(damaged ? { partial: true } : {}),
            ...transcriptPage(row.id, last.position + 1, before, limit, expand, legacy) };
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
          return { row, pageRevision, hasDetails, source: 'snapshot', indexed: true, ...modelFields(indexed),
            partial: !!indexed.partial, ...snapshotPage(row.id, indexed.total, before, limit, expand, legacy) };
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
          const visible = displayEntries(body?.snapshot);
          if (visible.length) {
            const end = Math.min(before ?? visible.length, visible.length);
            const recent = visible.slice(Math.max(0, end - limit), end).reverse();
            const page = pageOf(row.id, visible.length, end, recent, expand);
            const userIndex = visible.findLastIndex((item, i) => i < page.start && item.role === 'user');
            return { row, pageRevision, hasDetails, source: 'snapshot', ...page, ...snapshotModel(body), partial: incomplete(body),
              userIndex: userIndex < 0 ? undefined : userIndex, turnStartedAt: visible[userIndex]?.presentation.sentAt,
              nextIsUser: visible[end]?.role === 'user' };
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
  return { localHistoryPage, localHistoryWindow, indexSnapshot, saveBadge };
}

module.exports = { create, external, schema, isLocalHistoryRow, pageOf };
