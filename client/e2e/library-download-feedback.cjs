'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { pathToFileURL } = require('node:url');
const electron = require('electron');

if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[name];
  const result = require('node:child_process').spawnSync(electron, [__filename], {
    env, windowsHide: true, stdio: 'inherit', timeout: 90000
  });
  process.exit(result.status ?? 1);
}

const { app, BrowserWindow, ipcMain } = electron;
app.on('window-all-closed', () => {});
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-library-download-e2e-'));
app.setPath('userData', profile);
const downloadDir = path.join(profile, 'downloads');
fs.mkdirSync(downloadDir);
app.setPath('downloads', downloadDir);
const panelDir = path.join(__dirname, '../components/panels');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
let hub;
const js = source => win.webContents.executeJavaScript(source);
const select = selector => `document.querySelector(${JSON.stringify(selector)})`;
const click = selector => js(`${select(selector)}.click(); void 0`);
async function until(condition) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await js(condition)) return;
    await wait(35);
  }
  throw Error('Timed out: ' + condition);
}
async function openDownload(id) {
  await click(`[data-library-menu-toggle="item-${id}"]`);
  await click(`[data-library-download="${id}"]`);
}
const notice = '.library-download-notice';
const action = '.library-download-notice-action';
const status = '[data-library-download-status="remote-one"]';

async function verifyNativeBridge() {
  const body = Buffer.from('实际落盘的资料字节');
  const clientId = 'library-feedback-fixture';
  const userId = 'isolated-account';
  const sessionToken = Buffer.from(JSON.stringify({ typ: 'device', cid: clientId, uid: userId })).toString('base64url') + '.fixture';
  hub = createServer((request, response) => {
    if (request.url !== '/api/v1/library/items/remote-one/download' || request.headers.authorization !== 'Device ' + sessionToken) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { 'Content-Length': body.length }).end(body);
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const identity = { hub: 'http://127.0.0.1:' + hub.address().port, clientId, session: sessionToken };
  const signal = new AbortController().signal;
  const revealed = [];
  require('../main/library-download.cjs').install({
    app, ipcMain, BrowserWindow,
    shell: { showItemInFolder: target => revealed.push(target) },
    deviceAuth: {
      identity: () => identity, localOwner: () => 'owner-fixture',
      requestAdmission: () => ({ identity, signal }), lifetimeSignal: () => signal
    }
  });
  win.destroy();
  const client = path.join(__dirname, '..'), page = path.join(client, 'desk.html');
  win = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(client, 'preload.js'), contextIsolation: true, sandbox: true, partition: 'library-download-ipc-test' }
  });
  win.webContents.session.protocol.handle('file', request => request.url === pathToFileURL(page).href
    ? new Response('<!doctype html><title>Library download IPC fixture</title>', { headers: { 'Content-Type': 'text/html' } })
    : new Response('', { status: 404 }));
  await win.loadFile(page);
  const request = { id: 'remote-one', filename: '真实资料.txt', hub: identity.hub, clientId, userId,
    requestId: 'native-bridge-smoke' };
  const result = await js(`(async () => {
    window.nativeProgress = [];
    const unsubscribe = soduWorkAPI.onLibraryDownloadProgress(event => nativeProgress.push(event));
    try { return await soduWorkAPI.downloadLibraryRemote(${JSON.stringify(request)}); }
    finally { unsubscribe(); }
  })()`);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(fs.readFileSync(path.join(downloadDir, result.filename)), body);
  const events = await js('nativeProgress');
  assert(events.some(event => event.requestId === request.requestId && event.phase === 'saving' && event.received === body.length));
  assert.deepEqual(await js(`soduWorkAPI.revealLibraryDownload(${JSON.stringify({ receipt: result.receipt })})`), { ok: true });
  assert.deepEqual(revealed, [path.join(downloadDir, '真实资料.txt')]);
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    show: false, width: 1200, height: 800,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  await win.loadFile(path.join(__dirname, 'fixtures/library.html'));
  await win.webContents.insertCSS(['library-downloads.css', 'library-preview-pane.css', '../workspace/file-open.css'].map(file =>
    fs.readFileSync(path.join(panelDir, file), 'utf8')).join('\n'));
  await js(`
    window.downloadFixture = { scope: 'owner-a', calls: [], revealed: [], autoTimers: new Map(), nextAutoTimer: 1000000 };
    const fixture = window.downloadFixture;
    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeClearTimeout = window.clearTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 8000) return nativeSetTimeout(callback, delay, ...args);
      const id = fixture.nextAutoTimer++;
      fixture.autoTimers.set(id, { callback, args });
      return id;
    };
    window.clearTimeout = id => {
      if (!fixture.autoTimers.delete(id)) nativeClearTimeout(id);
    };
    fixture.fireAutoTimer = () => {
      const next = fixture.autoTimers.entries().next();
      if (next.done) return false;
      const [id, timer] = next.value;
      fixture.autoTimers.delete(id);
      timer.callback(...timer.args);
      return true;
    };
    window.soduWorkAPI = {
      onLibraryDownloadProgress(cb) { fixture.progress = cb; return () => {}; },
      async revealLibraryDownload(request) { fixture.revealed.push(request); return { ok: true }; }
    };
    const now = new Date().toISOString();
    const item = (id, filename) => ({ id, title: filename, filename, size: 100, kind: 'document', backend: 'local', updatedAt: now, createdAt: now });
    window.SoduWorkAPI = {
      taskStorageKey: () => fixture.scope,
      listLibrary: async () => ({ files: [], folders: [], items: [item('remote-one', '资料一.txt'), item('local-two', '资料二.txt')] }),
      getLibraryStorageStatus: async () => ({ storage: { local: { available: true }, remote: { available: false } } }),
      downloadLibraryItem(id, filename, member, options) {
        return new Promise(finish => fixture.calls.push({ id, filename, member, requestId: options.requestId, finish }));
      },
      readLibraryContent: async () => ({ content: 'Fixture preview', preview: { encoding: 'UTF-8' } })
    };
    void 0;
  `);
  for (const file of ['library-file-icons', 'panels-library-dialogs', 'library-preview-html',
    'library-preview-archive', 'library-downloads', 'library-preview-pane', 'panels-library']) {
    await js(fs.readFileSync(path.join(panelDir, file + '.js'), 'utf8') + '\nvoid 0;');
  }
  await js('openLibraryPanel()');
  await click('[data-library-view=list]');
  await openDownload('remote-one');
  await until(`${select(status)} && !${select(status)}.hidden && downloadFixture.calls.length === 1`);
  await js('window.originalDownloadRow = document.querySelector(\'[data-library-download-status="remote-one"]\').closest("article"); void 0');
  await js('downloadFixture.progress({ requestId: downloadFixture.calls[0].requestId, phase: "downloading", received: 1024, total: null }); void 0');
  assert.equal(await js(`${select(status + ' progress')}.hasAttribute('value')`), false);
  await js('downloadFixture.progress({ requestId: downloadFixture.calls[0].requestId, phase: "downloading", received: 42 * 1024, total: 100 * 1024 }); void 0');
  assert.match(await js(`${select(status)}.textContent`), /42%/);
  assert.match(await js(`${select(status)}.textContent`), /42.*KB/i);
  assert.equal(await js(`${select(status)}.closest('article') === window.originalDownloadRow`), true);
  await openDownload('remote-one');
  assert.equal(await js('downloadFixture.calls.length'), 1);
  await click('[data-library-view=grid]');
  assert.match(await js(`${select(status)}.textContent`), /42%/);

  await openDownload('local-two');
  await js('closeLibraryPanel(); downloadFixture.calls[0].finish({ok: true, filename: "资料一 (1).txt", receipt: "saved-1"}); void 0');
  await until(`${select(notice)}?.textContent.includes('资料一 (1).txt')`);
  assert.equal(await js(`${select(action)}.textContent`), '打开文件位置');
  await until('downloadFixture.autoTimers.size === 1');
  await js('downloadFixture.calls[1].finish({ok: false, message: "网络断开", retryable: true}); void 0');
  assert.match(await js(`${select(notice)}.textContent`), /资料一/);

  await js(`${select('.library-download-notices')}.dispatchEvent(new MouseEvent('mouseenter')); void 0`);
  assert.equal(await js('downloadFixture.autoTimers.size'), 0);
  assert.equal(await js('downloadFixture.fireAutoTimer()'), false);
  assert.match(await js(`${select(notice)}.textContent`), /资料一/);
  await js(`${select('.library-download-notices')}.dispatchEvent(new MouseEvent('mouseleave')); void 0`);
  await until('downloadFixture.autoTimers.size === 1');

  await js(`${select(action)}.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); void 0`);
  assert.equal(await js('downloadFixture.autoTimers.size'), 0);
  await js(`
    const outside = document.createElement('button');
    outside.type = 'button'; outside.dataset.downloadFixtureOutside = '';
    document.body.append(outside);
    ${select(action)}.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }));
    void 0;
  `);
  await until('downloadFixture.autoTimers.size === 1');
  assert.equal(await js('downloadFixture.fireAutoTimer()'), true);
  await until(`${select(notice)}?.textContent.includes('网络断开')`);
  assert.equal(await js(`${select(action)}.textContent`), '重试');
  assert.equal(await js('downloadFixture.autoTimers.size'), 0);
  assert.equal(await js('downloadFixture.fireAutoTimer()'), false);
  assert.match(await js(`${select(notice)}.textContent`), /网络断开/);
  await click(action);
  await until('downloadFixture.calls.length === 3');
  assert.equal(await js('downloadFixture.calls[2].id'), 'local-two');
  assert.notEqual(await js('downloadFixture.calls[2].requestId'), await js('downloadFixture.calls[1].requestId'));
  await js('downloadFixture.calls[2].finish({ok: false, cancelled: true}); void 0');
  await until('SoduWorkLibraryDownloads.get("local-two")?.status === "cancelled"');
  assert.equal(await js(`!!${select(notice)}`), false);

  await js('openLibraryPanel()');
  const previewTrigger = '[data-library-file-preview="remote-one"]';
  await js(`${select(previewTrigger)}.focus(); void 0`);
  await click(previewTrigger);
  await until('!!document.querySelector("[data-preview-download]") && !document.querySelector("[data-preview-download]").disabled');
  await click('[data-preview-download]');
  await until('downloadFixture.calls.length === 4');
  await js('downloadFixture.progress({ requestId: downloadFixture.calls[3].requestId, phase: "saving", received: 100, total: 100 }); void 0');
  assert.match(await js('document.querySelector(".library-preview-download-feedback").textContent'), /正在保存/);
  await js('downloadFixture.calls[3].finish({ok: true, filename: "资料一.txt", receipt: "saved-preview"}); void 0');
  await until(`${select('dialog.library-preview-dialog ' + notice)}?.textContent.includes('下载完成')`);
  const previewNoticeTimer = await js('Array.from(downloadFixture.autoTimers.keys())');
  assert.equal(previewNoticeTimer.length, 1);
  await click('[data-preview-close]');
  await until('!document.querySelector(".library-preview-pane")');
  await until(`${select('.library-download-notices')}?.parentElement === document.body`);
  assert.equal(await js(`document.activeElement === ${select(previewTrigger)}`), true,
    'Relocating the notice preserves focus restored by the preview');
  assert.deepEqual(await js('Array.from(downloadFixture.autoTimers.keys())'), previewNoticeTimer,
    'Closing the preview relocates the same notice without restarting its dismissal timer');
  const stack = await js(`(() => {
    const download = ${select('.library-download-notices')};
    const fileOpen = document.createElement('div');
    fileOpen.className = 'file-open-notices';
    document.body.append(fileOpen);
    const emptyBottom = innerHeight - download.getBoundingClientRect().bottom;
    const row = document.createElement('div');
    row.className = 'file-open-notice';
    row.textContent = 'Isolated file-open notification';
    fileOpen.append(row);
    const measureGap = () => {
      const incoming = fileOpen.getBoundingClientRect(), existing = download.getBoundingClientRect();
      return Math.max(incoming.top - existing.bottom, existing.top - incoming.bottom);
    };
    const gap = measureGap();
    document.body.insertBefore(fileOpen, download);
    const gapBefore = measureGap();
    fileOpen.remove();
    return { gap, gapBefore, emptyBottom, restoredBottom: innerHeight - download.getBoundingClientRect().bottom };
  })()`);
  assert(stack.gap >= 8 && stack.gapBefore >= 8, 'Download and file-open notices do not overlap in either order: ' + JSON.stringify(stack));
  assert(Math.abs(stack.emptyBottom - 20) < 1 && Math.abs(stack.restoredBottom - 20) < 1,
    'An empty or removed file-open host leaves the normal download notice inset');
  await click(action);
  await until(`!${select(notice)}`);
  assert.deepEqual(await js('downloadFixture.revealed'), [{ receipt: 'saved-preview' }]);

  await openDownload('local-two');
  await until('downloadFixture.calls.length === 5');
  await js(`
    downloadFixture.openBlockingDialog = () => {
      const dialog = document.createElement('dialog');
      dialog.append(document.createElement('button'));
      document.body.append(dialog);
      dialog.showModal();
      downloadFixture.blockingDialog = dialog;
    };
    downloadFixture.closeBlockingDialog = () => {
      downloadFixture.blockingDialog.close();
      downloadFixture.blockingDialog.remove();
    };
    downloadFixture.openBlockingDialog();
    downloadFixture.calls[4].finish({ok: true, filename: '资料二.txt', receipt: 'saved-behind-modal'});
    void 0;
  `);
  await until(`${select(notice)}?.textContent.includes('资料二.txt')`);
  assert.equal(await js(`${select('.library-download-notices')}?.parentElement === document.body`), true);
  assert.equal(await js('downloadFixture.autoTimers.size'), 0, 'A notice behind an unrelated modal must not expire');
  await js('downloadFixture.closeBlockingDialog(); void 0');
  await until('downloadFixture.autoTimers.size === 1');
  await js('downloadFixture.openBlockingDialog(); void 0');
  await until('downloadFixture.autoTimers.size === 0');
  await js('downloadFixture.closeBlockingDialog(); void 0');
  await until('downloadFixture.autoTimers.size === 1');
  assert.equal(await js('downloadFixture.fireAutoTimer()'), true);
  await until(`!${select(notice)}`);

  await openDownload('remote-one');
  await until('downloadFixture.calls.length === 6');
  await js(`
    downloadFixture.scope = 'owner-b';
    window.dispatchEvent(new CustomEvent('soduwork-data-scope-changed'));
    downloadFixture.calls[5].finish({ok: true, filename: '旧账号资料.txt', receipt: 'old-account'});
    void 0;
  `);
  await until('SoduWorkLibraryDownloads.get("remote-one") === null');
  assert.equal(await js(`!!${select(notice)}`), false);
  await verifyNativeBridge();
  console.log('Library download feedback E2E passed: list, grid and preview UI, trusted preload, loopback HTTP download and exact saved-file reveal.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  win?.destroy();
  hub?.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* Electron can still own a cache handle. */ }
  app.exit(process.exitCode ?? 0);
});
