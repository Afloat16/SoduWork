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

const interruptedPi = 'interrupted-pi';
const priorJournal = profile => path.join(profile, 'pi-agent', 'sessions', 'prior-launch', interruptedPi + '.jsonl');
const priorProject = profile => path.join(profile, 'configured-root', 'prior-project');
function recordInterruptedPi(profile) {
  // A real process boundary matters here. A freshly written file in the running
  // Electron process must not qualify for same-chat recovery.
  const cwd = priorProject(profile), journal = priorJournal(profile);
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'notes.md'), 'Saved notes');
  const entries = [{ type: 'session', version: 3, id: interruptedPi, cwd },
    { type: 'custom', id: 'model', parentId: null, customType: 'soduwork.model.selection', data: { name: 'fixture-pi' } },
    { type: 'custom', id: 'access', parentId: 'model', customType: 'soduwork.access.policy',
      data: require('../main/access-control/policy').create('standard', cwd) },
    { type: 'message', id: 'question', parentId: 'access', message: { role: 'user', content: '检查已保存的笔记' } },
    { type: 'message', id: 'operation', parentId: 'question', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'text', text: '先检查文件。' }, { type: 'toolCall', id: 'pending-bash', name: 'bash',
        arguments: { command: 'cat notes.md' } }, { type: 'toolCall', id: 'pending-write', name: 'write',
        arguments: { path: 'notes.md', content: 'Unconfirmed update' } }] } }];
  fs.writeFileSync(journal, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
}

if (typeof electron === 'string') {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-location-')));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  try {
    recordInterruptedPi(profile);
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
  assert.ok(app.requestSingleInstanceLock(), 'The isolated history fixture must own its temporary profile');
  const root = path.join(profile, 'configured-root');
  const incomplete = 'partial-pi-history';
  const unresolvedPi = 'unresolved-pi-history';
  let taskCopy, ordinaryCopy;
  const liveCwd = path.join(root, 'live-project');
  fs.mkdirSync(liveCwd, { recursive: true });
  const opened = [], requested = [], sends = [], handles = new Map();
  let win, history, shellError = '', releaseOpen, pauseDirectory = false, releaseDirectory, releasePi;
  let releaseTask, abandonedTaskClosed = false;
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
  async function checkComposer() {
    const selectors = ['#nchatMore', '[data-execution-menu]', '#nchatMode', '#nchatWd',
      '#nchatModel .nmodel-button', '#nchatRuntime', '#nchatSend'];
    const controls = await js(`(${JSON.stringify(selectors)}).map(selector => {
      const el = document.querySelector(selector);
      return { selector, visible: !!el?.checkVisibility(), x: el?.getBoundingClientRect().x };
    })`);
    assert.deepEqual(controls.filter(control => !control.visible), [], 'The complete chat toolbar is visible');
    for (let i = 1; i < controls.length; i++)
      assert.ok(controls[i].x > controls[i-1].x, 'Unexpected composer layout at ' + controls[i].selector);
    assert.equal(await js('document.querySelector("#nchatInput").disabled'), false);
  }
  async function verifyOpening(expected) {
    opened.length = 0;
    await click();
    await until(() => opened.length || js('notices.length'), 'file manager handoff or failure feedback');
    assert.deepEqual(opened, [expected], 'Open location must target the selected conversation directory');
    assert.deepEqual(await js('notices'), []);
  }
  async function verifyHeaderIcons() {
    const header = await js(`(() => {
      const folder = document.querySelector('[data-chat-open-location]');
      const summary = document.querySelector('[data-chat-summary]');
      const icons = [folder, summary].map(button => button.querySelector('svg').getBoundingClientRect());
      return {text: folder.textContent, label: folder.getAttribute('aria-label'), tooltip: folder.title,
        aligned: icons[0].top === icons[1].top && icons.every(icon => icon.width === 16 && icon.height === 16),
        targets: [folder, summary].map(button => button.getBoundingClientRect().height)};
    })()`);
    assert.equal(header.text, '');
    assert.equal(header.label, '打开位置');
    assert.ok(header.tooltip && header.aligned, JSON.stringify(header));
    assert.deepEqual(header.targets, [32, 32], 'Compact header icons retain full-size click targets');
    for (const count of [1, 41, 100, 0]) {
      const badge = await js(`(() => {
        ChatChrome.workbenchState({count: ${count}});
        const node = document.querySelector('[data-chat-result-count]'), box = node.getBoundingClientRect();
        const icon = node.parentNode.querySelector('svg').getBoundingClientRect();
        const head = node.closest('.nchat-head').getBoundingClientRect();
        return {text: node.textContent, visible: node.checkVisibility(), width: box.width, height: box.height,
          clear: box.top >= head.top && box.right <= head.right && box.bottom <= icon.top + 2};
      })()`);
      assert.equal(badge.text, count > 99 ? '99+' : String(count || ''));
      assert.equal(badge.visible, count > 0);
      if (count) {
        assert.ok(badge.clear, JSON.stringify(badge));
        assert.ok(count === 1 ? badge.width === badge.height : badge.width > badge.height, JSON.stringify(badge));
      }
    }
  }
  async function main() {
    const { identity } = require('../tests/helpers/platform-session-fixture.cjs');
    let currentIdentity = identity();
    require('../main/conversation/requirement-context').cachedIdentity = () => currentIdentity;
    // Substitute only the platform file manager; native path checks still run in main.
    shell.openPath = async dir => { opened.push(dir); return shellError; };
    history = await require('./fixtures/legacy-pi-website.cjs').create(app, profile, handles);
    taskCopy = await history.cachedHistory({ id: 'task-execution:retired-fixture', taskId: 'retired-fixture',
      adapterId: 'codex', title: '已保存的需求执行', readOnly: true, canSend: false }, '任务执行报告');
    ordinaryCopy = await history.cachedHistory({ id: 'cloud-fixture', adapterId: 'codex', title: '云端历史副本' }, '云端历史正文');
    const binding = require('../main/conversation/workspace-binding.cjs');
    const runtimes = ['pi', 'codex'].map(id => {
      const runtime = require('../main/agent-runtime/runtime-catalog').runtime(id);
      return { ...runtime, availability: { ok: true, accessControl: runtime.accessControl } };
    });
    require('../main/pi-session/environment-ipc').install({
      app, ipcMain, workDir: () => root, _conf: () => ({}),
      session: {
        get: ref => handles.get(ref),
        runtimes: () => runtimes,
        availableRuntimes: async () => ({ ok: true, runtimes, availableRuntimes: runtimes }),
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
      const nativeHistory = [history.id, incomplete, unresolvedPi, interruptedPi].includes(opts.chatId);
      const copy = [taskCopy, ordinaryCopy].includes(opts.chatId);
      const activating = opts.chatId === taskCopy && opts.historyIntent === 'continue';
      if (activating) assert.equal(opts.adapterId, 'codex');
      if (activating && !releaseTask) await new Promise(resolve => { releaseTask = resolve; });
      const resumingPi = opts.chatId === interruptedPi && opts.historyIntent === 'continue';
      if (resumingPi) await new Promise(resolve => { releasePi = resolve; });
      const recovered = resumingPi ? await history.prepareContinuation(interruptedPi,
        { refresh: true, allowRetiredTools: true }) : null;
      if (resumingPi) {
        assert.equal(opts.adapterId, 'pi');
        assert.equal(opts.modelName, 'fixture-pi');
        assert.equal(opts.accessMode, 'standard');
        for (const call of ['pending-bash', 'pending-write'])
          assert.equal(recovered.prefix.tools.find(tool => tool.callId === call)?.state, 'unknown');
      }
      const modelSelection = { name: opts.modelName, model: { id: opts.modelName, label: opts.modelName } };
      const handle = activating || resumingPi ? {
        ref: resumingPi ? 'resumed-pi' : 'continued-task-copy', sessionId: opts.chatId,
        cwd: resumingPi ? priorProject(profile) : liveCwd, adapterId: opts.adapterId,
        snapshot: () => ({ tools: [], messages: [], ...recovered?.prefix, status: 'idle', adapterId: opts.adapterId, modelSelection }),
      } : copy || nativeHistory ? await history.preview(opts.chatId) : {
        ref: 'ref-' + opts.chatId, sessionId: opts.chatId, adapterId: 'pi', cwd: liveCwd,
        snapshot: () => ({ status: 'idle', tools: [], messages: [] }),
      };
      handle.attachedWindow = win;
      handle.detached = false;
      handles.set(handle.ref, handle);
      if (nativeHistory && !resumingPi) {
        assert.equal(handle.localReplica, true);
        assert.equal(handle.cwd, undefined, 'Fixture must reopen the passive local archive');
      }
      return { ok: true, ref: handle.ref, sessionId: handle.sessionId, cwd: handle.cwd, adapterId: handle.adapterId,
        localReplica: Boolean(handle.localReplica), snapshot: handle.snapshot() };
    });
    ipcMain.handle('pi-session-release', async (_event, ref) => {
      const handle = handles.get(ref);
      if (handle) { handle.detached = true; await handle.close?.(); handles.delete(ref); }
      if (ref === 'continued-task-copy') abandonedTaskClosed = true;
      return { ok: true };
    });
    ipcMain.handle('pi-session-send', (_event, ref, text) => {
      sends.push({ ref, text, sessionId: handles.get(ref)?.sessionId });
      return { ok: true };
    });
    ipcMain.handle('pi-session-snapshot', (_event, ref) => ({ ok: true, snapshot: handles.get(ref)?.snapshot() }));
    ipcMain.handle('pi-session-outputs', () => ({ ok: true, items: [] }));
    ipcMain.handle('pi-session-runtime-models', () => ({ ok: true, models: [{ id: 'fixture-codex' }] }));
    ipcMain.handle('access-preferences-get', () => ({ ok: true, mode: 'standard' }));
    ipcMain.handle('work-preview-reset-embedded', () => ({ ok: true }));
    const html = fs.readFileSync(path.join(fixtureDir, 'workbench-annotations.html'), 'utf8')
      .replaceAll('="../../', '="')
      .replace('</title>', '</title>' + ['agent-brand', 'chat-session-controls', 'panels-compose-model-picker', 'work-intent']
        .map(file => '<link rel="stylesheet" href="'+href('components/panels/'+file+'.css')+'">').join(''))
      .replace('<script>', ['agent-brand', 'chat-plugin-mention-model', 'chat-plugin-mention', 'panels-chat-chrome']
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
    await verifyHeaderIcons();
    await verifyOpening(root);
    await enter('live');
    await checkComposer();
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
    await js('window.submitHistoryContinuation=(draft, isCurrent)=>isCurrent() && WorkspaceHost.open("create",draft); void 0');
    await js('document.querySelector("#nchatInput").select()');
    await win.webContents.insertText('Continue from the verified history.');
    await until(() => js('!document.querySelector("#nchatSend").disabled'), 'the unavailable segment accepts new input');
    await click('#nchatSend');
    await until(() => js('drafts.length === 5'), 'device dialogue handover');
    const fork = await js('drafts.pop()');
    assert.equal(fork.route, 'create');
    const { contextPrompts, ...forkOptions } = fork.options;
    assert.deepEqual(forkOptions, { newSession: true, tab: 'chat', historyDraftText: 'Continue from the verified history.' });
    assert.equal(contextPrompts.length, 1);
    assert.match(contextPrompts[0], /Verified original question/);
    assert.ok(!contextPrompts[0].includes(project));
    assert.equal(sends.length, 0);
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

    currentIdentity = identity();
    const unresolvedPath = path.join(path.dirname(archive), unresolvedPi + '.jsonl');
    fs.writeFileSync(unresolvedPath, [
      { type: 'session', id: unresolvedPi, cwd: project },
      { type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner: segments.scope(currentIdentity) } },
      { type: 'message', message: { role: 'user', content: 'Read the project guide' } },
      { type: 'message', id: 'unfinished-turn', message: { role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'unconfirmed', name: 'read', arguments: { path: 'guide.md' } }] } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    await history.register([{ id: unresolvedPi, path: unresolvedPath, cwd: project, count: 1, adapterId: 'pi',
      workOwner: segments.scope(currentIdentity), creator: (await history.indexedRow(history.id)).creator }]);
    binding.write(app, unresolvedPi, binding.capture(project), null);
    await enter(unresolvedPi);
    const view = [...handles.values()].find(handle => handle.sessionId === unresolvedPi);
    assert.equal(view.snapshot().execution.canContinueOnDevice, false);
    assert.equal(view.snapshot().historyRecovery.reasonCode, 'HISTORY_UNRESOLVED_TOOLS');
    await until(() => js('!document.querySelector("#nchatInput").disabled'),
      'unconfirmed Pi history uses the usual composer');
    assert.equal(await js('document.querySelectorAll("[data-new-chat-from-history]").length'), 0);
    assert.equal(await js('document.querySelector("#nchatInput").placeholder'), '发送后将在新对话中继续…');
    assert.equal(await js('document.querySelector("#nchatSend").checkVisibility()'), true);
    assert.equal(await js('document.querySelector("#nchatSend").disabled'), true);
    await js('document.querySelector("#nchatInput").focus()');
    assert.equal(await js('document.activeElement.id'), 'nchatInput');
    const typed = '继续检查说明文档\n保留这条补充 🙂';
    await win.webContents.insertText(typed);
    assert.equal(await js('document.querySelector("#nchatInput").value'), typed);
    assert.equal(await js('drafts.length'), 6, 'Typing does not open or send anything');
    await enter('live');
    await enter(unresolvedPi);
    await until(() => js('!document.querySelector("#nchatSend").disabled'), 'the draft and send button return');
    assert.equal(await js('document.querySelector("#nchatInput").value'), typed, 'The draft survives navigating away');
    await js('notices.length = 0; void 0');
    await click('#nchatSend');
    await until(() => js('drafts.length === 7 || notices.length > 0'), 'the standard send opens a fresh conversation');
    assert.deepEqual(await js('notices'), []);
    const { route, options: { historyDraftText, ...options } } = await js('drafts.at(-1)');
    assert.deepEqual({ route, options }, { route: 'create', options: { newSession: true, tab: 'chat', cwd: project } });
    assert.ok(historyDraftText.startsWith(typed + '\n\n'));
    assert.match(historyDraftText, /结果未确认的工具调用数 · 1/);
    assert.equal(await js('NativeChat.sessionInfo().sessionId'), unresolvedPi, 'The original session remains a history preview');

    await enter(ordinaryCopy);
    await until(() => js('document.querySelector("#nchatList").innerText.includes("云端历史正文")'), 'cloud copy transcript');
    assert.equal(await js('document.querySelector(".nbox").checkVisibility()'), false);
    assert.equal(await js('document.querySelectorAll("#nchatList .nstatus-copy").length'), 1);

    await enter(taskCopy);
    await until(() => js('document.querySelector("#nchatList").innerText.includes("任务执行报告")'), 'task copy transcript');
    await checkComposer();
    assert.match(await js('document.querySelector("#nchatRuntimeName").textContent'), /^codex$/i);
    await until(() => js('document.querySelector("#nchatRuntimeIcon img")?.naturalWidth > 0'), 'Codex brand icon');
    assert.equal(await js('document.querySelectorAll("[data-new-chat-from-history]").length'), 0);
    if (process.env.SODUWORK_E2E_COMPOSER_SCREENSHOT) {
      const rect = await js(`(() => {
        const r = document.querySelector('.nbox').getBoundingClientRect();
        return {x:Math.floor(r.x-8), y:Math.floor(r.y-26), width:Math.ceil(r.width+16), height:Math.ceil(r.height+34)};
      })()`);
      const shot = await win.webContents.capturePage(rect, {stayHidden:true});
      fs.writeFileSync(process.env.SODUWORK_E2E_COMPOSER_SCREENSHOT, shot.toPNG());
    }
    await click('#nchatMore');
    await until(() => js('document.querySelector("#nchatFilePick").checkVisibility()'), 'file menu is open');
    await click('#nchatMore');
    await js('document.querySelector("#nchatInput").focus()');
    await win.webContents.insertText('继续讨论已交付的内容');
    assert.equal(await js('document.querySelector("#nchatInput").value'), '继续讨论已交付的内容');
    assert.equal(await js('document.querySelector("#nchatSend").disabled'), false);
    await click('#nchatSend');
    await until(() => releaseTask, 'pending task continuation');
    assert.equal(await js('document.querySelector("#nchatInput").value'), '');
    await enter(ordinaryCopy);
    releaseTask();
    await until(() => abandonedTaskClosed, 'release the late continuation after switching away');
    assert.equal(sends.length, 0);
    assert.equal(await js('document.querySelector("#nchatInput").value'), '');
    await enter(taskCopy);
    assert.equal(await js('document.querySelector("#nchatInput").value'), '继续讨论已交付的内容');
    await until(() => js('!document.querySelector("#nchatSend").disabled'), 'restored task draft ready');
    await click('#nchatSend');
    await until(() => sends.length, 'standard send in the existing task history');
    assert.deepEqual(sends, [{ ref: 'continued-task-copy', text: '继续讨论已交付的内容', sessionId: taskCopy }]);
    assert.equal(await js('drafts.length'), 7);
    assert.equal(await js('NativeChat.sessionInfo().sessionId'), taskCopy);

    const file = priorJournal(profile), cwd = priorProject(profile), original = fs.readFileSync(file);
    await history.register([{ id: interruptedPi, path: file, cwd, count: 2, adapterId: 'pi',
      workOwner: segments.scope(currentIdentity), creator: (await history.indexedRow(history.id)).creator }]);
    binding.write(app, interruptedPi, binding.capture(cwd), null);
    await js('SoduWorkAPI.myModels = async () => ({ usable: [{ name: "fixture-pi", label: "Fixture Pi" }] });void 0');
    await enter(interruptedPi);
    const resumed = [...handles.values()].find(handle => handle.sessionId === interruptedPi);
    assert.equal(resumed.snapshot().execution.canContinueOnDevice, true);
    assert.equal(resumed.snapshot().historyRecovery.reasonCode, 'HISTORY_RETIRED_TOOL_RECEIPT');
    assert.equal(resumed.snapshot().modelSelection.name, 'fixture-pi');
    assert.equal(resumed.snapshot().execution.continuationAccess.mode, 'standard');
    await checkComposer();
    assert.match(await js('document.querySelector("#nchatRuntimeName").textContent'), /^pi$/i);
    assert.equal(await js('document.querySelector("#nchatInput").placeholder'), '接着说…');
    await until(() => js('document.querySelector("#nchatList").innerText.includes("检查已保存的笔记")'), 'prior Pi message');
    await until(() => js('document.querySelector("#nchatModel").innerText.includes("Fixture Pi")'), 'saved Pi model');
    await js('document.querySelector("#nchatInput").focus()');
    await win.webContents.insertText('请先总结当前进度');
    await until(() => js('!document.querySelector("#nchatSend").disabled'), 'Pi continuation is ready');
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Enter' });
    await until(() => releasePi, 'Pi continuation requested');
    assert.equal(sends.length, 1, 'nothing sent to a preview');
    await until(() => js('document.querySelector("#nchatList").innerText.includes("请先总结当前进度")'), 'temporary follow-up');
    assert.equal(await js('document.querySelector("#nchatInput").value'), '');
    await win.webContents.insertText('下一句还没发送');
    releasePi();
    await until(() => sends.length === 2, 'send in the original interrupted Pi conversation');
    assert.equal(await js('document.querySelector("#nchatInput").value'), '下一句还没发送');
    assert.deepEqual(sends.slice(1), [{ ref: 'resumed-pi', text: '请先总结当前进度', sessionId: interruptedPi }]);
    assert.equal(await js('drafts.length'), 7);
    assert.equal(await js('NativeChat.sessionInfo().sessionId'), interruptedPi);
    assert.match(await js('document.querySelector("#nchatList").innerText'), /检查已保存的笔记/);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.equal(fs.readFileSync(path.join(cwd, 'notes.md'), 'utf8'), 'Saved notes');
  }
  app.whenReady().then(async () => {
    try { await main(); }
    finally { await history?.close(); win?.destroy(); }
    console.log('Verified live and archived directories, interrupted Pi restart, history drafts, saved cloud and task copies, and navigation safeguards.');
    app.exit(0);
  }).catch(error => { console.error(error.stack); app.exit(1); });
}
