'use strict';

const access = require('./history-access');
const path = require('node:path');
const fs = require('node:fs/promises');
const { mergeNativeEvidence } = require('./history-evidence.cjs');
const { localRow } = require('./requirement-history-preview.cjs');
const segments = require('./runtime-segments');

// A verified replica can be displayed directly even after its journal grows.
// Only use this metadata check to remove a continuation affordance. Strict
// native verification on send remains authoritative for all other outcomes.
async function outgrewReplica(app, row, body) {
  const source = body?.coverage?.sources?.[0];
  if (!row.path || !body?.coverage?.complete || body.coverage.sources?.length !== 1 ||
      source?.adapterId !== 'pi' || source.id !== row.id || body.nativeReadError ||
      body.historyProtection || body.imported) return false;
  try {
    const root = path.join(app.getPath('userData'), 'pi-agent');
    const file = await require('../app-readonly-history.cjs').plainArchivePath(root, row.path);
    const stat = await fs.lstat(file);
    return stat.isFile() && stat.size > require('./device-history-native.cjs').MAX_BYTES;
  } catch { return false; }
}

// A text window is a display projection of one original archive. A manifest
// prefix, a retired segment, or an imported copy needs its normal replay path.
function originalGuard(app, row, actor, cause, lifetime) {
  let evidence = row;
  return function guard(nativeRow) {
    if (lifetime.closed) throw Error('会话已关闭，请重新打开历史');
    if (nativeRow) evidence = mergeNativeEvidence(evidence, nativeRow);
    const current = actor();
    if (!current.readScope || !localRow(evidence) || evidence.workOnly || nativeRow?.workOnly ||
        evidence.historyProtection || (evidence.adapterId || 'pi') !== 'pi') throw cause;
    const local = access.classifyLocal(app, row.id, evidence);
    if (local.kind !== 'ordinary' || local.ids.length !== 1) throw cause;
    const proof = access.assertOriginalPreviewReadable(app, row.id, current, evidence, local);
    const record = segments.read(app, row.id, true);
    if (record && (record.deviceHistoryComplete || record.deviceShared || record.deviceTransferId ||
        record.segments.length || record.active.adapterId !== 'pi' || record.active.sessionId !== row.id)) throw cause;
    return proof;
  };
}

async function open({ app, session, row, resolve, actor, cause, cache }) {
  const lifetime = { closed: false };
  const guard = originalGuard(app, row, actor, cause, lifetime);
  const scope = actor().historyEpoch, key = JSON.stringify(['oversized-pi', row.id, row.path]);
  const generation = JSON.stringify([row.revision, row.replicaRevision]);
  const cached = cache?.get(key, scope, generation);
  let readWindow;
  guard();
  if (cause.oversizedCandidate) {
    // The strict catalog lookup could not project this exact oversized file.
    // An owner check can authorize a generic action, never a history handle.
    await require('./oversized-pi-pages.cjs').create({ app, id: row.id, guard, verifyOnlyPath: row.path });
    await checkRow();
    throw Object.assign(Error('历史超过本机完整保存上限，原档案保持不变'), { code: 'HISTORY_TOO_LARGE' });
  }
  if (cached) {
    const found = await session.historyEntry(app, row.id, { strict: true });
    if (found?.ok && found.entry?.id === row.id && found.entry.path === cached.body.path) {
      try { readWindow = cached.body.rebind(guard, found.entry); }
      catch (error) { if (error.code !== 'NATIVE_HISTORY_CHANGED') throw error; }
    }
    if (!readWindow) cache.discard(key, cached);
  }
  if (!readWindow) {
    readWindow = await require('./oversized-pi-pages.cjs').create({ app, session, id: row.id, guard });
    // Include decoded text, sparse offsets and JS object overhead in the cache
    // charge. Only reuse a physically identifiable, unchanged source.
    if (readWindow.reusableOnDisk) cache?.set(key, scope, generation, 8 * 1024 * 1024, null, readWindow);
  }
  const assertCurrent = readWindow.assertCurrent;
  async function checkRow() {
    const latest = await resolve();
    if (!latest || latest.deleted || latest.id !== row.id || latest.path !== row.path ||
        latest.replicaRevision !== row.replicaRevision || latest.revision !== row.revision)
      throw Error('会话归属已变化，请重新打开历史');
    guard(latest);
  }
  const view = await require('./local-history-view.cjs').create({
    row: { ...row, historyContentState: 'partial' }, historyPreview: true, previewReasonCode: 'HISTORY_TOO_LARGE',
    previewReason: '这条会话的历史超过完整保存上限，当前可分页查看对话文字。请新建会话继续工作。',
    async readWindow(limit, end) {
      const page = await readWindow(limit, end);
      await checkRow();
      assertCurrent();
      return page;
    },
  });
  for (const name of ['snapshot', 'uiSnapshot', 'historyRow', 'hasPresentedInputAttachment']) {
    const original = view[name];
    view[name] = (...args) => { assertCurrent(); return original(...args); };
  }
  const load = view.loadHistory;
  view.loadHistory = async options => {
    const page = await load(options);
    await checkRow();
    assertCurrent();
    return page;
  };
  if (guard()?.retiredRegistration) view.verifyIndependentDraft = async () => { await checkRow(); assertCurrent(); };
  const close = view.close;
  view.close = async () => { lifetime.closed = true; return close(); };
  return view;
}

module.exports = { open, outgrewReplica };
