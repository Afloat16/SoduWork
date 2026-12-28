'use strict';
const { values: { shard } } = require('node:util').parseArgs({ options: { shard: { type: 'string' } } });
if (shard !== undefined && !['1/2', '2/2'].includes(shard)) throw Error('Expected --shard=1/2 or --shard=2/2');
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  require('node:child_process').spawn(electron, [__filename, ...process.argv.slice(2)], { env, windowsHide: true, stdio: 'inherit' }).on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow, WebContentsView, ipcMain } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
  const { pathToFileURL } = require('node:url');
  const client = path.resolve(__dirname, '..'), out = path.resolve(client, '../outputs/output-reopen', shard ? 'shard-' + shard[0] : '');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-output-reopen-e2e-')));
  app.setPath('userData', root); app.on('window-all-closed', () => {}); fs.mkdirSync(out, { recursive: true });
  const report = { ok: false, cases: [] }, sessions = new Map(), live = new Set();
  const artifacts = require('../main/conversation/artifact-runtime');
  const catalog = require('../main/agent-runtime/runtime-catalog');
  const drawingFixture = require('./fixtures/switched-drawings.cjs'), drawings = new Map();
  const { createRunnerRuntimeAdapter, getRunnerSessionDetails } = require('../main/agent-runtime/runner-adapter');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win, legacyHistory, serial = 0, mode = 'mixed', slowOutputIndex;
  const js = code => win.webContents.executeJavaScript(code, true).catch(error => { throw Error(code.slice(0, 180) + '\n' + error.message); });
  async function until(check) { for (let i = 0; i < 200; i++) { if (await check()) return; await delay(25); } throw Error('Timed out: ' + check); }
  const name = '示例企业官网.html', md = '成果说明.md';
  const old = Date.now() - 86400000, recent = Date.now() - 20000;
  const archive = [
    { seq: 1, kind: 'user', text: '生成网页与说明。', at: new Date(old).toISOString() },
    { seq: 2, kind: 'say', text: '已完成：`' + name + '`。另见 [成果说明](' + md + ') 和 `示例.png`。' },
    { seq: 3, kind: 'user', text: '再生成另一个网页。', at: new Date(recent).toISOString() },
    { seq: 4, kind: 'say', text: '已生成 `index.html`。' }
  ];
  const documentArchive = [
    { seq: 1, kind: 'user', text: '生成一份 Markdown 报告。', at: new Date(recent).toISOString() },
    { seq: 2, kind: 'say', text: '报告已落盘（`2026-09-30-soduwork-2026-09-30.md`）。' },
  ];
  async function click(expression) {
    let point, previous, geometry, hoverPoint, stillFrames = 0;
    const input = win.webContents.debugger;
    if (!input.isAttached()) input.attach('1.3');
    const scrollPoint = await js(`(() => {
      const scroll = (${expression})?.closest('#nchatScroll');
      if (!scroll || scroll.scrollHeight <= scroll.clientHeight) return null;
      const r = scroll.getBoundingClientRect();
      const x = Math.floor(r.left + r.width / 2), y = Math.floor(r.top + r.height / 2);
      if (!scroll.contains(document.elementFromPoint(x, y))) return null;
      window.fixtureWheel = false;
      scroll.addEventListener('wheel', () => { window.fixtureWheel = true; }, { once: true, passive: true });
      return {x, y};
    })()`);
    if (scrollPoint) {
      // Scrolling up suspends follow-to-bottom while the reader selects an older message.
      await input.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', ...scrollPoint, deltaX: 0, deltaY: -20 });
      await until(() => js('window.fixtureWheel'));
    }
    await js(`(${expression})?.scrollIntoView({block:'center', behavior:'instant'})`);
    // sendInputEvent requires a focused BrowserWindow. Direct Chromium input
    // to this test's WebContents even when other Electron jobs own the desktop.
    await js(`(() => {
      window.fixtureClick = [];
      for (const type of ['pointerdown','pointerup','click']) document.addEventListener(type, event => {
        const target = ${expression};
        window.fixtureClick.push({ type, trusted: event.isTrusted, hit: Boolean(target?.contains(event.target)),
          target: event.target.tagName + '.' + event.target.className, x: event.clientX, y: event.clientY });
      }, { once: true, capture: true });
    })()`);
    try {
      await until(async () => {
        geometry = await js(`(() => {
          const e = ${expression};
          if (!e) return null;
          const r = e.getBoundingClientRect();
          const x = Math.max(Math.ceil(r.left), Math.floor(r.left + r.width / 2));
          const y = Math.max(Math.ceil(r.top), Math.floor(r.top + r.height / 2));
          const hit = document.elementFromPoint(x,y);
          if (!e.contains(hit)) e.scrollIntoView({block:'center', behavior:'instant'});
          const moving = e.closest('.nchat-main')?.getAnimations().some(animation =>
            animation.pending || animation.playState === 'running');
          return {x, y, visible: e.contains(hit) && !moving, hit: hit?.className};
        })()`);
        // A cached message can reflow as the pane closes and the transcript is hydrated.
        const stable = geometry?.visible && previous?.visible && geometry.x === previous.x && geometry.y === previous.y;
        stillFrames = stable ? stillFrames + 1 : 0;
        if (stillFrames >= 3) {
          const candidate = { x: geometry.x, y: geometry.y };
          // Poll from Node because a hidden BrowserWindow can suspend animation frames.
          if (hoverPoint?.x !== candidate.x || hoverPoint?.y !== candidate.y) {
            await input.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...candidate });
            hoverPoint = candidate;
          } else {
            const ready = await js(`(() => {
              const target = ${expression};
              return Boolean(target?.matches(':hover') &&
                target.contains(document.elementFromPoint(${candidate.x}, ${candidate.y})));
            })()`);
            if (ready) point = candidate;
            else hoverPoint = null;
          }
        } else {
          hoverPoint = null;
        }
        previous = geometry;
        return point;
      });
    } catch { throw Error('Click did not settle: ' + expression + ' ' + JSON.stringify(geometry)); }
    // Queue both ordered input events before waiting for their acknowledgements.
    await Promise.all(['mousePressed','mouseReleased'].map(type =>
      input.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })));
    const events = await js('window.fixtureClick');
    assert.ok(events.length === 3 && events.every(event => event.trusted && event.hit),
      'Chromium did not deliver one click to ' + expression + ': ' + JSON.stringify(events));
  }
  function makeFiles(work, runtime) {
    fs.mkdirSync(work, { recursive: true });
    // Real Qwen runs create this Node cache under TEMP. It must never consume
    // the bounded result index or hide a root/nested report in any runtime.
    const cache = path.join(work, 'temp', 'node-compile-cache', 'v24-e2e');
    fs.mkdirSync(cache, { recursive: true });
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(cache, i.toString(16)), 'runtime cache');
    if (runtime !== 'pi') for (let i = 0; i < 61; i++) {
      const input = path.join(work, 'a-input-' + i + '.txt');
      fs.writeFileSync(input, 'existing input');
      fs.utimesSync(input, new Date(old - 86400000), new Date(old - 86400000));
    }
    for (const [file, data] of [[name, '<!doctype html><meta charset="utf-8"><h1>可重新打开的历史成果</h1>'], [md, '# 历史成果说明'],
      ['示例.png', drawingFixture.png(96)]]) {
      fs.writeFileSync(path.join(work, file), data); fs.utimesSync(path.join(work, file), new Date(old + 1000), new Date(old + 1000));
    }
    fs.writeFileSync(path.join(work, 'index.html'), '<h1>Current result</h1>');
    fs.utimesSync(path.join(work, 'index.html'), new Date(recent + 1000), new Date(recent + 1000));
    fs.mkdirSync(path.join(work, '.soduwork'));
    fs.writeFileSync(path.join(work, '.soduwork', 'delivery.json'), JSON.stringify({ schemaVersion: 1, deliverables: [{ path: 'index.html' }] }));
  }
  function modelCatalog(id) {
    return { ok: true, catalogAvailable: true, models: [{ id: 'fixture', label: 'Fixture model' }],
      ...(catalog.runtime(id)?.vendorModels ? { vendorModels: true, nativeDefaultAvailable: true } : {}) };
  }
  async function restore(id, chatId) {
    const drawing = drawings.get(chatId);
    const entries = drawing?.entries || (mode === 'markdown' ? documentArchive : archive);
    const cwd = drawing?.cwd || path.join(root, 'work-' + id), ref = id + '-restored-' + (++serial);
    let handle;
    if (id === 'pi') {
      // Pi already scans resumed workspaces without a turn cutoff. This case
      // verifies its shared artifact index and UI using an archived snapshot.
      handle = { ref, sessionId: chatId, cwd, adapterId: 'pi', displayName: 'Pi',
        outputSnapshot: () => require('../main/pi-session/outputs').scan(cwd, 0, recent),
        snapshot: () => ({ status: 'idle', tools: [], messages: entries.map(item => item.kind === 'user'
          ? { role: 'user', text: item.text } : { role: 'assistant', done: true, blocks: [{ kind: 'text', text: item.text }] }) }) };
      if (slowOutputIndex) {
        const pending = slowOutputIndex;
        handle.outputSnapshotAsync = async () => {
          await pending;
          return handle.outputSnapshot();
        };
      }
    } else {
      const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime(id),
        modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
        runnerRuntime: { async rpc(op) { return op === 'job.session'
          ? { ok: true, data: { status: 'done', round: drawing ? 1 : 2, started: recent / 1000, firstStarted: old / 1000, ended: (recent + 5000) / 1000, items: entries } }
          : { ok: true, data: op === 'runtime.models' ? modelCatalog(id) : {} }; } } });
      const session = await adapter.resumeSession({ native: { runner: { openOptions: { cwd, ref, resumePath: chatId } } } });
      live.add(session); handle = getRunnerSessionDetails(session).handle;
      await until(() => handle.snapshot().status === 'idle');
    }
    if (drawing) artifacts.bindTurnArchives(handle, drawing.readers);
    sessions.set(handle.ref, handle);
    return { ok: true, ref: handle.ref, cwd, sessionId: handle.sessionId, adapterId: id, displayName: handle.displayName, snapshot: handle.snapshot() };
  }
  app.whenReady().then(async () => {
    const openedDocuments = [];
    require('../main/attachment-files').install({ app, ipcMain, shell: {
      openPath: async target => { openedDocuments.push({ name: path.basename(target), bytes: fs.readFileSync(target, 'utf8') }); return ''; },
    } });
    const bridge = require('../main/agent-runtime/pi-session-bridge'); bridge.get = ref => sessions.get(ref);
    let restoredJournal, delayedIndex, selectedCwd;
    let streamingChat, delayedOpen, lateRef;
    const followUps = require('./fixtures/continued-output-preview.cjs').install(ipcMain, () => win.webContents);
    const snapshotOf = handle => {
      if (!handle) return undefined;
      const snapshot = followUps.snapshot(handle.ref) || handle.snapshot();
      if (restoredJournal) return { ...snapshot, fileChanges: restoredJournal };
      if (streamingChat !== handle.sessionId) return snapshot;
      return { ...snapshot, status: 'streaming', messages: [...snapshot.messages,
        { role: 'user', text: 'Draw another landscape.' },
        { role: 'assistant', done: false, blocks: [{ kind: 'text', text: 'Rendering another landscape.' }] }] };
    };
    const artifactIpc = { handle(name, handler) {
      ipcMain.handle(name, async (...args) => {
        if (name === 'pi-session-outputs' && delayedIndex &&
            (!delayedIndex.chatId || sessions.get(args[1])?.sessionId === delayedIndex.chatId)) {
          delayedIndex.requested = true;
          await delayedIndex.promise;
        }
        return handler(...args);
      });
    } };
    require('../main/pi-session/artifact-ipc').install({ app, ipcMain: artifactIpc, BrowserWindow, session: sessions, workDir: () => root });
    require('../main/work-preview').install({ app, ipcMain, BrowserWindow, WebContentsView, shell: { openExternal: async () => { throw Error('No external navigation in fixture'); } } });
    legacyHistory = await require('./fixtures/legacy-pi-website.cjs').create(app, root, sessions);
    const legacyId = legacyHistory.id;
    let continuation;
    ipcMain.handle('pi-session-open-application', () => ({ ok: true, handled: false }));
    ipcMain.handle('access-preferences-get', () => ({ ok: true, mode: 'standard' }));
    ipcMain.handle('pi-session-runtimes', () => ({ ok: true, runtimes: catalog.runtimes() }));
    ipcMain.handle('pi-session-open', async (_event, options) => {
      const held = delayedOpen?.id === options.chatId;
      if (held) await delayedOpen.promise;
      if (![legacyId, legacyHistory.retiredId].includes(options.chatId)) {
        const view = await restore(options.adapterId || 'pi', options.chatId);
        return { ...view, model: { id: 'fixture', label: 'Fixture model' }, snapshot: snapshotOf(sessions.get(view.ref)) };
      }
      const view = options.chatId === legacyId && continuation
        ? await legacyHistory.continued(continuation !== 'empty', continuation === 'original' ? legacyHistory.cwd : undefined) : await legacyHistory.preview(options.chatId);
      if (held) lateRef = view.ref;
      selectedCwd = view.cwd;
      sessions.set(view.ref, view);
      return { ok: true, ref: view.ref, cwd: view.cwd, sessionId: view.sessionId, adapterId: 'pi',
        localReplica: Boolean(view.localReplica), snapshot: snapshotOf(view) };
    });
    ipcMain.handle('pi-session-history', () => ({ ok: true, chats: [] }));
    ipcMain.handle('pi-session-runtime-models', (_event, adapterId) => modelCatalog(adapterId));
    ipcMain.handle('pi-session-snapshot', (_event, ref) => {
      const handle = sessions.get(ref);
      return handle ? { ok: true, snapshot: snapshotOf(handle) } : { ok: false };
    });
    ipcMain.handle('pi-session-select-model', (_event, ref, name, providerId) => {
      const spec = catalog.runtime(sessions.get(ref)?.adapterId);
      assert.ok(spec, 'A model choice must belong to a loaded conversation');
      const account = spec.modelMode === 'account' && spec.vendorModels;
      assert.equal(name, account ? require('../core/model-choice').vendorModelRef(spec.id, '') : 'fixture');
      assert.ok(!providerId, 'The fixture account and managed models have no Hub provider ID');
      return { ok: true, selection: { name, model: { id: name, label: 'Fixture model' } } };
    });
    ipcMain.handle('pi-session-release', async (_event, ref) => {
      artifacts.closeRef(ref);
      const handle = sessions.get(ref);
      if (handle?.historyPreview) await handle.close();
      sessions.delete(ref); return { ok: true };
    });
    const source = path.join(__dirname, 'fixtures/workbench-annotations.html'), scripts = [];
    const html = fs.readFileSync(source, 'utf8').replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attrs, body) => {
      const src = attrs.match(/src=["']([^"']+)/); scripts.push(src ? fs.readFileSync(path.resolve(path.dirname(source), src[1]), 'utf8') : body); return '';
    });
    scripts.unshift(fs.readFileSync(path.join(client, 'core/media-declaration.js'), 'utf8'),
      ...['chat-media', 'compose-candidate-navigation', 'chat-plugin-mention-model', 'chat-plugin-mention'].map(file =>
        fs.readFileSync(path.join(client, 'components/panels', file + '.js'), 'utf8')));
    const page = html.replace('<meta charset="utf-8">', '<meta charset="utf-8"><base href="' +
      pathToFileURL(path.dirname(source) + path.sep).href + '"><link rel="stylesheet" href="../../components/panels/chat-media.css">');
    win = new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: { preload: path.join(client, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (event.level === 'error') report.console = [...(report.console || []), event.message]; });
    const origin = pathToFileURL(path.join(client, 'desk.html')).href;
    await win.webContents.session.protocol.handle('file', request => request.url === origin
      ? new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      : electron.net.fetch(request.url, { bypassCustomProtocolHandlers: true }));
    const destroyedListeners = win.webContents.listenerCount('destroyed');
    // Keep the full catalog for fixture sizes, document formats and runtime selection in the UI.
    assert.ok(catalog.runtime('pi'), 'Legacy history requires Pi');
    const runtimes = catalog.runtimes().filter((_, index) => !shard || index % 2 === Number(shard[0]) - 1);
    assert.ok(runtimes.length, 'Empty runtime shard');
    for (const spec of runtimes) {
      const started = Date.now();
      mode = 'mixed';
      makeFiles(path.join(root, 'work-' + spec.id), spec.id);
      let firstId;
      for (let attempt = 0; attempt < 2; attempt++) {
        let releaseIndex;
        if (spec.id === 'pi' && !attempt) slowOutputIndex = new Promise(resolve => { releaseIndex = resolve; });
        await win.loadURL(origin);
        for (const file of JSON.parse(fs.readFileSync(path.join(client, 'core/locales/manifest.json')))) await js(fs.readFileSync(path.join(client, 'core/locales', file), 'utf8'));
        for (const file of ['core/i18n-dom.js', 'core/i18n.js']) await js(fs.readFileSync(path.join(client, file), 'utf8') + '\nvoid 0;');
        for (const script of scripts) await js(script + '\nvoid 0;');
        await js('SoduWorkI18n.setLocale(' + JSON.stringify(attempt ? 'en-US' : 'zh-CN') + ');NativeChat.enter("","archive-' + spec.id + '",{adapterId:' + JSON.stringify(spec.id) + '});void 0;');
        const selector = 'Array.from(document.querySelectorAll(".nmsg.ai [data-open-app]")).find(e=>e.textContent===' + JSON.stringify(name) + ')';
        if (releaseIndex) {
          const early = 'Array.from(document.querySelectorAll(".nmsg.ai .nmd code")).find(e=>e.textContent===' + JSON.stringify(name) + '&&!e.closest("[data-open-app]"))';
          try {
            await until(() => js('Boolean(' + early + ')'));
            await click(early);
            assert.equal(win.contentView.children.length, 0, 'the unresolved historical path cannot open native preview');
          } catch (error) {
            report.earlyPreview = await js('({lines: Array.from(document.querySelectorAll(".nmsg")).map(e => e.innerText), notices: window.notices, errors: window.errors})');
            throw error;
          } finally {
            releaseIndex();
            slowOutputIndex = null;
          }
        }
        await until(() => js('Boolean(' + selector + ')'));
        const id = await js(selector + '.dataset.openApp');
        if (!attempt) firstId = id; else assert.equal(id, firstId, 'artifact identity survives a new handle/ref');
        if (!releaseIndex) await click(selector);
        await until(async () => {
          for (const view of win.contentView.children) {
            if (view.webContents && !view.webContents.isDestroyed() && decodeURIComponent(view.webContents.getURL()).endsWith(name)) {
              return /可重新打开/.test(await view.webContents.executeJavaScript('document.body.innerText'));
            }
          }
          return false;
        });
        if (releaseIndex) report.cases.push('Pi history: one click before the output index opens verified HTML after attachment.');
        assert.equal(await js('ChatWorkbench.state().open'), true);
        await click('Array.from(document.querySelectorAll(".nmsg.ai [data-open-app]")).find(e=>e.textContent==="成果说明")');
        await until(() => js('document.querySelector(".ncw-markdown h1")?.textContent==="历史成果说明"'));
        assert.equal(await js('document.querySelector(".nmsg.ai .noutput-image") === null'), true,
          'the legacy workspace index has no turn receipt for this image');
        await click('document.querySelector("[data-wb-files]")');
        await click('Array.from(document.querySelectorAll(".ncw-files [data-wb-file]")).find(e=>e.querySelector("b")?.textContent==="示例.png")');
        await until(() => js('document.querySelector(".ncw-image img")?.naturalWidth===96'));
        assert.deepEqual(await js('window.errors'), []);
        if (spec.id === 'opencode' && attempt) fs.writeFileSync(path.join(out, 'reopened.png'), (await win.webContents.capturePage()).toPNG());
        await js('NativeChat.reset();void 0;');
        await until(() => win.contentView.children.length === 0);
        assert.equal(win.webContents.listenerCount('destroyed'), destroyedListeners, 'reopening previews must not accumulate owner cleanup listeners');
      }
      report.cases.push(spec.id + ': close/reopen twice; inline-code HTML opens real right WebContentsView; Markdown and PNG open in right panel; zh/en');
      for (const module of ['chat-decorate-carry', 'chat-deliveries']) {
        await js(fs.readFileSync(path.join(client, 'components/panels', module + '.js'), 'utf8'));
      }
      const originalWidth = 104, otherWidth = 156 + catalog.runtimes().findIndex(item => item.id === spec.id);
      const originalChat = 'drawing-a-' + spec.id, otherChat = 'drawing-b-' + spec.id;
      drawings.set(originalChat, await drawingFixture.create(root, originalChat, originalWidth));
      drawings.set(otherChat, await drawingFixture.create(root, otherChat, otherWidth));
      const visitImage = (id, size) => drawingFixture.visit({ js, until, click }, spec.id, id, size);
      streamingChat = originalChat;
      await visitImage(originalChat, originalWidth);
      await until(() => js('document.querySelector("#nchatScroll").textContent.includes("Rendering another landscape.")'));
      assert.equal(await js('document.querySelector(\'.nmsg.ai[data-delivery-current="false"] [data-output-image] img\')?.naturalWidth'), originalWidth,
        'the earlier turn retains its clickable archived image while a new turn runs');
      await visitImage(otherChat, otherWidth);
      await visitImage(originalChat, originalWidth);
      streamingChat = null;
      await visitImage(otherChat, otherWidth);
      await visitImage(originalChat, originalWidth);
      await js('NativeChat.reset();void 0;');
      report.cases.push(spec.id + ': switch away and back during a later turn and after completion; '
        + 'inline and clicked previews decode the correct same-named image in each chat');
      const officeId = 'office-' + spec.id;
      const extension = ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'][catalog.runtimes().findIndex(item => item.id === spec.id) % 6] || 'docx';
      const filename = '季度 汇总.' + extension;
      drawings.set(officeId, await drawingFixture.createArtifact(root, officeId, 'documents/' + filename,
        Buffer.from(officeId), 'Export the quarterly report.'));
      const visit = id => js('NativeChat.enter("",' + JSON.stringify(id) + ',{adapterId:' + JSON.stringify(spec.id) + '});void 0;');
      for (const selector of ['.nmsg.ai .ntext [data-open-app]', '.ndelivery [data-open-app]']) {
        const count = openedDocuments.length;
        await visit(officeId);
        const button = 'document.querySelector(' + JSON.stringify(selector) + ')';
        await until(() => js('Boolean(' + button + ') && ChatWorkbench.state().count > 0'));
        assert.equal(openedDocuments.length, count);
        assert.equal(await js('ChatWorkbench.state().open'), false);
        await click(button);
        await until(() => openedDocuments.length > count);
        assert.deepEqual(openedDocuments.slice(count), [{ name: filename, bytes: officeId }]);
        await visitImage(otherChat, otherWidth);
      }
      for (const switchAway of [true, false]) {
        const count = openedDocuments.length;
        delayedIndex = { chatId: officeId, ...Promise.withResolvers() };
        await visit(officeId);
        await until(() => delayedIndex.requested);
        const link = 'document.querySelector(".nmsg.ai .ntext a, .nmsg.ai .ntext [data-open-app]")';
        await until(() => js('Boolean(' + link + ')'));
        await click(link);
        await until(() => js('Boolean(document.querySelector(".ncw-loading[role=status]"))'));
        if (switchAway) {
          await visit(otherChat);
          await until(() => js('document.querySelector(".noutput-image img")?.naturalWidth === ' + otherWidth));
        }
        delayedIndex.resolve(); delayedIndex = null;
        if (switchAway) {
          assert.equal(openedDocuments.length, count);
        } else {
          await until(() => openedDocuments.length > count);
          assert.deepEqual(openedDocuments.slice(count), [{ name: filename, bytes: officeId }]);
          assert.equal(await js('ChatWorkbench.state().open'), false);
        }
      }
      report.cases.push(spec.id + ': explicitly open the archived .' + extension + ' by link and by card after switching chats; '
        + 'an early click opens one authenticated document or is cancelled by navigation');
      mode = 'markdown';
      const work = path.join(root, 'work-' + spec.id);
      fs.unlinkSync(path.join(work, 'index.html'));
      fs.unlinkSync(path.join(work, '.soduwork', 'delivery.json'));
      const reportName = '2026-09-30-soduwork-2026-09-30.md';
      fs.mkdirSync(path.join(work, 'deep-research', 'reports'), {recursive:true});
      const reportPath = path.join(work, 'deep-research', 'reports', reportName);
      fs.writeFileSync(reportPath, '# Markdown 交付验收\n\n子目录报告可以直接查看。');
      fs.utimesSync(reportPath,new Date(recent+2000),new Date(recent+2000));
      const historicalLink = 'Array.from(document.querySelectorAll(".nmsg.ai [data-open-app]")).find(e=>e.textContent===' + JSON.stringify(reportName) + ')';
      const documentId = 'report-' + spec.id;
      await js('SoduWorkAPI.myModels = async () => ({usable:[{id:"fixture",name:"fixture",label:"Fixture model"}]});void 0;');
      await visit(documentId);
      await until(() => js('Boolean(' + historicalLink + ') && ChatWorkbench.state().count > 0'));
      assert.equal(await js('ChatWorkbench.state().open'), false, spec.id + ': an unclicked historical report opened automatically');
      await visit(otherChat);
      await until(() => js('document.querySelector(\'.nmsg.ai .noutput-image [data-media-state="ready"] img\')?.naturalWidth===' + otherWidth));
      assert.equal(await js('ChatWorkbench.state().open'), false, spec.id + ': switching to a chat automatically opened its archived drawing');
      delayedIndex = { chatId: documentId, ...Promise.withResolvers() };
      await visit(documentId);
      await until(() => delayedIndex.requested);
      const currentRef = await js('NativeChat.sessionInfo().ref');
      await followUps.verify({ js, click, until, handle: sessions.get(currentRef), historicalLink,
        releaseIndex() { delayedIndex.resolve(); delayedIndex = null; } });
      fs.writeFileSync(path.join(out,spec.id+'-markdown.png'),(await win.webContents.capturePage()).toPNG());
      await js('NativeChat.reset();void 0;');
      report.cases.push(spec.id + ': unclicked history stays closed across switches, text and attachment follow-ups; the new output auto-opens and the archived report opens on click');
      console.log('output-reopen', spec.id, Date.now() - started, 'ms');
    }
    function finish() {
      assert.deepEqual(report.console || [], []);
      assert.equal(openedDocuments.length, runtimes.length * 3, 'only explicit clicks in the active chat open a document');
      report.ok = true;
    }
    // The legacy switch case reopens archive-pi, so run these shared cases with its workspace.
    if (!runtimes.some(spec => spec.id === 'pi')) return finish();
    await js(fs.readFileSync(path.join(client, 'components/panels/chat-deliveries.js'), 'utf8'));
    win.showInactive();
    await js('SoduWorkI18n.setLocale("zh-CN");void 0;');
    async function website(heading, action = '') {
      let visibleWebsite;
      const check = async () => {
        const slot = await js(`(() => {
          const rect = document.querySelector('[data-wb-native]')?.getBoundingClientRect();
          if (!rect || rect.x < innerWidth / 3 || rect.width < 240 || rect.height < 200 ||
              rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1) return null;
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        })()`);
        if (!slot) return false;
        for (const view of win.contentView.children) {
          if (!view.getVisible() || !view.webContents || view.webContents.isDestroyed()) continue;
          const bounds = view.getBounds();
          if (Object.keys(slot).some(key => Math.abs(slot[key] - bounds[key]) > 2)) continue;
          if (await view.webContents.executeJavaScript('document.querySelector("h1")?.textContent') === heading) {
            visibleWebsite = view; return true;
          }
        }
        return false;
      };
      try { await until(check); }
      catch {
        const headings = await Promise.all(win.contentView.children.filter(view => view.getVisible() && !view.webContents.isDestroyed())
          .map(view => view.webContents.executeJavaScript('document.body?.innerText.slice(0, 200)')));
        const panel = await js(`({ state: ChatWorkbench.state(), selected: document.querySelector('[role="tab"][aria-selected="true"]')?.innerText,
          body: document.querySelector(".ncw-body")?.innerText.slice(0, 200), notices: window.notices.slice(-2) })`);
        throw Error('Expected visible website ' + heading + ', observed ' + JSON.stringify({ action, headings, panel }));
      }
      assert.equal(await js('ChatWorkbench.state().open'), true);
      return visibleWebsite;
    }
    async function captureWebsite(view) {
      // Chromium can acknowledge navigation before the child compositor has
      // produced its first frame after a Windows view becomes visible.
      let image;
      await until(async () => {
        try { image = await view.webContents.capturePage(undefined, { stayAwake: true }); }
        catch (error) { if (error.message !== 'UnknownVizError') throw error; return false; }
        return !image.isEmpty();
      });
      return image;
    }
    const reset = async () => {
      await js('NativeChat.reset();void 0;');
      await until(() => win.contentView.children.length === 0);
    };
    const enter = id => js('NativeChat.enter("",' + JSON.stringify(id) + ',{adapterId:"pi"});void 0');
    for (let visit = 0; visit < 2; visit++) {
      await enter(legacyId);
      const link = visit ? 'document.querySelector(".ndelivery [data-open-app]")'
        : 'Array.from(document.querySelectorAll(".nmsg.ai [data-open-app]")).find(e => e.textContent === "index.html")';
      await until(() => js('Boolean(' + link + ')'));
      await click('document.querySelector("#nchatMode")');
      await until(() => js(`!document.querySelector('#nchatAccessPop').hidden &&
        document.querySelector('[data-access-mode="full"]').matches('[aria-pressed="true"]:enabled')`));
      await click('document.querySelector("#nchatMode")');
      await click(link);
      const visibleWebsite = await website(legacyHistory.oldHeading);
      if (visit) {
        const pixels = await captureWebsite(visibleWebsite);
        assert.ok(!pixels.isEmpty());
        fs.writeFileSync(path.join(out, 'legacy-pi-website-preview.png'), pixels.toPNG());
      }
      await reset();
    }
    report.cases.push('Pi 1.13.19 archive: full permission remains selected and available; click the historical HTML filename, reopen the chat, click its delivery card and verify the original heading in the right WebContentsView');
    async function retainedWebsite(live) {
      const oldRoot = legacyHistory.retiredRoot;
      restoredJournal = { cwd: oldRoot, turnId: 'user-' + legacyId, capturedAt: Date.now(),
        files: [{ path: 'index.html', action: 'created', after: { path: 'index.html', exists: true, text: 'Stale journal text' } }] };
      delayedIndex = Promise.withResolvers();
      await enter(legacyId);
      if (live) {
        await until(() => js('ChatWorkbench.state().count > 0'));
        const current = { path: path.join(selectedCwd, 'index.html'), name: 'index.html', kind: 'website' };
        assert.equal(await js('ChatWorkbench.openInput(' + JSON.stringify(current) + ')'), true);
        await website(legacyHistory.newHeading);
      }
      await until(() => js('ChatWorkbench.openOutput(' + JSON.stringify(oldRoot + '/index.html') + ')'));
      await until(() => js('Boolean(document.querySelector(".ncw-browser-error:not([hidden])"))'));
      if (live) assert.match(await js('document.querySelector(".ncw-browser-error").textContent'), /当前会话工作区/);
      const selected = 'document.querySelector(\'[role="tab"][aria-selected="true"]\').dataset.wbTab';
      const pendingTab = await js(selected);
      assert.equal(await js('document.querySelector("[data-wb-native] span").checkVisibility()'), false);
      await until(() => !win.contentView.children.some(view => view.getVisible()));
      delayedIndex.resolve(); delayedIndex = null;
      await website(legacyHistory.oldHeading);
      assert.equal(await js(selected), pendingTab);
      if (!live) assert.equal(await js('document.querySelectorAll(\'.ncw-tabs [role="tab"]\').length'), 1);
      assert.equal(await js('document.querySelector(".ncw-browser-error").hidden'), true);
      restoredJournal = null;
      await reset();
      report.cases.push((live ? 'Continued Pi chat with a same-named result' : 'Reopened Pi archive') +
        ': a selected HTML tab with a retired macOS path shows the original page in place when the verified index arrives');
    }
    await retainedWebsite(false);
    for (const scenario of ['empty', 'collision', 'retired']) {
      continuation = scenario;
      await enter(scenario === 'retired' ? legacyHistory.retiredId : legacyId);
      async function checkResult(heading, selector) {
        const reply = 'Array.from(document.querySelectorAll(".nmsg.ai")).find(e => e.querySelector(".ntext")?.textContent.includes(' +
          JSON.stringify(heading) + '))';
        const target = '(' + reply + ')?.querySelector(' + JSON.stringify(selector) + ')';
        try { await until(() => js('Boolean(' + target + ')')); }
        catch { throw Error(scenario + ': ' + heading + ' missing ' + selector); }
        if (await js('ChatWorkbench.state().open')) {
          await click('document.querySelector("[data-wb-close]")');
          await until(() => !win.contentView.children.some(view => view.getVisible()));
        }
        await click(target);
        return website(heading);
      }
      const oldPage = await checkResult(legacyHistory.oldHeading, '.ndelivery [data-open-app]');
      if (scenario === 'collision') {
        const image = await captureWebsite(oldPage);
        assert.ok(!image.isEmpty());
        fs.writeFileSync(path.join(out, 'continued-pi-website-preview.png'), image.toPNG());
      }
      await checkResult(legacyHistory.oldHeading, '.ntext [data-open-app]');
      await reset();
      report.cases.push({
        empty: 'Pi continuation in an empty workspace: original card and filename open the original website',
        collision: 'Pi continuation with a different same-named file: original card and filename open the original website',
        retired: 'Upgraded multi-segment Pi history: retired turn card and filename open the original website',
      }[scenario]);
    }
    continuation = 'collision';
    await retainedWebsite(true);
    mode = 'mixed';
    for (const action of ['retired', 'relative', 'foreign', 'close', 'switch', 'current']) {
      const switchAway = action === 'switch';
      if (action === 'current') continuation = 'original';
      const label = { retired: '原位置', foreign: '其他目录', current: '当前目录' }[action] || 'index.html';
      const earlyLink = 'Array.from(document.querySelectorAll(".nmsg.ai .ntext a, .nmsg.ai .ntext [data-open-app]")).find(link => ' +
        'link.closest(".ntext").textContent.includes(' + JSON.stringify(legacyHistory.oldHeading) + ') && link.textContent === ' + JSON.stringify(label) + ')';
      lateRef = '';
      delayedOpen = { id: legacyId, ...Promise.withResolvers() };
      delayedIndex = Promise.withResolvers();
      await enter(legacyId);
      await click(earlyLink);
      const selected = 'document.querySelector(\'[role="tab"][aria-selected="true"]\')?.dataset.wbTab';
      await until(() => js(selected));
      const earlyTab = await js(selected);
      assert.ok(earlyTab, 'first click selects a tab before the native session attaches');
      assert.equal(await js('Boolean(document.querySelector(".ncw-loading[role=status]"))'), true);
      assert.equal(win.contentView.children.some(view => view.getVisible()), false);
      if (action === 'close') {
        await click('document.querySelector("[data-wb-tab-close]")');
        await until(() => js('!ChatWorkbench.state().open'));
      } else if (switchAway) {
        await enter('archive-pi');
        await until(() => js('document.querySelector("#nchatScroll").textContent.includes("生成网页与说明")'));
      }
      delayedOpen.resolve(); delayedOpen = null;
      if (!switchAway) {
        await until(() => delayedIndex.requested);
        if (action !== 'close') assert.equal(await js(selected), earlyTab);
        assert.equal(win.contentView.children.some(view => view.getVisible()), false);
      }
      delayedIndex.resolve(); delayedIndex = null;
      if (action === 'close') {
        await until(() => js('ChatWorkbench.state().count>0'));
        assert.equal(await js('ChatWorkbench.state().open'), false);
        assert.equal(win.contentView.children.some(view => view.getVisible()), false);
      } else if (action === 'foreign') {
        await until(() => js('document.querySelector(".ncw-body")?.textContent.includes("这条会话中没有可打开的对应文件")'));
        assert.equal(await js(selected), earlyTab);
        assert.equal(win.contentView.children.some(view => view.getVisible()), false);
      } else if (!switchAway) {
        await website(legacyHistory.oldHeading, action);
        assert.equal(await js(selected), earlyTab);
      } else {
        await until(() => lateRef && !sessions.has(lateRef));
        await until(() => js('ChatWorkbench.state().count>0'));
        assert.notEqual(await js(selected), earlyTab);
        for (const view of win.contentView.children) if (view.getVisible()) {
          assert.notEqual(await view.webContents.executeJavaScript('document.querySelector("h1")?.textContent'), legacyHistory.oldHeading);
        }
      }
      await reset();
    }
    report.cases.push('Cached HTML links wait for attachment and the originating version. Relative, current and retired absolute locations reopen, a foreign same-name path is refused, and closing or switching cancels the late result');
    finish();
  }).catch(error => { report.error = error.stack || String(error); })
    .finally(async () => {
      for (const session of live) await session.dispose(); artifacts.closeAll(); await legacyHistory?.close();
      win?.destroy(); fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
      app.exit(report.ok ? 0 : 1);
    });
}
