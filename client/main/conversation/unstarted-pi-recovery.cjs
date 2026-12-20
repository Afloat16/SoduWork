'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { assertNoLinks } = require('../plugin-resources');
const proofs = new WeakMap();

// Pi's SessionManager reserves a UUID and filename in memory. It creates its
// JSONL with 'wx' on the first user or assistant message, before executing tools.
async function stillUnwritten(app, record, part) {
  const { sessionId: id, path: file, piAdmissionVersion } = part;
  if (!path.isAbsolute(file || '') || !path.isAbsolute(record.cwd || '') ||
      file.split(/[\\/]/).includes('..') ||
      !/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) return false;
  const suffix = '_' + id + '.jsonl', filename = path.basename(file);
  if (!filename.endsWith(suffix)) return false;
  const timestamp = filename.slice(0, -suffix.length);
  if (!/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(timestamp)) return false;
  const allocated = Date.parse(timestamp.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
  const idTime = Number.parseInt(id.slice(0, 13).replace('-', ''), 16);
  if (!Number.isFinite(allocated) || new Date(allocated).toISOString().replace(/[:.]/g, '-') !== timestamp ||
      Math.min(allocated, idTime) > Date.now()) return false;
  const base = path.join(app.getPath('userData'), 'pi-agent');
  const encoded = '--' + path.resolve(record.cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--';
  const expected = path.join(base, 'sessions', encoded), directory = path.dirname(file);
  try {
    const [root, actual] = await Promise.all([fs.realpath(base), fs.realpath(directory)]);
    if (path.relative(directory, expected) && path.relative(directory, path.join(root, 'sessions', encoded))) return false;
    if (path.relative(actual, path.join(root, 'sessions', encoded))) return false;
    assertNoLinks(base, expected);
    try { await fs.lstat(file); return false; }
    catch (error) { if (error.code !== 'ENOENT') return false; }
    // A versioned descriptor is written only by clients which durably fence
    // the first send before native admission. Older clients updated 'started'
    // asynchronously: even a created-then-deleted journal must disqualify it.
    if (piAdmissionVersion === 1 || part !== record.active && part.piRetiredUnwritten === 1) return true;
    if (piAdmissionVersion !== undefined) return false;
    const stat = await fs.stat(actual, { bigint: true });
    const start = BigInt(Math.min(allocated, idTime)) * 1000000n;
    // FAT can round directory writes down by two seconds. A rounded stamp in
    // the allocation interval cannot establish which side of it changed.
    const older = ns => ns > 0n && ns + (ns % 1000000n === 0n ? 2000000000n : 0n) < start;
    return stat.isDirectory() && stat.ino !== 0n && older(stat.ctimeNs) && older(stat.mtimeNs);
  } catch { return false; }
}

function applies(record) {
  return record?.deviceHistoryComplete === true && record.originAdapter === 'pi' &&
    record.historyRecovery?.mode === 'device-history' && !record.deviceShared && !record.deviceTransferId &&
    record.active.adapterId === 'pi' && record.active.sessionId !== record.id &&
    record.segments.every(part => part.adapterId === 'pi');
}

// coverage.sources switches to the new active journal once it starts. Retain
// the independent SHA-256 commitments of every frozen source on this desktop.
// They never enter the portable bundle, nor can an import supply these proofs.
function frozen(record, body) {
  if (!applies(record) || !body?.digest || !body.coverage?.complete ||
      body.imported || body.nativeConflict || body.historyProtection) return [];
  const ids = new Set([record.id, ...record.segments.map(part => part.sessionId)]);
  const saved = new Map();
  for (const source of [...(body.localFrozenPiSources || []), ...(body.coverage.sources || [])]) {
    if (!ids.has(source.id) || source.adapterId !== 'pi' || source.dormant ||
        !/^[a-f0-9]{64}$/.test(source.revision)) continue;
    if (saved.has(source.id) && saved.get(source.id).revision !== source.revision) return [];
    saved.set(source.id, { id: source.id, adapterId: 'pi', revision: source.revision,
      ...(Number.isSafeInteger(source.byteLength) ? { byteLength: source.byteLength } : {}) });
  }
  return [...saved.values()];
}

// Startup migration and incremental segment storage mask local model metadata.
// Compare in the storage direction only: never normalize the candidate prefix
// or change the independent replica used to verify the native journals.
function matchesPrefix(prefix, snapshot) {
  if (!prefix?.messages?.length || !Array.isArray(snapshot?.messages) ||
      prefix.messages.length !== snapshot.messages.length ||
      !isDeepStrictEqual(prefix.tools, snapshot.tools)) return false;
  if (isDeepStrictEqual(prefix.messages, snapshot.messages)) return true;
  const { cleanSegmentPrefix } = require('../local-model-privacy.cjs');
  try {
    const stored = cleanSegmentPrefix({ messages: snapshot.messages }, { rememberMissing: false });
    return isDeepStrictEqual(prefix.messages, stored.messages);
  } catch {
    // An unavailable legacy alias cannot prove equality. Keep the read-only view.
    return false;
  }
}

async function verified({ app, session, row, record, sources, guard, matchesRevision, retiredOnly = false, reuse }) {
  const parts = [...record.segments, record.active];
  if (new Set(parts.map(part => part.sessionId)).size !== parts.length) return false;
  const originals = new Map([[record.id, row.path], ...record.segments.map(part => [part.sessionId, part.path])]);
  for (const source of sources) {
    const original = originals.get(source.id);
    if (source.adapterId !== 'pi' || source.dormant || !originals.delete(source.id) ||
        !/^[a-f0-9]{64}$/.test(source.revision)) return false;
    const found = await session.historyEntry(app, source.id, { strict: true });
    guard(found?.entry);
    if (!found?.ok) {
      if (!found?.notFound || !path.isAbsolute(original || '')) return false;
      try { await fs.lstat(original); return false; }
      catch (error) { if (error.code !== 'ENOENT') return false; }
      continue; // The independent checkpoint covers a genuinely absent original.
    }
    if (found.entry?.id !== source.id || !found.entry.path) return false;
    try { if (!await matchesRevision(app, found.entry.path, source)) return false; }
    catch { return false; }
  }
  // The first logical archive need not be in segments[] (including after a
  // real turn on the next Pi runtime). Its native ownership still applies.
  if (originals.has(record.id) && !retiredOnly) return false;
  if (retiredOnly) {
    // Older replicas lack private SHA checkpoints. A successfully read active
    // journal keeps its existing continuation rules. Include current native
    // ownership from the original and uncovered legacy segments in the guard.
    for (const [id] of originals) {
      const part = record.segments.find(segment => segment.sessionId === id);
      if (part?.piRetiredUnwritten === 1 || part?.piAdmissionVersion === 1 && part.started === false) continue;
      const found = await session.historyEntry(app, id, { strict: true });
      guard(found?.entry);
      if (found?.ok ? found.entry?.id !== id : !found?.notFound) return false;
      originals.delete(id);
    }
  }
  for (const part of retiredOnly ? record.segments : parts) {
    if (part !== record.active && !originals.has(part.sessionId)) continue;
    if (part.adapterId !== 'pi' || part.started !== false) return false;
    const found = await session.historyEntry(app, part.sessionId, { strict: true });
    guard(found?.entry);
    if (found?.ok || !found?.notFound || !await stillUnwritten(app, record, part)) return false;
  }
  // A live native handle may still admit work. Its passive desktop viewer
  // only reads the verified history and holds no execution capability.
  if (retiredOnly) return true;
  for (const id of [record.id, ...parts.map(part => part.sessionId)]) {
    const handle = session.findBySessionId?.(id);
    if (!handle || handle.localReplica) continue;
    // An unsent Pi allocation can outlive its window during the release grace
    // period. Only that same idle, admission-fenced handle may be reattached.
    if (handle !== reuse || id !== record.id || handle.sessionId !== id || handle.adapterId !== 'pi' ||
        record.active.piAdmissionVersion !== 1 || handle.nativeSessionId !== record.active.sessionId) return false;
    const switching = require('../agent-runtime/switchable-conversation');
    const snapshot = handle.snapshot();
    if (switching.busy(handle, snapshot) || switching.goalSwitchBlocked(snapshot)) return false;
  }
  return true;
}

// Only the main process can carry this proof from the strict read into the
// runtime switch. A renderer-supplied or transferred object has no capability.
function remember(error, record, recheck) { proofs.set(error, { record, recheck }); }
function covers(error, record) { return Boolean(record && proofs.get(error)?.record === record); }
function carry(source, target) {
  const proof = proofs.get(source);
  if (proof) proofs.set(target, proof);
  return target;
}
async function retire(previous, recovery, fallback) {
  const proof = proofs.get(recovery);
  if (!proof) return previous ? [...previous.segments, previous.active] : fallback;
  if (previous !== proof.record || !await proof.recheck())
    throw Object.assign(Error('执行段已变化，请重新打开会话'), { code: 'NATIVE_HISTORY_CHANGED' });
  return [...previous.segments, { ...previous.active, piRetiredUnwritten: 1 }];
}

module.exports = { applies, frozen, matchesPrefix, verified, stillUnwritten, remember, covers, carry, retire };
