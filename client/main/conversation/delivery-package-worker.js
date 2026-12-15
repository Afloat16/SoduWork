'use strict';
// No model, credentials or network in the worker. Capture immutable files,
// then release the turn before compression, CRC and upload have finished.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const active = new Set();
if (!isMainThread && workerData?.kind === 'soduwork-delivery-package') {
  const session = { cwd: workerData.cwd, sessionId: workerData.sessionId,
    snapshot: () => workerData.snapshot,
    inFlight: () => workerData.inFlight, taskTitle: workerData.taskTitle,
    sessionTitle: workerData.sessionTitle };
  require('./delivery-package').prepare(session, workerData.ids, {
    ...workerData.options, onCaptured: captured => parentPort.postMessage({ captured }),
  }).then(result => {
    if (result.bytes) {
      const bytes = Uint8Array.from(result.bytes);
      parentPort.postMessage({ result: { ...result, bytes } }, [bytes.buffer]);
    } else parentPort.postMessage({ result });
  }).catch(error => parentPort.postMessage({ error: String(error.message || error), code: error.code }));
}
async function capture(session, ids, options = {}) {
  const runtime = require('./artifact-runtime');
  let frozenSource, cwd, indexed;
  if (options.mateSource) {
    frozenSource = options.mateSource;
    cwd = options.mateRoot;
  } else if (Array.isArray(ids) && ids.some(id => typeof id === 'string' && id.startsWith('version:'))) {
    const { items, reader, root } = await runtime.resolveVersionGroup(session, ids);
    cwd = root;
    frozenSource = { items: items.map(({ relative, title, handoffFiles }) => ({ relative, title, handoffFiles })),
      files: reader.packageFiles(items.length === 1 ? items[0] : undefined) };
  } else {
    cwd = require('./delivery-workspace.cjs').root(session.cwd, session.deliveryWorkspace);
    indexed = await runtime.snapshotAsync(session);
  }
  if (active.size >= 2) return Promise.reject(Error('其他成果正在整理，当前文件已保留，可稍后重试保存'));
  let resolveCapture, rejectCapture, resolvePayload, rejectPayload;
  const captured = new Promise((resolve, reject) => { resolveCapture = resolve; rejectCapture = reject; });
  const payload = new Promise((resolve, reject) => { resolvePayload = resolve; rejectPayload = reject; });
  // A worker can fail after capture, before the upload queue reaches it.
  payload.catch(() => {});
  let worker, timer, frozen = false, settled = false;
  const finish = (error, result) => {
    if (settled) return;
    settled = true; clearTimeout(timer);
    // Abrupt termination during zlib initialization can abort Electron itself
    // (close before init). Reject/cancel the request immediately, but let this
    // bounded worker finish native compression and exit naturally. Keep its
    // concurrency slot until exit so cancelled jobs cannot accumulate.
    worker?.unref();
    if (error) { rejectCapture(error); rejectPayload(error); }
    else {
      const value = { ...result, ...(result.bytes ? { bytes: Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength) } : {}) };
      if (!frozen) resolveCapture({ ...value, payload });
      resolvePayload(value);
    }
  };
  try {
    worker = new Worker(__filename, { workerData: { kind: 'soduwork-delivery-package',
      cwd, sessionId: session.sessionId, ids,
      snapshot: { status: session.snapshot?.()?.status }, inFlight: Boolean(session.inFlight?.()),
      taskTitle: String(session.taskTitle || ''),
      sessionTitle: String(session.historyRow?.()?.title || ''),
      options: { snapshot: indexed, frozen: frozenSource, mateWebsite: options.mateWebsite, listedAt: options.listedAt,
        listedManifestRevision: options.listedManifestRevision, expectedRevision: options.expectedRevision,
        metadataOnly: options.metadataOnly, maxOutputBytes: options.maxOutputBytes,
        completedTurn: Boolean(options.completedTurn), turnSince: options.turnSince || 0 } } });
    active.add(worker);
    timer = setTimeout(() => finish(Error('成果整理较慢，文件已保留，可稍后重试保存')), options.completedTurn ? 2000 : 120000);
    worker.on('message', message => {
      if (message.error) finish(Object.assign(Error(message.error), { code: message.code }));
      else if (message.captured && !frozen && !settled) {
        frozen = true; clearTimeout(timer);
        timer = setTimeout(() => finish(Error('成果打包超时，文件已保留，可稍后重试')), 120000);
        resolveCapture({ ...message.captured, payload, cancel: () => finish(Error('成果保存已取消')) });
      } else if (message.result) finish(null, message.result);
    });
    worker.once('error', finish);
    worker.once('exit', () => { active.delete(worker); if (!settled) finish(Error('成果整理已结束，文件已保留，可重试保存')); });
  } catch (error) { finish(error); }
  return captured;
}
async function prepare(session, ids, options) { return (await capture(session, ids, options)).payload; }
module.exports = { capture, prepare };
