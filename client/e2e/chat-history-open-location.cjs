'use strict';

// Click the production conversation header in Chromium and capture the OS handoff
// without opening Finder/Explorer. The Pi archive, SQLite history and disk paths
// are real and contained in a disposable profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const electron = require('electron');

if (typeof electron === 'string') {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-location-')));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  try {
    const child = require('node:child_process').spawnSync(electron, [__filename, profile], {
      env, stdio: 'inherit', timeout: 45000, killSignal: 'SIGKILL',
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
} else {
  const { app, ipcMain, BrowserWindow, shell } = electron;
  process.on('uncaughtException', error => { console.error(error.stack); process.exit(1); });
  const profile = process.argv[2], client = path.resolve(__dirname, '..');
  const fixtureDir = path.join(__dirname, 'fixtures'), href = file => pathToFileURL(path.join(client, file)).href;
  assert.equal(path.dirname(profile), fs.realpathSync(os.tmpdir()));
  assert.match(path.basename(profile), /^soduwork-history-location-[a-zA-Z0-9]+$/);
  app.setPath('userData', profile);
  app.setPath('documents', profile);
  app.setPath('temp', profile);
  const root = path.join(profile, 'configured-root');
  const incomplete = 'partial-pi-history';
  const liveCwd = path.join(root, 'live-project');
  fs.mkdirSync(liveCwd, { recursive: true });
  const opened = [], requested = [], handles = new Map();
  let win, history, shellError = '', releaseOpen, pauseDirectory = false, releaseDirectory;
  const js = expression => win.webContents.executeJavaScript(expression, true);
  const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  async function until(check, label) {
    for (let i = 0; i < 150; i++) { if (await check()) return; await delay(25); }
    throw Error('Timed out: ' + label);
  }
  async function click(selector = '[data-chat-open-location]') {
    const point = await js(`(() => {
      const b = document.querySelector(${JSON.stringify(selector)}), r = b.getBoundingClientRect();
      return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)};
    })()`);
    for (const type of ['mouseDown', 'mouseUp']) {
      win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...point });
    }
  }
  async function enter(id) {
    await js('NativeChat.enter("",' + JSON.stringify(id) + ',{adapterId:"pi"})');
    assert.equal(await js('NativeChat.sessionInfo().sessionId'), id);
  }
  async function verifyOpening(expected) {
    opened.length = 0;
    await click();
    await until(() => opened.length || js('notices.length'), 'file manager handoff or failure feedback');
    assert.deepEqual(opened, [expected], 'Open location must target the selected conversation directory');
    assert.deepEqual(await js('notices'), []);
  }
  async function main() {
    const { identity } = require('../tests/helpers/platform-session-fixture.cjs');
    let currentIdentity = identity();
    require('../main/conversation/requirement-context').cachedIdentity = () => currentIdentity;
    // Substitute only the platform file manager; native path checks still run in main.
    shell.openPath = async dir => { opened.push(dir); return shellError; };
    history = await require('./fixtures/legacy-pi-website.cjs').create(app, profile, handles);
    const binding = require('../main/conversation/workspace-binding.cjs');
    require('../main/pi-session/environment-ipc').install({
      app, ipcMain, workDir: () => root, _conf: () => ({}),
      session: {
        get: ref => handles.get(ref),
        async indexedHistoryRow(id) {
          if (pauseDirectory) await new Promise(resolve => { releaseDirectory = resolve; });
          return history.indexedRow(id);
        },
        archivedConversation: require('../main/agent-runtime/pi-session-bridge').archivedConversation,
      },
    });
    ipcMain.handle('pi-session-open-application', () => ({ ok: true, handled: false }));
    ipcMain.handle('pi-session-open', async (_event, opts) => {
      requested.push(opts.chatId);
      if (opts.chatId === 'oversized-open-error') return { ok: false, code: 'HISTORY_TOO_LARGE', reason: '历史超过本机完整保存上限' };
      if (opts.chatId === 'delayed') await new Promise(resolve => { releaseOpen = resolve; });
      const nativeHistory = [history.id, incomplete].includes(opts.chatId);
      const handle = nativeHistory ? await history.preview(opts.chatId) : {
        ref: 'ref-' + opts.chatId, sessionId: opts.chatId, adapterId: 'pi', cwd: liveCwd,
        snapshot: () => ({ status: 'idle', tools: [], messages: [] }),
      };
      handle.attachedWindow = win;
      handle.detached = false;
      handles.set(handle.ref, handle);
      if (nativeHistory) {
        assert.equal(handle.localReplica, true);
        assert.equal(handle.cwd, undefined, 'Fixture must reopen the passive local archive');
      }
      return { ok: true, ref: handle.ref, sessionId: handle.sessionId, cwd: handle.cwd, adapterId: 'pi',
        localReplica: Boolean(handle.localReplica), snapshot: handle.snapshot() };
    });
    ipcMain.handle('pi-session-release', async (_event, ref) => {
      const handle = handles.get(ref);
      if (handle) { handle.detached = true; await handle.close?.(); handles.delete(ref); }
      return { ok: true };
    });
    ipcMain.handle('pi-session-snapshot', (_event, ref) => ({ ok: true, snapshot: handles.get(ref)?.snapshot() }));
    ipcMain.handle('pi-session-outputs', () => ({ ok: true, items: [] }));
    ipcMain.handle('pi-session-runtime-models', () => ({ ok: true, items: [] }));
    ipcMain.handle('access-preferences-get', () => ({ ok: true, mode: 'standard' }));
    ipcMain.handle('work-preview-reset-embedded', () => ({ ok: true }));
    const html = fs.readFileSync(path.join(fixtureDir, 'workbench-annotations.html'), 'utf8')
      .replace('<meta charset="utf-8">','<meta charset="utf-8"><base href="'+pathToFileURL(fixtureDir+path.sep).href+'">')
      .replace('<script>', ['chat-plugin-mention-model', 'chat-plugin-mention', 'panels-chat-chrome']
        .map(file => '<script src="'+href('components/panels/'+file+'.js')+'"></script>').join('')+'<script>');
    win = new BrowserWindow({ show: false, width: 1100, height: 760, webPreferences: {
      preload: path.join(client, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    const origin = href('desk.html'), browser = win.webContents.session;
    browser.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, done) => done({ cancel: true }));
    browser.protocol.handle('file', request => request.url === origin
      ? new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      : electron.net.fetch(request.url, { bypassCustomProtocolHandlers: true }));
    await win.loadURL(origin);
    await js('NativeChat.prepare();void 0');
    await verifyOpening(root);
    await enter('live');
    await verifyOpening(liveCwd);
    await enter(history.id);
    assert.equal(binding.read(app, history.id), null);
    await verifyOpening(history.cwd);
    binding.write(app, history.id, binding.capture(history.cwd), null);
    await verifyOpening(history.cwd);
    shellError = 'Fixture file manager rejected the directory';
    await click();
    await until(() => js('notices.length > 0'), 'visible shell failure reason');
    assert.match(await js('notices.at(-1)'), /文件管理器.*打开/);
    shellError = '';
    await js('notices.length=0');
    fs.renameSync(history.cwd, history.cwd + '-moved');
    opened.length = 0;
    await click();
    await until(() => js('notices.length > 0'), 'visible missing directory reason');
    assert.match(await js('notices.at(-1)'), /工作目录|定位/);
    assert.deepEqual(opened, []);
    assert.equal(fs.existsSync(history.cwd), false);
    await js('notices.length=0; window.pendingNavigation = NativeChat.enter("","delayed",{adapterId:"pi"});void 0');
    await until(() => requested.includes('delayed') && releaseOpen, 'pending historical session');
    await click();
    await until(() => js('notices.length > 0'), 'pending conversation location feedback');
    assert.deepEqual(opened, [], 'A pending historical navigation cannot open the configured global root');
    releaseOpen();
    await js('pendingNavigation');
    assert.equal(await js('NativeChat.sessionInfo().sessionId'), 'delayed');

    const archive = (await history.indexedRow(history.id)).path;
    const fd = fs.openSync(archive, 'a');
    try {
      fs.writeSync(fd, '\n{"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"');
      const chunk = Buffer.alloc(1024 * 1024, 120);
      for (let i = 0; i < 129; i++) fs.writeSync(fd, chunk);
      fs.writeSync(fd, '"}]}}\n');
    } finally { fs.closeSync(fd); }
    await enter(history.id);
    await until(() => js('Boolean(document.querySelector("[data-new-chat-from-history]"))'), 'fresh draft action');
    await until(() => js('document.body.innerText.includes("旧版 Pi 生成的网站")'), 'rendered conversation history');
    await until(() => js('document.body.innerText.includes("完整保存上限")'), 'visible preview notice');
    await js('window.drafts=[]; window.WorkspaceHost={open:(route,options)=>{drafts.push({route,options});return true;}}; void 0');
    await click('[data-new-chat-from-history]');
    await until(() => js('drafts.length === 1'), 'new draft with a moved workspace');
    assert.deepEqual(await js('drafts[0]'), { route: 'create', options: { newSession: true, tab: 'chat' } });

    fs.renameSync(history.cwd + '-moved', history.cwd);
    await click('[data-new-chat-from-history]');
    await until(() => js('drafts.length === 2'), 'separate draft for a verified temporary workspace');
    assert.deepEqual(await js('drafts[1]'), { route: 'create', options: { newSession: true, tab: 'chat' } });

    const project = path.join(root, 'archived-project');
    fs.mkdirSync(project);
    binding.write(app, history.id, binding.capture(project), binding.read(app, history.id));
    await click('[data-new-chat-from-history]');
    await until(() => js('drafts.length === 3'), 'new draft in the verified project directory');
    assert.deepEqual(await js('drafts[2]'), { route: 'create', options: { newSession: true, tab: 'chat', cwd: project } });

    pauseDirectory = true;
    await click('[data-new-chat-from-history]');
    await until(() => releaseDirectory, 'pending draft directory verification');
    await enter('live');
    pauseDirectory = false; releaseDirectory();
    await until(() => js('document.querySelector("[data-new-chat-from-history]") === null'), 'left history preview');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert.equal(await js('drafts.length'), 3, 'A late directory response cannot navigate away from another chat');

    const segments = require('../main/conversation/runtime-segments');
    const segmentFile = path.join(path.dirname(archive), incomplete + '.jsonl');
    fs.writeFileSync(segmentFile, [
      { type: 'session', id: incomplete, cwd: project },
      { type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner: segments.scope(identity()) } },
      { type: 'message', message: { role: 'user', content: 'Verified original question' } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    await segments.save(app, { version: 1, id: incomplete, owner: segments.scope(identity()), cwd: project, originAdapter: 'pi',
      segments: [{ sessionId: incomplete, path: segmentFile, adapterId: 'pi' }], active: { sessionId: 'unavailable-pi', adapterId: 'pi' },
      prefix: { messages: [], tools: [] }, at: 1 });
    await history.register([{ id: incomplete, path: segmentFile, cwd: project, count: 1, adapterId: 'pi',
      workOwner: segments.scope(identity()), creator: (await history.indexedRow(history.id)).creator }]);
    binding.write(app, incomplete, binding.capture(project), null);
    await enter(incomplete);
    await until(() => js('document.querySelector("[data-new-chat-from-history]")?.textContent === "在新对话中继续"'), 'independent draft action for an unavailable Pi segment');
    await js('document.querySelector("[data-new-chat-from-history]").scrollIntoView({block:"center",behavior:"instant"}); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const question = '  帮我检查这段代码\n保留换行和 emoji 🙂';
    await js('document.querySelector("#nchatInput").value = ' + JSON.stringify(question));
    await click('[data-new-chat-from-history]');
    await until(() => js('drafts.length === 4'), 'unsent question passed to the independent draft');
    assert.deepEqual(await js('drafts.at(-1)'), { route: 'create', options: {
      newSession: true, tab: 'chat', cwd: project, historyDraftText: question,
    } });
    // A conversation can switch runtimes and lose its active Runner journal
    // while the earlier Pi segment and verified project still exist.
    await enter('live');
    const runner = require('../main/runner-runtime');
    const rpc = runner.rpc;
    const missing = 'missing-qwen-run';
    runner.rpc = async (method, args, ...options) => {
      if (method === 'job.has' && args.ref === missing) return { ok: true, data: {
        admissionKey: args.admissionKey, admissionDurable: true, bootId: 'test-boot',
        inflight: false, localWorkPending: false, localAdmissionsPending: false } };
      if (method !== 'job.session' || args.ref !== missing) return rpc(method, args, ...options);
      return { ok: true, data: { ok: false, ref: missing, code: 'NATIVE_HISTORY_MISSING', items: [] } };
    };
    try {
      const prior = segments.read(app, incomplete);
      await segments.save(app, { ...prior, active: { sessionId: missing, adapterId: 'qwen', started: true } });
      await enter(incomplete);
      await until(() => js('document.querySelector("[data-new-chat-from-history]")?.textContent === "在新对话中继续"'), 'independent draft action for a missing Runner segment');
      await js('document.querySelector("[data-new-chat-from-history]").scrollIntoView({block:"center",behavior:"instant"}); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      await js('document.querySelector("#nchatInput").value = ' + JSON.stringify(question));
      await click('[data-new-chat-from-history]');
      await until(() => js('drafts.length === 5'), 'missing Runner segment opens an independent draft');
      assert.deepEqual(await js('drafts.at(-1)'), { route: 'create', options: {
        newSession: true, tab: 'chat', cwd: project, historyDraftText: question,
      } });
    } finally { runner.rpc = rpc; }
    // The main process can observe an account transition before the renderer
    // receives its draft-scope event. A denied lookup must never copy the text.
    pauseDirectory = true; releaseDirectory = null;
    await js('notices.length = 0');
    await click('[data-new-chat-from-history]');
    await until(() => releaseDirectory, 'pending draft ownership check');
    currentIdentity = identity('two');
    pauseDirectory = false; releaseDirectory();
    await until(() => js('notices.length > 0'), 'rejected old-account draft');
    assert.equal(await js('drafts.length'), 5);
    assert.equal(await js('document.querySelector("#nchatInput").value'), question);

    await enter('oversized-open-error');
    await until(() => js('document.querySelector("[data-new-chat-from-history]")?.textContent === "新建对话"'), 'empty draft action without a history ref');
    await js('document.querySelector("[data-new-chat-from-history]").scrollIntoView({block:"center",behavior:"instant"}); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await click('[data-new-chat-from-history]');
    await until(() => js('drafts.length === 6'), 'empty draft without private text');
    assert.deepEqual(await js('drafts.at(-1)'), { route: 'create', options: { newSession: true, tab: 'chat', historyDraftText: '' } });
  }
  app.whenReady().then(async () => {
    try { await main(); }
    finally { await history?.close(); win?.destroy(); }
    console.log('Verified live and archived directories, visible failures, oversized-history draft actions and pending navigation.');
    app.exit(0);
  }).catch(error => { console.error(error.stack); app.exit(1); });
}
