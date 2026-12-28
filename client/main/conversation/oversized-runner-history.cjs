'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const metadata = require('./metadata-snapshot.cjs');
const access = require('./history-access');
const { localRow } = require('./requirement-history-preview.cjs');
const { streamKey } = require('../agent-runtime/runner-messages');
const { epoch } = require('./message-time');

const WINDOW = 2 * 1024 * 1024, RPC_BUDGET = 4 * 1024 * 1024;
const normalLimit = () => 200;
const terminal = new Set(['done', 'failed', 'interrupted', 'stopped']);
const unavailable = () => Object.assign(Error('无法核验这条本机执行记录，请检查原档案'), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
const changed = () => Object.assign(Error('执行记录已变化，请重新打开历史'), { code: 'NATIVE_HISTORY_CHANGED' });
const tooLarge = () => Object.assign(Error('历史超过本机完整保存上限，原档案保持不变'), { code: 'HISTORY_TOO_LARGE' });
const sources = new WeakMap();
const stamp = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const sameFile = (a, b) => a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

function location(app, ref, complete = false) {
  if (typeof app?.getPath !== 'function' || !/^[a-zA-Z0-9_-]{1,128}$/.test(ref)) return null;
  // runner-runtime pins the desktop subprocess data root to this profile and
  // removes any inherited SODUWORK_DATA_ROOT. Never discover other installations.
  const root = app.getPath('userData');
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  const directory = path.join(root, 'runner', 'data', 'local-runs', ref);
  const file = path.join(directory, 'events.jsonl'), metaFile = path.join(directory, 'meta.json');
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw unavailable(); }
  if (!stat.isFile() || stat.isSymbolicLink()) throw unavailable();
  if (complete ? stat.size === 0n || stat.size > WINDOW : stat.size <= RPC_BUDGET) return null;
  try { assertNoLinks(root, file); } catch { throw unavailable(); }
  if (stat.nlink !== 1n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw unavailable();
  return { root, file, metaFile, stat };
}

function source(app, ref, cli, complete = false) {
  const archive = location(app, ref, complete);
  if (!archive) return null;
  const { root, metaFile } = archive;
  let receipt, meta;
  try {
    receipt = metadata.read(root, metaFile);
    meta = JSON.parse(receipt.bytes.toString('utf8'));
  } catch { throw unavailable(); }
  if (receipt.stat.nlink !== 1n || !Number.isSafeInteger(meta?.seq) || meta.seq < 1) throw unavailable();
  if (meta.ref !== ref || meta.cli !== cli || typeof meta.taskId !== 'string' || !meta.taskId.startsWith('chat-'))
    throw Object.assign(unavailable(), { historyAccessFailure: true });
  // Mirror runner_event_scope.is_local, including the deterministic desktop
  // allocation used before explicit local-vs-Hub routing was persisted.
  const local = Object.hasOwn(meta, 'eventDestination') ? meta.eventDestination === 'local' :
    require('../agent-runtime/runner-adapter').runnerRefForDispatch('chat:' + meta.taskId + ':' + cli) === ref;
  if (!local) throw Object.assign(unavailable(), { historyAccessFailure: true });
  const unfinishedGoal = meta.goalContract && !['completed', 'disabled'].includes(meta.goalState?.status);
  const busy = !terminal.has(meta.state) || meta.detached || meta.goalUserPending || unfinishedGoal || meta.failureKind === 'history_storage';
  if (busy)
    throw Object.assign(Error('本机执行记录尚未稳定，请稍后重新打开会话'), { code: 'RUNNER_HISTORY_BUSY' });
  const goal = meta.conversationMode === 'goal' || Boolean(meta.goalContract || meta.goalState);
  return { ...archive, revision: receipt.revision, seq: meta.seq, goal };
}

async function assertFits(app, ref, cli, guard = () => {}) {
  const archive = location(app, ref);
  if (!archive) return normalLimit;
  const handle = await fs.promises.open(archive.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const chunk = Buffer.allocUnsafe(64 * 1024), limit = require('./device-history-native.cjs').MAX_BYTES;
  const compact = archive.stat.size > limit && require('./runner-compact-bytes.cjs').create();
  const ends = [];
  let total = 0, seq = 0, pageBytes = 0, length = 0;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(opened, archive.stat)) throw changed();
    for (let pos = 0; pos < Number(opened.size);) {
      if (pos % (1024 * 1024) === 0) guard();
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos);
      if (!bytesRead) throw changed();
      const bytes = chunk.subarray(0, bytesRead);
      if (compact) {
        try { total = compact.write(bytes); } catch { throw unavailable(); }
        if (total > limit) break;
      }
      for (let at = 0; at < bytesRead;) {
        const newline = bytes.indexOf(10, at);
        if (newline < 0) { length += bytesRead - at; break; }
        const frame = length + newline - at;
        if (pageBytes && pageBytes + frame > RPC_BUDGET) { ends.push(seq); pageBytes = 0; }
        seq++; pageBytes += frame;
        length = 0; at = newline + 1;
      }
      pos += bytesRead;
    }
    guard();
    const current = location(app, ref);
    if (!current || stamp(current.stat) !== stamp(archive.stat) ||
        stamp(await handle.stat({ bigint: true })) !== stamp(opened)) throw changed();
    if (compact && total <= limit) {
      try { total = compact.write(Buffer.alloc(0), true); } catch { throw unavailable(); }
    }
    if (total > limit) {
      const error = tooLarge();
      const owned = source(app, ref, cli);
      if (!owned || stamp(owned.stat) !== stamp(current.stat)) throw changed();
      sources.set(error, owned);
      throw error;
    }
    if (length) throw unavailable();
    // Bound bytes per page. A large supported event stands alone, while
    // small events before and after it retain normal 200-event batches.
    return after => {
      const current = location(app, ref);
      if (!current || stamp(current.stat) !== stamp(archive.stat)) throw changed();
      const end = ends.find(end => end > after);
      return end === undefined ? 200 : Math.min(200, end - after);
    };
  } finally { await handle.close(); }
}

function authorize(app, row, actor) {
  const local = access.classifyLocal(app, row.id, row);
  if (!localRow(row) || row.workOnly || (row.path && row.path !== row.id) ||
      !access.isDeviceChat(row, local) || local.ids.length !== 1) throw unavailable();
  const record = require('./runtime-segments').read(app, row.id, true);
  if (record && (record.deviceHistoryComplete || record.deviceShared || record.deviceTransferId ||
      record.segments.length || record.active.adapterId !== row.adapterId || record.active.sessionId !== row.id)) throw unavailable();
  return access.assertDeviceReadable(app, row.id, actor, row, local);
}

async function settledBoot(ref, guard) {
  const key = 'dispatch:' + ref;
  let reply;
  try {
    // A keyless probe can trigger a full historical reclaim. This form checks
    // the live queues for this ref without asking the Runner to parse events.
    reply = await require('../agent-runtime/runner-dispatch-absence.cjs').admissionStatus(
      require('../runner-runtime'), { ref, admissionKey: key }, 5000);
  } catch { /* An offline Runner cannot establish current admission state. */ }
  guard();
  const data = reply?.data;
  return reply?.ok === true && data?.admissionKey === key && data.admissionDurable === true &&
    (!data.ref || data.ref === ref) && !data.queued && !['queued', 'starting', 'running'].includes(data.state) &&
    typeof data.bootId === 'string' && data.inflight === false && data.localWorkPending === false && data.localAdmissionsPending === false
    ? data.bootId : '';
}
async function settled(ref, guard) { return Boolean(await settledBoot(ref, guard)); }

function bindDraft(view, app, row) {
  const manifests = require('./runtime-segments');
  function segments() {
    const record = manifests.read(app, row.id, true);
    return (record ? [...record.segments, record.active] : [{ sessionId: row.id, adapterId: row.adapterId }])
      .map(part => [part.sessionId, part.adapterId]);
  }
  const parts = segments(), runners = parts.filter(([, cli]) => cli && cli !== 'pi');
  if (!runners.length) return view;
  const revision = JSON.stringify(parts);
  // Queue admission can precede the first archive write. Recheck every native
  // segment on the same Runner boot at the moment the user transfers the folder.
  view.verifyHistoryDraft = async guard => {
    const verify = () => {
      guard();
      if (JSON.stringify(segments()) !== revision) throw changed();
    };
    verify();
    let boot;
    for (const [id, cli] of runners) {
      if (!source(app, id, cli)) {
        // The keyed admission lookup does not reclaim or inspect a native run.
        // Small or missing archives can use the regular one-event status probe.
        const history = require('../agent-runtime/runner-dispatch-absence.cjs');
        const reply = await history.historyPage(require('../runner-runtime'), { ref: id, since: 0, limit: 1 }, 5000);
        verify();
        const data = reply?.data;
        if (!history.missingArchive(reply, id) && !(reply?.ok && data?.ok !== false && data?.ref === id &&
            terminal.has(data.status || data.state) && !data.detached && !data.canStop && data.deviceTransfer?.quiescent !== false)) throw unavailable();
      }
      const current = await settledBoot(id, verify);
      if (!current || boot && current !== boot) throw Error('原执行段仍在运行或执行队列状态尚未确认，请稍后重新打开会话');
      boot = current;
    }
  };
  return view;
}

async function sample(handle, original, tail, guard, complete = false) {
  const size = Number(original.stat.size), length = Math.min(size, WINDOW);
  const start = tail ? size - length : 0;
  const bytes = Buffer.allocUnsafe(length);
  for (let pos = 0; pos < length;) {
    const read = await handle.read(bytes, pos, Math.min(64 * 1024, length - pos), start + pos);
    if (!read.bytesRead) throw changed();
    pos += read.bytesRead;
  }
  guard();
  const messages = [], streams = new Map();
  let seen = 0, after = tail ? null : 0, user = false;
  // The file is larger than this window, so drop a possibly partial first
  // line at the tail and a possibly partial final line at the head.
  let pos = tail ? bytes.indexOf(10) + 1 : 0;
  if ((tail || complete) && bytes[length - 1] !== 10) throw unavailable();
  if (tail && pos === 0) return { messages: [] };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  while (pos < length) {
    const end = bytes.indexOf(10, pos);
    if (end < 0) break;
    const raw = bytes.subarray(pos, end);
    pos = end + 1;
    if (!complete && raw.length > 256 * 1024) {
      if (!tail) break;
      // Resume only at a new, contiguous suffix reaching the terminal cursor.
      messages.length = 0; streams.clear(); user = false; after = null; continue;
    }
    let event;
    try { event = JSON.parse(decoder.decode(raw)); } catch { throw unavailable(); }
    if (!Number.isSafeInteger(event?.seq) || event.seq < 1 || after !== null && event.seq !== after + 1 ||
        event.seq > original.seq || typeof event.kind !== 'string') throw unavailable();
    after = event.seq;
    if (++seen % 128 === 0) { await new Promise(resolve => setImmediate(resolve)); guard(); }
    if (event.kind === 'user') {
      user = true; streams.clear();
      const text = event.full ?? event.text;
      if (typeof text === 'string' && text)
        messages.push({ id: 'runner:' + event.seq, role: 'user', text, sentAt: epoch(event.sentAt) || epoch(event.at) });
    } else if (user && !original.goal && ['say', 'text'].includes(event.kind)) {
      const text = event.full ?? event.text;
      if (typeof text !== 'string') continue;
      const key = streamKey(event);
      let message = streams.get(key);
      if (!message) {
        message = { id: 'runner:' + event.seq, role: 'assistant', text: '' };
        streams.set(key, message); messages.push(message);
      }
      if (text || event.delta) message.text = event.delta ? message.text + text : text;
      message.done = event.done === true || (complete || event.kind === 'say') && !event.streamId && !event.delta && event.done !== false;
      message.completedAt = epoch(event.completedAt) || epoch(event.at);
    }
  }
  if ((complete || tail && after !== null) && after !== original.seq) throw unavailable();
  const clean = require('../agent-runtime/assistant-text.cjs').clean;
  const protocol = require('../agent-runtime/protocol-guard');
  const visible = messages.filter(message => {
    if (message.role !== 'assistant') return true;
    if (!message.done) return false;
    message.text = protocol.inspect(clean(message.text), { final: true }).text;
    return Boolean(message.text);
  });
  return { messages: visible, start, length, digest: crypto.createHash('sha256').update(bytes).digest('hex') };
}

// A pre-index desktop chat can have only its original local Runner journal.
// Read a complete, stationary, single-segment archive or leave recovery to
// the caller. This path never probes the Runner or grants a continuation.
async function readDesktopMessages(app, row, guard = () => {}) {
  if (!localRow(row) || !require('./local-history-store.cjs').isLocalHistoryRow(row) ||
      typeof row.id !== 'string' || row.workOnly || row.path && row.path !== row.id || row.historyAliasIds?.length)
    return [];
  const { id, adapterId } = row;
  const supported = require('../agent-runtime/runtime-catalog').runnerRuntimes().some(item => item.id === adapterId);
  if (!supported && adapterId !== 'claude' && adapterId !== 'harness2') return [];
  const single = () => {
    const record = require('./runtime-segments').read(app, id, true);
    return !record || !record.deviceHistoryComplete && !record.deviceShared && !record.deviceTransferId &&
      !record.segments.length && record.active.adapterId === adapterId && record.active.sessionId === id;
  };
  let cancelled;
  const check = () => {
    try { guard(); } catch (error) { cancelled = error; throw error; }
  };
  check();
  try {
    const archive = source(app, id, adapterId, true);
    if (!archive || archive.goal || !single()) return [];
    const handle = await fs.promises.open(archive.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameFile(opened, archive.stat) || stamp(opened) !== stamp(archive.stat)) return [];
      const page = await sample(handle, archive, false, check, true);
      if (stamp(await handle.stat({ bigint: true })) !== stamp(opened)) return [];
      check();
      const latest = source(app, id, adapterId, true);
      if (!latest || latest.file !== archive.file || latest.revision !== archive.revision ||
          stamp(latest.stat) !== stamp(opened) || !single()) return [];
      return page.messages.map(({ role, text, sentAt, completedAt }) => ({ role, text,
        ...(sentAt ? { sentAt } : {}), ...(completedAt ? { completedAt } : {}) }));
    } finally { await handle.close(); }
  } catch (error) {
    if (cancelled) throw cancelled;
    return [];
  } finally { check(); }
}

async function open({ app, row, resolve, actor, cause }) {
  let closed = false, witness;
  const guard = () => {
    if (closed) throw changed();
    return authorize(app, row, actor());
  };
  guard();
  const archive = source(app, row.id, row.adapterId);
  const checked = sources.get(cause);
  if (!archive || !checked || checked.file !== archive.file || checked.revision !== archive.revision ||
      stamp(checked.stat) !== stamp(archive.stat)) throw unavailable();
  function assertCurrent() {
    guard();
    const latest = source(app, row.id, row.adapterId);
    if (!latest || latest.revision !== archive.revision || stamp(latest.stat) !== stamp(archive.stat)) throw changed();
    // Some filesystems retain every exposed timestamp across a same-size
    // rewrite. Recheck only the bounded bytes from which this view was built.
    if (witness && (process.platform === 'win32' || latest.stat.ino === 0n || latest.stat.ctimeNs % 1000000n === 0n)) {
      const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
      const fd = fs.openSync(archive.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        if (!sameFile(fs.fstatSync(fd, { bigint: true }), latest.stat)) throw changed();
        for (let pos = 0; pos < witness.length;) {
          const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, witness.length - pos), witness.start + pos);
          if (!count) throw changed();
          hash.update(buffer.subarray(0, count)); pos += count;
        }
        if (hash.digest('hex') !== witness.digest) throw changed();
      } finally { fs.closeSync(fd); }
    }
  }
  const handle = await fs.promises.open(archive.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let messages;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(opened, archive.stat)) throw changed();
    witness = await sample(handle, archive, true, guard);
    if (!witness.messages.length) witness = await sample(handle, archive, false, guard);
    messages = witness.messages;
    if (stamp(await handle.stat({ bigint: true })) !== stamp(opened)) throw changed();
    assertCurrent();
  } finally { await handle.close(); }
  async function checkRow() {
    const latest = await resolve();
    if (!latest || latest.deleted || latest.id !== row.id || latest.adapterId !== row.adapterId ||
        latest.path !== row.path || latest.revision !== row.revision || latest.replicaRevision !== row.replicaRevision) throw changed();
    authorize(app, latest, actor()); assertCurrent();
  }
  await checkRow();
  const confirmed = await settled(row.id, guard);
  const view = await require('./local-history-view.cjs').create({
    row: { ...row, historyContentState: 'partial' }, historyPreview: true, canForkOnDevice: true,
    previewReasonCode: confirmed ? 'HISTORY_TOO_LARGE' : 'RUNNER_HISTORY_BUSY',
    previewReason: '历史超过本机完整保存上限，当前仅显示原档开头或结尾可核验的对话文字。' +
      (confirmed ? '可新建会话继续工作。' : '执行队列状态尚未确认。'),
    async readWindow(limit, before = messages.length) {
      await checkRow();
      const end = Math.min(before, messages.length), start = Math.max(0, end - limit);
      return { items: messages.slice(start, end), start, end, total: messages.length, nextIsUser: messages[end]?.role === 'user' };
    },
  });
  for (const key of ['snapshot', 'uiSnapshot', 'historyRow', 'hasPresentedInputAttachment']) {
    const original = view[key];
    view[key] = (...args) => { assertCurrent(); return original(...args); };
  }
  const load = view.loadHistory;
  view.loadHistory = async options => { const page = await load(options); await checkRow(); return page; };
  if (guard()?.sharedOnDevice) view.verifyIndependentDraft = checkRow;
  const close = view.close;
  view.close = async () => { closed = true; messages.length = 0; return close(); };
  return bindDraft(view, app, row);
}

module.exports = { assertFits, open, settled, bindDraft, readDesktopMessages };
