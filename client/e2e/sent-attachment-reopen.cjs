'use strict';

// Exercise the installed preload, send IPC, SQLite history and message-card click
// handlers twice against one disposable profile. Inference, external services
// and OS handoff are simulated. A separate Electron process reopens the archive.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const electron = require('electron');

if (typeof electron === 'string') {
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-sent-attachments-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  try {
    for (const phase of ['send', 'restart']) {
      const child = spawnSync(electron, [__filename, root, phase], { env, stdio: 'inherit', timeout: 60000, killSignal: 'SIGKILL' });
      if (child.error) throw child.error;
      if (child.status !== 0) { process.exitCode = child.status ?? 1; break; }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
  const { app, BrowserWindow, ipcMain, nativeImage } = electron;
  // Surface asynchronous main-process failures without opening a native error dialog.
  process.on('uncaughtException', error => { console.error(error.stack); process.exit(1); });
  const client = path.resolve(__dirname, '..'), [root, phase] = process.argv.slice(2);
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^soduwork-sent-attachments-[a-zA-Z0-9]+$/);
  assert.ok(['send', 'restart'].includes(phase));
  const profile = path.join(root, 'profile'), work = path.join(root, 'work');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('documents', root);
  app.setPath('temp', root);
  fs.writeFileSync(path.join(profile, 'chat-config.json'), JSON.stringify({ workDir: work }));
  const fixture = require('../tests/helpers/platform-session-fixture.cjs');
  const identity = fixture.identity();
  const contract = require('../main/pi-session/attachment-contract');
  const state = path.join(root, 'fixture.json');
  const ids = phase === 'send' ? {} : JSON.parse(fs.readFileSync(state, 'utf8'));
  const checks = [];
  let win, bridge, capturedImage, capturedDocument;
  const js = code => win.webContents.executeJavaScript(code, true);
  async function until(check, label) {
    for (let i = 0; i < 160; i++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const reason = await js('({errors:window.errors,notices:window.notices,message:document.querySelector(".catt-preview-body")?.innerText||document.body.innerText.slice(-600)})');
    throw Error('Timed out waiting for ' + label + ': ' + JSON.stringify(reason));
  }
  function fakeInference() {
    const runtime = require('../main/agent-runtime/pi-session-bridge');
    const nativeGet = runtime.get, live = new Map();
    runtime.get = ref => live.get(ref) || nativeGet(ref);
    runtime.open = async ({ ref, cwd }) => {
      const sessionId = require('node:crypto').randomUUID();
      const file = path.join(profile, 'pi-agent', 'sessions', 'fixture', sessionId + '.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ type: 'session', id: sessionId, cwd, timestamp: new Date().toISOString() }) + '\n');
      const listeners = new Set();
      const messages = [];
      const handle = { ref, cwd, sessionId, adapterId: 'pi', displayName: 'Pi',
        model: { id: 'fixture', name: 'fixture', label: 'Fixture' },
        on(listener) { listeners.add(listener); return () => listeners.delete(listener); }, status: () => 'idle', inFlight: () => false,
        snapshot: () => ({ status: 'idle', messages, tools: [], modelSelection: { name: 'fixture', model: handle.model } }),
        historyRow: () => ({ id: sessionId, ref, adapterId: 'pi', cwd, path: file, count: messages.length,
          workOwner: require('../main/conversation/runtime-segments').scope(identity), creator: { account: 'one', hub: identity.hub } }),
        close: () => live.delete(ref),
        async submit(text, files) {
          const content = contract.augment(text, files), at = Date.now();
          fs.appendFileSync(file, [{ role: 'user', content, timestamp: at }, { role: 'assistant', stopReason: 'stop',
            content: [{ type: 'text', text: 'Received the synthetic files.' }], timestamp: at + 1 }]
            .map(message => JSON.stringify({ type: 'message', message })).join('\n') + '\n');
          messages.push({ role: 'user', text, attachments: contract.parse(content).files, sentAt: at },
            { role: 'assistant', done: true, blocks: [{ kind: 'text', text: 'Received the synthetic files.' }] });
          for (const listener of listeners) listener({ kind: 'settled' }, handle.snapshot());
          return { accepted: true, completion: Promise.resolve({ ok: true }) };
        } };
      live.set(ref, handle);
      return { ok: true, session: handle };
    };
    return live;
  }
  async function openHistory(id) {
    await js('NativeChat.enter("",' + JSON.stringify(id) + ',{adapterId:"pi"})');
    const pane = require('../main/agent-runtime/pi-session-bridge').list().find(h => h.sessionId === id && h.historyPreview && !h.detached);
    assert.ok(pane && pane.localReplica, 'Opening history must use a real passive archive: ' + JSON.stringify(await js('notices')));
    return pane.ref;
  }
  async function inspect(files, keepPdf = false) {
    let pdf;
    const image = 'Array.from(document.querySelectorAll("[data-catt-message-image]")).at(-1)';
    await until(() => js('document.querySelectorAll("[data-catt-message-image]").length === 2'), 'both same-name image cards');
    await js(image + '.click()');
    await until(() => js('Boolean(document.querySelector(".catt-preview-body img")?.naturalWidth)'), 'original PNG preview');
    const rgba = await js(`(() => {
      const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
      ctx.drawImage(document.querySelector('.catt-preview-body img'), 0, 0);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    })()`);
    assert.deepEqual(rgba, [241, 39, 11, 255]);
    capturedImage = null;
    await js('document.querySelector("[data-catt-preview-copy]").click()');
    await until(() => capturedImage, 'in-memory clipboard write');
    assert.deepEqual(capturedImage, nativeImage.createFromBuffer(files[0].body).toBitmap());
    await js('document.querySelector("[data-catt-preview-close]").click()');
    for (const file of files.slice(1)) {
      const selector = 'Array.from(document.querySelectorAll("[data-catt-message-file]")).find(b=>b.textContent.includes(' + JSON.stringify(file.name) + '))';
      assert.ok(await js('Boolean(' + selector + ')'), file.name + ' should render an interactive card');
      capturedDocument = null;
      await js(selector + '.click()');
      if (file.name.endsWith('.pdf')) {
        let viewer;
        await until(() => {
          viewer = BrowserWindow.getAllWindows().find(w => w !== win && !w.isDestroyed() &&
            w.webContents.getURL().startsWith('data:application/pdf;base64,') && !w.webContents.isLoading());
          return viewer;
        }, 'native PDF viewer');
        assert.deepEqual(Buffer.from(viewer.webContents.getURL().split(',')[1], 'base64'), file.body);
        if (keepPdf) pdf = viewer;
        else viewer.destroy();
      } else {
        await until(() => capturedDocument, 'system document handoff');
        assert.deepEqual(capturedDocument, file.body);
      }
    }
    checks.push('Preview and copy retain the second same-size, same-name PNG; PDF and Word retain exact bytes');
    return pdf;
  }
  async function sendFromComposer(turn, handle) {
    const count = handle.snapshot().messages.length;
    const input = turn.map(f => ({
      name: f.name, type: f.name.endsWith('.png') ? 'image/png' : f.name.endsWith('.pdf') ? 'application/pdf' :
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: [...f.body],
    }));
    if (turn.length) {
      await js(`(() => {
        const input = document.querySelector('#nchatInput'), picker = document.querySelector('#nchatFile');
        const pasted = new DataTransfer(), picked = new DataTransfer();
        for (const entry of ${JSON.stringify(input)}) {
          const file = new File([Uint8Array.from(entry.data)], entry.name, {type:entry.type});
          (entry.type === 'image/png' ? pasted : picked).items.add(file);
        }
        input.dispatchEvent(new ClipboardEvent('paste', {clipboardData:pasted,bubbles:true,cancelable:true}));
        if (picked.files.length) {
          picker.files = picked.files;
          picker.dispatchEvent(new Event('change',{bubbles:true}));
        }
      })()`);
      await until(() => js('document.querySelectorAll("#nchatAtts .catt-item").length===' + turn.length), 'selected draft attachments');
    }
    await js(`(() => {const input = document.querySelector('#nchatInput');
      input.value = 'Read my attachments'; input.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#nchatSend').click();})()`);
    await until(() => handle.snapshot().messages.length > count, 'message accepted by the runtime');
    await until(() => js('!document.querySelector("#nchatAtts .catt-item")'), 'sent draft cleared');
  }
  async function main() {
    const live = fakeInference();
    require('../main/conversation/skill-roots').discoverAsync = async () => [];
    require('../main/conversation/requirement-context').cachedIdentity = () => identity;
    global.fetch = async url => {
      if (String(url) === identity.hub + '/api/v1/skills') return Response.json({ skills: [], enabled: [] });
      if (String(url) === identity.hub + '/api/v1/memories/organization-context') return Response.json({ ok: true, prompt: '' });
      throw Error('Fixture network disabled');
    };
    global.WebSocket = class { constructor() { throw Error('Fixture network disabled'); } };
    require('../main/conversation/image-clipboard').writeImage = async image => { capturedImage = image.toBitmap(); };
    require('../main/attachment-files').install({ app, BrowserWindow, ipcMain, shell: {
      async openPath(copy) {
        assert.ok(!path.relative(root, copy).startsWith('..'));
        capturedDocument = fs.readFileSync(copy);
        return '';
      },
    } });
    bridge = require('../main/pi-session/ipc').install({ app, BrowserWindow, ipcMain, identityOf: async () => identity });
    require('../main/work-preview').install({ app, ipcMain, BrowserWindow, WebContentsView: electron.WebContentsView,
      shell: { openExternal: async () => { throw Error('Unexpected external navigation'); } } });
    const href = file => pathToFileURL(path.join(client, file)).href;
    const origin = href('desk.html');
    const fixtureDir = path.join(__dirname, 'fixtures');
    let html = fs.readFileSync(path.join(fixtureDir, 'workbench-annotations.html'), 'utf8')
      .replace('<meta charset="utf-8">', '<meta charset="utf-8"><base href="' + pathToFileURL(fixtureDir + path.sep).href + '">');
    const scripts = ['core/input-attachment-types.js', 'components/panels/chat-plugin-mention-model.js', 'components/panels/chat-plugin-mention.js']
      .filter(file => fs.existsSync(path.join(client, file)));
    html = html.replace('<script>', scripts.map(file => '<script src="' + href(file) + '"></script>').join('') + '<script>');
    win = new BrowserWindow({ show: false, width: 1024, height: 720, webPreferences: {
      preload: path.join(client, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    const browser = win.webContents.session;
    browser.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_request, done) => done({cancel:true}));
    browser.protocol.handle('file', request => request.url === origin
      ? new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      : electron.net.fetch(request.url, { bypassCustomProtocolHandlers: true }));
    await win.loadURL(origin);
    await js('SoduWorkAPI.myModels = async () => ({usable:[{name:"fixture", label:"Fixture"}]});void 0');
    const fileNames = ['Pasted image.png', 'Reference.pdf', 'Source.docx'];
    if (phase === 'send') {
      const image = nativeImage.createFromBitmap(Buffer.from([11, 39, 241, 255]), { width: 1, height: 1 });
      fs.writeFileSync(path.join(root, fileNames[0]), image.toPNG());
      fs.writeFileSync(path.join(root, fileNames[1]), await win.webContents.printToPDF({ pageSize: 'A4' }));
      const source = path.join(root, 'word');
      for (const [name, xml] of [
        ['[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
        ['_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
        ['word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic document</w:t></w:r></w:p></w:body></w:document>'],
      ]) {
        const target = path.join(source, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, xml);
      }
      fs.writeFileSync(path.join(root, fileNames[2]), require('../main/conversation/zip-archive').createZip(source).data);
    }
    const files = fileNames.map(name => ({ name, body: fs.readFileSync(path.join(root, name)) }));
    const api = 'soduWorkAPI.conversationSession';
    if (phase === 'send') {
      for (const key of ['own', 'other']) {
        await js('NativeChat.reset();NativeChat.enter("","",{adapterId:"pi",accessMode:"standard",capabilities:[]})');
        const { ref, sessionId } = await js('NativeChat.sessionInfo()');
        const h = live.get(ref);
        assert.ok(h && h.sessionId === sessionId, 'New chat must have a live runtime');
        ids[key] = sessionId;
        const sibling = nativeImage.createFromBitmap(Buffer.from([39, 11, 241, 255]), { width: 1, height: 1 }).toPNG();
        assert.equal(sibling.length, files[0].body.length);
        assert.notDeepEqual(sibling, files[0].body);
        const turns = key === 'own' ? [[{ name: files[0].name, body: sibling }], files] : [[]];
        for (const turn of turns) {
          await sendFromComposer(turn, h);
        }
        if (key === 'own') {
          const [first, second] = h.snapshot().messages.filter(m => m.role === 'user');
          const source = f => contract.previewPath(f.previewRef);
          assert.equal(first.attachments[0].name, second.attachments[0].name);
          assert.equal(first.attachments[0].size, second.attachments[0].size);
          assert.equal(source(first.attachments[0]), '.soduwork-inputs/Pasted image.png');
          assert.equal(source(second.attachments[0]), '.soduwork-inputs/Pasted image-2.png');
          ids.tokens = second.attachments.map(f => f.previewRef);
          assert.equal(ids.tokens.length, files.length);
          assert.ok(require('../main/conversation/workspace-binding.cjs').read(app, sessionId));
          assert.equal(require('../main/conversation/runtime-segments').read(app, sessionId), null);
        }
        await js('NativeChat.reset();void 0');
        // The real history observer flushes SQLite when a native runtime closes.
        assert.ok(await h.close());
        const row = await bridge.deviceHistory.store.get(sessionId);
        assert.equal(row.ref, ref);
        assert.equal(path.basename(row.cwd), row.ref);
      }
      // Exercise the upgrade shape that predates the staging-owner receipt.
      const receiptDir = path.join(profile, 'paired-history-input-owners');
      fs.renameSync(receiptDir, path.join(root, 'withheld-fixture-receipts'));
      fs.writeFileSync(state, JSON.stringify(ids));
      checks.push('Pasting a PNG, picking PDF/Word and clicking Send persists a real local conversation');
    }
    assert.equal(fs.existsSync(path.join(profile, 'paired-history-input-owners')), false);
    await openHistory(ids.own);
    const pdfViewer = await inspect(files, true);
    await js('Array.from(document.querySelectorAll("[data-catt-message-image]")).at(-1).click()');
    await until(() => js('Boolean(document.querySelector(".catt-preview-body img")?.naturalWidth)'), 'A preview before navigating');
    const otherRef = await openHistory(ids.other);
    assert.equal(await js('Boolean(document.querySelector(".catt-preview-body img"))'), false,
      'Changing conversations must dismiss an already rendered image');
    await until(() => pdfViewer.isDestroyed(), 'native PDF viewer to close when its conversation detaches');
    capturedImage = null;
    capturedDocument = null;
    const denied = await js(api + '.attachmentImage(' + JSON.stringify(otherRef) + ',' + JSON.stringify(ids.tokens[0]) + ',"full")');
    assert.equal(denied.ok, false);
    const deniedCopy = await js(api + '.copyAttachmentImage(' + JSON.stringify(otherRef) + ',' + JSON.stringify(ids.tokens[0]) + ')');
    assert.equal(deniedCopy.ok, false);
    for (const token of ids.tokens.slice(1)) {
      const result = await js(api + '.openInputAttachment(' + JSON.stringify(otherRef) + ',' + JSON.stringify(token) + ')');
      assert.equal(result.ok, false);
    }
    assert.equal(capturedImage, null);
    assert.equal(capturedDocument, null);
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    checks.push("Opening and copying another conversation's files are denied before native handoff");
    await openHistory(ids.own);
    await inspect(files);
  }
  app.whenReady().then(async () => {
    try { await main(); }
    finally { await bridge?.dispose(); win?.destroy(); }
    console.log(JSON.stringify({ phase, checks }));
    app.exit(0);
  }).catch(error => { console.error(error.stack); app.exit(1); });
}
