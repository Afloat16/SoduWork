'use strict';

const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { isTrusted } = require('./access-control/preferences');
const { safeFilename } = require('./attachment-files');
const { accountId, fetchWithDeviceAuthRetry } = require('./device-auth-request');

const key = /^[A-Za-z0-9_-]{1,128}$/;
const channels = { download: 'library-download-remote', progress: 'library-download-progress', reveal: 'library-download-reveal' };
const messages = {
  INVALID: '下载信息无效，请重新打开资料库后再试',
  STALE_SCOPE: '账号、服务或窗口已变化，请重新打开资料库',
  AUTH: '无法下载，请检查登录状态和文件访问权限',
  NOT_FOUND: '文件已不存在或无法访问',
  SERVER: '服务器暂时无法提供文件，请重试',
  NETWORK: '下载连接中断，请检查网络后重试',
  INCOMPLETE: '下载内容不完整，请重试',
  SAVE_FAILED: '无法保存文件，请检查目标目录权限和磁盘空间后重试',
  UNSAFE_PATH: '所选位置无法保存资料，请选择其他文件夹',
  RECEIPT_EXPIRED: '文件位置已失效，请检查保存位置',
  IN_PROGRESS: '文件正在下载，请稍候',
};
const retryable = new Set(['SERVER', 'NETWORK', 'INCOMPLETE', 'SAVE_FAILED']);

function failure(kind) {
  return Object.assign(new Error(messages[kind]), { downloadKind: kind });
}
function result(kind) {
  return { ok: false, code: kind === 'STALE_SCOPE' ? 'STALE_TASK_SCOPE' : 'LIBRARY_DOWNLOAD_' + kind, message: messages[kind], retryable: retryable.has(kind) };
}
function route(input) {
  if (typeof input?.id !== 'string' || !key.test(input.id)) throw failure('INVALID');
  const id = encodeURIComponent(input.id);
  if (input.member == null) return { endpoint: '/library/items/' + id + '/download', filename: input.filename };
  const member = input.member.path;
  if (typeof member !== 'string' || !member || member.length > 4096 || /[\\\x00-\x1f\x7f]/.test(member) ||
      /^[A-Za-z]:/.test(member) || member.split('/').some(part => !part || part === '.' || part === '..')) throw failure('INVALID');
  const parts = member.split('/');
  return {
    endpoint: input.member.archive === true ? '/library/items/' + id + '/archive/file?path=' + encodeURIComponent(member)
      : '/deliveries/' + id + '/files/' + parts.map(encodeURIComponent).join('/'),
    filename: parts.at(-1),
  };
}
function lengthOf(response) {
  const encoding = response.headers.get('content-encoding');
  const header = response.headers.get('content-length');
  if (encoding && encoding.toLowerCase() !== 'identity' || !header || !/^\d+$/.test(header)) return null;
  const total = Number(header);
  return Number.isSafeInteger(total) ? total : null;
}
function httpFailure(status) {
  if ([401, 403].includes(status)) return failure('AUTH');
  if ([404, 410].includes(status)) return failure('NOT_FOUND');
  if (status === 429 || status >= 500) return failure('SERVER');
  return failure('INVALID');
}

async function checkFile(file, allowMissing = false) {
  const parent = path.dirname(file);
  const base = path.parse(parent).root;
  let current = base;
  for (const piece of path.relative(base, parent).split(path.sep).filter(Boolean)) {
    current = path.join(current, piece);
    if (!(await fs.lstat(current)).isDirectory()) throw failure('SAVE_FAILED');
  }
  try {
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) throw failure('SAVE_FAILED');
    return stat;
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    throw error;
  }
}
const sameFile = (left, right) => left && right && left.dev === right.dev && left.ino === right.ino &&
  left.birthtimeNs === right.birthtimeNs;

async function reserve(dir, filename, guard) {
  const extension = path.extname(filename);
  const name = path.basename(filename, extension);
  for (let number = 0; ; number++) {
    const destination = path.join(dir, number ? name + ' (' + number + ')' + extension : filename);
    guard();
    let handle;
    try { handle = await fs.open(destination, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    try { return { destination, stat: await handle.stat({ bigint: true }) }; }
    finally { await handle.close(); }
  }
}

async function publish(temporary, reservation, expected, guard, signal) {
  const { destination, stat } = reservation;
  const assertOwned = async () => {
    const current = await checkFile(destination);
    guard();
    if (!sameFile(stat, current)) throw failure('SAVE_FAILED');
    return current;
  };
  if ((await assertOwned()).size !== 0n) throw failure('SAVE_FAILED');
  try { await fs.rename(temporary, destination); return; }
  catch (error) { if (error.code !== 'EXDEV') throw error; }

  // Some managed Windows volumes refuse adjacent-file renames. Write through
  // the reserved inode so a fallback or cleanup cannot overwrite another file.
  const handle = await fs.open(destination, 'r+');
  try {
    if (!sameFile(stat, await handle.stat({ bigint: true })) || (await assertOwned()).size !== 0n) throw failure('SAVE_FAILED');
    reservation.copyStarted = true;
    await pipeline(createReadStream(temporary), handle.createWriteStream(), { signal });
  } finally { await handle.close(); }
  const verification = await fs.open(destination, 'r');
  try {
    const current = await verification.stat({ bigint: true });
    if (!sameFile(stat, current) || current.size !== BigInt(expected.size)) throw failure('SAVE_FAILED');
    const hash = createHash('sha256');
    for await (const chunk of verification.createReadStream({ signal })) hash.update(chunk);
    const saved = await assertOwned();
    if (saved.size !== current.size || saved.mtimeNs !== current.mtimeNs ||
        hash.digest('hex') !== expected.sha256) throw failure('SAVE_FAILED');
  } finally { await verification.close(); }
}

function install({ app, ipcMain, BrowserWindow, shell, deviceAuth = require('./device-auth'),
  fetchAuthenticated = fetchWithDeviceAuthRetry, trusted = isTrusted }) {
  const windows = new WeakMap();

  function stateFor(sender) {
    let state = windows.get(sender);
    if (state) return state;
    state = { controller: new AbortController(), receipts: new Map(), active: new Set() };
    const invalidate = () => {
      state.controller.abort(failure('STALE_SCOPE'));
      state.controller = new AbortController();
      state.receipts.clear();
      state.active = new Set();
    };
    sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) invalidate();
    });
    sender.once('destroyed', invalidate);
    sender.on('render-process-gone', invalidate);
    windows.set(sender, state);
    return state;
  }

  function capture(event, input = {}, remote = false) {
    if (!trusted(event)) throw failure('STALE_SCOPE');
    const sender = event.sender;
    const frame = event.senderFrame;
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed() || win.webContents !== sender) throw failure('STALE_SCOPE');
    const identity = deviceAuth.identity(app), owner = deviceAuth.localOwner(app);
    if (!identity || !owner) throw failure('AUTH');
    if (input.owner && input.owner !== owner ||
        input.hub !== undefined && input.hub !== identity.hub ||
        input.clientId !== undefined && input.clientId !== identity.clientId) throw failure('STALE_SCOPE');
    const state = stateFor(sender);
    let admitted = { identity, signal: deviceAuth.lifetimeSignal(identity) };
    if (remote) {
      try { admitted = deviceAuth.requestAdmission(app, identity); }
      catch { throw failure('AUTH'); }
      if (!admitted.identity?.session) throw failure('AUTH');
      if (input.userId !== undefined && input.userId !== accountId(admitted.identity)) throw failure('STALE_SCOPE');
    }
    const signal = AbortSignal.any([state.controller.signal, admitted.signal].filter(Boolean));
    return {
      identity: admitted.identity, state, signal,
      guard() {
        if (signal.aborted || !trusted(event) || sender.mainFrame !== frame || win.isDestroyed() ||
            BrowserWindow.fromWebContents(sender) !== win || deviceAuth.localOwner(app) !== owner) throw failure('STALE_SCOPE');
      },
      send(receipt) {
        sender.send(channels.progress, receipt);
      },
    };
  }

  async function tracked(event, input, remote, operation) {
    let scope;
    try {
      if (typeof input?.requestId !== 'string' || !key.test(input.requestId)) throw failure('INVALID');
      scope = capture(event, input, remote);
      scope.guard();
      const active = scope.state.active;
      if (active.has(input.requestId)) return result('IN_PROGRESS');
      active.add(input.requestId);
      try {
        let prior;
        const progress = (phase, received = 0, total = null) => {
          scope.guard();
          if (prior?.phase === phase && prior?.received === received && prior?.total === total) return;
          prior = { phase, received, total };
          scope.send({ requestId: input.requestId, ...prior });
        };
        const complete = async destination => {
          scope.guard();
          const stat = await checkFile(destination);
          scope.guard();
          const receipt = randomUUID(), receipts = scope.state.receipts;
          if (receipts.size >= 128) receipts.delete(receipts.keys().next().value);
          receipts.set(receipt, { destination, stat, guard: scope.guard });
          return { ok: true, filename: path.basename(destination), receipt };
        };
        return await operation(scope, progress, complete);
      } finally {
        active.delete(input.requestId);
      }
    } catch (error) {
      if (scope) { try { scope.guard(); } catch { return result('STALE_SCOPE'); } }
      if (['LOCAL_LIBRARY_FILE_MISSING', 'LOCAL_LIBRARY_NOT_FOUND'].includes(error.code)) return result('NOT_FOUND');
      if (error.code === 'STALE_TASK_SCOPE') return result('STALE_SCOPE');
      if (error.code === 'LOCAL_LIBRARY_UNSAFE_PATH') return result('UNSAFE_PATH');
      return result(error.downloadKind || 'SAVE_FAILED');
    }
  }

  ipcMain.handle(channels.download, (event, input) => tracked(event, input, true, async (scope, progress, complete) => {
    const { endpoint, filename } = route(input);
    const hub = new URL(scope.identity.hub);
    if (!['https:', 'http:'].includes(hub.protocol) || hub.username || hub.password || hub.search || hub.hash) throw failure('INVALID');
    const url = hub.href.replace(/\/+$/, '') + '/api/v1' + endpoint;
    const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(120000)]);
    let response, temporary, reservation, published = false;
    try {
      progress('downloading');
      try {
        response = await fetchAuthenticated(scope.identity, url, {
          method: 'GET', redirect: 'error', signal, headers: { 'Accept-Encoding': 'identity' },
        });
      } catch { throw failure('NETWORK'); }
      scope.guard();
      if (response.status !== 200) throw httpFailure(response.status);
      const total = lengthOf(response);
      if (!response.body && total !== 0) throw failure('INCOMPLETE');
      progress('downloading', 0, total);
      const dir = await fs.realpath(app.getPath('downloads'));
      const name = safeFilename(typeof filename === 'string' ? filename : '', '资料');
      const stagingPath = path.join(dir, '.soduwork-download-' + randomUUID() + '.tmp');
      await checkFile(stagingPath, true);
      scope.guard();
      const handle = await fs.open(stagingPath, 'wx', 0o600);
      temporary = stagingPath;
      let received = 0, last = 0;
      const hash = createHash('sha256');
      const copy = new Transform({
        transform(chunk, _encoding, done) {
          try {
            received += chunk.length;
            if (total !== null && received > total) throw failure('INCOMPLETE');
            hash.update(chunk);
            if (Date.now() - last >= 100) {
              progress('downloading', received, total);
              last = Date.now();
            }
            done(null, chunk);
          } catch (error) { done(error); }
        },
      });
      try {
        await pipeline(response.body ? Readable.fromWeb(response.body) : Readable.from([]),
          copy, handle.createWriteStream(), { signal });
      } catch (error) {
        if (error.downloadKind) throw error;
        if (['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EIO', 'EEXIST', 'ENOENT'].includes(error.code)) throw failure('SAVE_FAILED');
        if (total !== null && received < total && !signal.aborted) throw failure('INCOMPLETE');
        throw failure('NETWORK');
      } finally { await handle.close(); }
      if (total !== null && received !== total) throw failure('INCOMPLETE');
      progress('saving', received, total);
      reservation = await reserve(dir, name, scope.guard);
      await publish(temporary, reservation, { size: received, sha256: hash.digest('hex') }, scope.guard, signal);
      published = true;
      return await complete(reservation.destination);
    } finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
      if (temporary) await fs.unlink(temporary).catch(() => {});
      if (reservation && !published) {
        const current = await checkFile(reservation.destination, true).catch(() => null);
        if (sameFile(reservation.stat, current) && (reservation.copyStarted || current.size === 0n)) {
          await fs.unlink(reservation.destination).catch(() => {});
        }
      }
    }
  }));

  ipcMain.handle(channels.reveal, async (event, input) => {
    try {
      const scope = capture(event);
      const record = scope.state.receipts.get(input?.receipt);
      if (!record) return result('RECEIPT_EXPIRED');
      record.guard();
      const current = await checkFile(record.destination);
      scope.guard();
      record.guard();
      if (!sameFile(record.stat, current)) return result('RECEIPT_EXPIRED');
      shell.showItemInFolder(record.destination);
      return { ok: true };
    } catch (error) { return result(error.downloadKind === 'STALE_SCOPE' ? 'STALE_SCOPE' : 'RECEIPT_EXPIRED'); }
  });

  return {
    trackLocal(event, input, exportFile) {
      return tracked(event, input, false, async (scope, progress, complete) => {
        const exported = await exportFile(scope.guard, () => progress('saving'));
        if (exported.cancelled) return exported;
        return { ...exported, ...await complete(exported.path) };
      });
    },
  };
}

module.exports = { install };
