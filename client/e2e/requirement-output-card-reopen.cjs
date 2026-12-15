'use strict';

// Real result card, delegated mouse handling and native Chromium file preview with isolated task bytes.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'requirement-output-card-')));
  require('node:child_process').spawn(electron, [__filename, root], { env, stdio: 'inherit' })
    .on('close', async code => {
      process.exitCode = code ?? 1;
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    });
} else {
  const { app, BrowserWindow, ipcMain, WebContentsView } = electron;
  const client = path.resolve(__dirname, '..'), ref = 'accepted-task-session';
  const root = process.argv[2];
  const cwd = path.join(root, 'work'), file = path.join(cwd, 'index.html');
  fs.mkdirSync(cwd);
  fs.writeFileSync(file, '<!doctype html><title>Requirement output</title><h1>Accepted website</h1>');
  const page = { id: 'page', taskId: 'task', filename: 'index.html', role: 'output', size: fs.statSync(file).size };
  const olderFile = path.join(cwd, 'previous', 'index.html');
  fs.mkdirSync(path.dirname(olderFile));
  fs.writeFileSync(olderFile, '<!doctype html><title>Earlier delivery</title><h1>Original star map</h1>');
  const older = { ...page, id: 'earlier-page', size: fs.statSync(olderFile).size,
    evidenceMeta: { category: 'primary', identifier: 'earlier-turn', conversationId: ref } };
  const handle = { cwd, ref, sessionId: ref, snapshot: () => ({ status: 'idle' }) };
  app.setPath('userData', path.join(root, 'profile'));
  app.on('window-all-closed', () => {});
  async function until(fn, label) {
    for (let i = 0; i < 150; i++) {
      if (await fn()) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw Error('Timed out: ' + label);
  }
  async function check() {
    require('../main/agent-runtime/pi-session-bridge').get = id => id === ref ? handle : null;
    require('../main/work-preview').install({ app, ipcMain, BrowserWindow, WebContentsView });

    const fixture = path.join(root, 'requirement-preview.html');
    const scripts = ['chat-output-links', 'chat-deliveries', 'chat-dom-patch', 'panels-chat-tools', 'chat-workspace-info',
      'chat-workspace-split', 'chat-workspace-controls', 'panels-chat-workspace', 'library-transfer', 'chat-composer-bindings', 'chat-reading-position', 'chat-turn-summary',
      'chat-context-meter', 'chat-scroll-follow', 'chat-markdown', 'chat-acceptance-results', 'chat-message-renderer'];
    fs.writeFileSync(fixture, `<!doctype html><meta charset="utf-8"><base href="${pathToFileURL(client + path.sep).href}">
      <link rel="stylesheet" href="theme/variables.css"><link rel="stylesheet" href="components/panels/panels-chat.css">
      <link rel="stylesheet" href="components/panels/library-transfer.css">
      <style>body{margin:0}#chat,.nchat-stage{height:100vh}.nchat-stage{display:flex}.nchat-main{flex:1;min-width:0;padding:22px}</style>
      <main class="nchat" id="chat"><div class="nchat-stage"><section class="nchat-main">
      <div id="nchatScroll"><div data-history-status></div><div id="nchatList"><div class="nmsg user">制作网页</div><div class="nmsg ai" data-output-task="task"><div class="nmd">index.html</div></div></div></div>
      <div hidden><textarea id="nchatInput"></textarea><button id="nchatSend"></button><div id="nchatQueue"></div><div id="nchatTaskSuggest"></div></div>
      </section></div></main><script src="core/named-deliverables.js"></script>${scripts.map(name => '<script src="components/panels/' + name + '.js"></script>').join('')}`);
    const win = new BrowserWindow({ show: false, width: 1100, height: 700, webPreferences: {
      preload: path.join(client, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    const js = code => win.webContents.executeJavaScript(code, true);
    // Stub the Hub attachment transfer and saved-library receipt; the production
    // resolver, card, click bindings and native preview operate on a real HTML file.
    let preparations = 0, earlierPreparations = 0;
    ipcMain.handle('attachment-materialize', (event, input) => {
      assert.equal(event.sender, win.webContents);
      assert.deepEqual([input.ref, input.taskId], [ref, page.taskId]);
      const selected = [page, older].find(row => row.id === input.attachmentId);
      assert.ok(selected, 'prepare exactly the selected attachment');
      if (selected === older) earlierPreparations++; else preparations++;
      return { ok: true, artifacts: [{ attachmentId: selected.id, path: selected === older ? olderFile : file,
        name: selected.filename, size: selected.size }] };
    });
    async function click(selector) {
      const point = await js(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const rect = el.getBoundingClientRect();
        const point = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
        if (!el.contains(document.elementFromPoint(point.x, point.y))) throw Error('Click target is covered: ' + el.className);
        return point;})()`);
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    }
    const visiblePage = () => win.contentView.children.find(view => view.getVisible() && view.webContents?.getTitle() === 'Requirement output');
    async function verifyOpened(label) {
      await until(visiblePage, label);
      assert.equal(await visiblePage().webContents.executeJavaScript('document.querySelector("h1").textContent'), 'Accepted website');
    }
    try {
      await win.loadFile(fixture);
      await js(`(async()=>{
        const root = document.querySelector('#chat'), list = root.querySelector('#nchatList');
        const page = ${JSON.stringify(page)}, ref = ${JSON.stringify(ref)};
        const api = { outputs: async () => ({ ok: true, files: [] }), openDeliveryArchive: async (ref, ids) => {
          window.openedArchive = { ref, ids }; return { ok: true };
        } };
        window.SoduWorkAPI = { listAttachments: async () => [page], taskStorageKey: () => 'isolated-owner',
          libraryOutputKey: () => 'saved-page', getLibraryOutputStatus: async () => ({ item: { id: 'saved-page' } }) };
        const snapshot = { status: 'idle', messages: [{ role: 'user', text: '制作网页' },
          { role: 'assistant', taskId: page.taskId, done: true, text: 'index.html' }] };
        const files = await ChatOutputLinks.load(api, ref, [page.taskId], [], SoduWorkAPI);
        ChatComposerBindings.create({ _ref: ref, _api: () => api, _wd: { dir: ${JSON.stringify(cwd)} }, _paintBar() {} })._bind(root);
        LibraryTransfer.decorateOutputs(list, files, ref, snapshot);
        ChatWorkbench.render(root, snapshot, files);
      })()`);
      const row = '.noutput-library-row';
      await until(() => js(`!!document.querySelector('${row} .library-save-action.is-saved')`), 'saved requirement output card');
      await verifyOpened('automatically opened task attachment');
      for (const target of ['.noutput-library-name', '.noutput-library-file-icon']) {
        await click('[data-wb-close]');
        await until(async () => !await js('ChatWorkbench.state().open') && !visiblePage(), 'manual preview close');
        await click(row + ' ' + target);
        await verifyOpened('reopen original task card from ' + target);
      }
      assert.equal(preparations, 1, 'reopening reuses the authorized local file');
      await click('[data-wb-close]');
      await until(async () => !visiblePage(), 'closing preview before reopening history');
      for (const passive of [false, true]) {
        const owners = await js(`(async () => {
          const root = document.querySelector('#chat'), list = root.querySelector('#nchatList');
          const ref = ${JSON.stringify(ref)}, page = ${JSON.stringify(page)};
          const submissionId = 'send-first', conversationId = 'logical-requirement';
          const receipt = { ...page, evidenceMeta: { category: 'primary', provider: 'conversation', identifier: submissionId, conversationId } };
          const before = { role: 'user', text: '创建网页', submissionId };
          const after = { role: 'user', text: '在会话中分析', attachments: [{ name: 'index.html' }] };
          const snapshot = { status: 'idle', localReplica: ${passive}, messages: [before,
            { role: 'assistant', done: true, blocks: [{ kind: 'text', text: '登记关键验证截图。' }] },
            after, { role: 'assistant', done: true, blocks: [{ kind: 'text', text: '核验完成。' }] }] };
          SoduWorkAPI.listAttachments = async () => [receipt];
          const files = await ChatOutputLinks.load({ outputs: async () => ({ ok: true, artifacts: [] }) },
            ref, [page.taskId], [], SoduWorkAPI, { conversationId, historyOnly: ${passive} });
          const html = '<div class="nmsg user" data-chat-node="message:0">创建网页</div>' +
            '<div class="nmsg ai" data-chat-node="message:1" data-message-owner="1" data-delivery-final="false" data-delivery-current="false"><div class="nmd">登记关键验证截图。</div></div>' +
            '<div class="nmsg user" data-chat-node="message:2">在会话中分析 <span>index.html</span></div>' +
            '<div class="nmsg ai" data-chat-node="message:3" data-message-owner="3" data-delivery-final="true" data-delivery-current="true"><div class="nmd">核验完成。</div></div>';
          list.innerHTML = ChatOutputLinks.decorate(html, files, ref, snapshot);
          ChatWorkbench.render(root, snapshot, files);
          return [...list.querySelectorAll('.noutput-library-row,.ndelivery')].map(node => node.closest('.nmsg')?.dataset.chatNode);
        })()`);
        assert.deepEqual(owners, ['message:1'], 'one delivery card stays above the analysis request on cold open');
      }
      await click(row + ' .noutput-library-name');
      await verifyOpened('open the original website from the historical turn');
      await click('[data-wb-close]');
      await until(async () => !visiblePage(), 'close preview before paging');
      const paged = await js(`(async () => {
        const root = document.querySelector('#chat'), list = root.querySelector('#nchatList');
        const ref = ${JSON.stringify(ref)}, older = ${JSON.stringify(older)};
        const assistant = text => ({ role: 'assistant', done: true, blocks: [{ kind: 'text', text }] });
        const earlier = { localReplica: true, status: 'idle', tools: [], turnMetrics: [],
          messages: Array.from({ length: 80 }, (_, i) => i % 2 ? assistant('收到') : { role: 'user', text: '普通对话' }),
          history: { messageStart: 0, messageEnd: 80, totalMessages: 82, nextIsUser: true,
            pageRevision: 'qa-revision', messageIndices: Array.from({length:80}, (_, i) => i) } };
        earlier.messages[76] = { role: 'user', text: '创建星图', submissionId: 'earlier-turn' };
        earlier.messages[77] = assistant('网页已生成');
        earlier.messages[78] = { role: 'user', text: '在会话中分析', attachments: [{name: 'index.html'}] };
        const tail = { localReplica: true, status: 'idle', messages: [{ role: 'user', text: '继续' }, assistant('收到')],
          history: { messageStart: 80, messageEnd: 82, totalMessages: 82, messageIndices: [80,81], pageRevision:'qa-revision' } };
        list.innerHTML = '<div class="nmsg user">继续</div><div class="nmsg ai">收到</div>';
        const requests = [];
        let listings = 0;
        const api = { snapshot: async (id, options) => { requests.push([id, options.messageEnd]); return {ok:true, snapshot: earlier}; },
          outputs: async () => ({ok:true, files:[]}) };
        SoduWorkAPI.listAttachments = async () => { listings++; return [older]; };
        const zip = { artifactId: 'version:bundle', originalArtifactId: 'bundle', name: 'bundle.zip', relative: 'bundle.zip',
          kind: 'archive', size: 20, primary: true, versionId: 'frozen', turnId: 'earlier-turn', userMessageIndex: 76 };
        const ctx = { _mount: () => root, _api: () => api, _ref: ref, _snap: tail, _outs: [zip],
          esc: ChatTools.esc, _collabEntries: () => [], _sessionOptions: {} };
        Object.assign(ctx, ChatMessageRenderer.create(ctx));
        const reading = ChatReadingPosition.create(ctx);
        reading.bind(ref, 'isolated-owner');
        await reading.openEarlier(80, () => true);
        const empty = root.querySelectorAll('.nchat-history-page .noutput-library-row').length;
        ctx._outs = await ChatOutputLinks.load(api, ref, [older.taskId], [], SoduWorkAPI,
          {conversationId: ref, historyOnly: true});
        ChatWorkbench.render(root, tail, ctx._outs);
        reading.alignEarlier(tail, 80);
        reading.alignEarlier(tail, 80);
        const owners = [...root.querySelectorAll('.nchat-archive .noutput-library-row')].map(row => row.closest('[data-history-index]').dataset.historyIndex);
        return {empty, owners, listings, requests, archiveRows: root.querySelectorAll('.nchat-history-page .nmsg').length};
      })()`);
      assert.deepEqual(paged, { empty: 0, owners: ['77'], listings: 1, requests: [[ref, 80]], archiveRows: 80 });
      assert.equal(earlierPreparations, 0, 'loading earlier messages never downloads the website');
      const archiveButton = '.nchat-archive [data-history-index="77"] .noutput-library-name';
      await js(`document.querySelector('${archiveButton}').scrollIntoView({block:'center'})`);
      await click(archiveButton);
      const earlyView = () => win.contentView.children.find(view => view.getVisible() && view.webContents?.getTitle() === 'Earlier delivery');
      await until(earlyView, 'open the earlier-page historical attachment by clicking its own card');
      assert.equal(await earlyView().webContents.executeJavaScript('document.querySelector("h1").textContent'), 'Original star map');
      assert.equal(earlierPreparations, 1);
      await click('[data-wb-close]');
      const archiveHeading = '.nchat-archive [data-history-index="77"] .ndelivery-heading [data-delivery-archive]';
      await js(`document.querySelector('${archiveHeading}').scrollIntoView({block:'center'})`);
      await click(archiveHeading);
      await until(() => js('Boolean(window.openedArchive)'), 'open a ZIP by its title on an earlier history page');
      assert.deepEqual(await js('openedArchive'), { ref, ids: ['version:bundle'] });

    } catch (error) {
      console.error('Task preview diagnostics', { preparations, state: await js('ChatWorkbench.state()'),
        views: win.contentView.children.map(view => ({ visible: view.getVisible(), title: view.webContents.getTitle() })) });
      throw error;
    } finally {
      ipcMain.removeHandler('attachment-materialize');
      win.destroy();
    }
  }
  app.whenReady().then(check).then(() => {
    console.log('Passed: original and paged requirement cards reopen their HTML after late delivery metadata, and paged ZIP titles open their own archive.');
  }).catch(error => {
    console.error(error); process.exitCode = 1;
  }).finally(async () => {
    require('../main/conversation/artifact-runtime').closeRef(ref);
    app.exit(process.exitCode || 0);
  });
}
