'use strict';

// Run with Node. Pass --scenario to select a case or a directory to collect screenshots.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const electron = require('electron');

if (typeof electron === 'string') {
  const { values, positionals } = require('node:util').parseArgs({
    options: { scenario: { type: 'string' } }, allowPositionals: true,
  });
  const scenarios = ['image', 'documents', 'website-replay', 'media-declarations', 'report-revisions'];
  if (values.scenario !== undefined) assert.ok(scenarios.includes(values.scenario), 'Unknown scenario: ' + values.scenario);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-chat-delivery-')));
  const evidence = positionals[0] && path.resolve(positionals[0]);
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  try {
    if (evidence) fs.mkdirSync(evidence, { recursive: true });
    for (const scenario of values.scenario ? [values.scenario] : scenarios) {
      const directory = path.join(root, scenario);
      fs.mkdirSync(directory);
      for (const phase of ['live', 'restart']) {
        const child = require('node:child_process').spawnSync(electron, [__filename, directory, scenario, phase, evidence || ''],
          { env, windowsHide: true, stdio: 'inherit', timeout: 90000 });
        if (child.error) throw child.error;
        assert.equal(child.status, 0, scenario + ' ' + phase);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); }
} else {
  const { app, BrowserWindow, ipcMain } = electron;
  const [root, scenario, phase, evidence] = process.argv.slice(2);
  const client = path.resolve(__dirname, '..'), desk = pathToFileURL(path.join(client, 'desk.html')).href;
  const id = '88d5c937-bce3-4b9e-8ac0-72f4a4d05389', turnId = 'fixture-generated-files';
  const scratch = 'chat-abcdef-1111', cwd = path.join(root, 'temp', scratch);
  const imageCase = scenario === 'image', width = 192, height = 128;
  const names = imageCase ? ['小女孩.png'] : ['读书会.html', '报名 说明.txt'];
  const question = imageCase ? '输出一张可爱的小女孩的图片，PNG 格式。' : '做一个读书会介绍网页，另写一份 TXT 报名说明。';
  const answer = (imageCase ? '已生成图片，保存为 `小女孩.png`（PNG 格式）：一个戴红色蝴蝶结、穿粉色连衣裙的卡通小女孩。'
    : '已生成网页 `读书会.html` 和报名说明 [报名 说明.txt](报名%20说明.txt)。') + '没有生成 `草稿.png`。';
  const identity = require('../tests/helpers/platform-session-fixture.cjs').identity();
  const sessions = new Map();
  const row = { id, cwd, ref: scratch, path: path.join(root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl'),
    adapterId: 'pi', creator: { account: 'one', hub: identity.hub },
    workOwner: require('../main/conversation/runtime-segments').scope(identity) };
  const empty = { status: 'idle', messages: [], tools: [], execution: { running: false } };
  const artifactRuntime = require('../main/conversation/artifact-runtime');
  const fileChanges = require('../main/conversation/file-change-journal');
  let win, history, live, snapshot, serial = 0;
  const js = code => win.webContents.executeJavaScript(code, true);
  app.setPath('userData', root);
  app.setPath('sessionData', path.join(root, 'chromium'));
  app.on('window-all-closed', () => {});
  async function until(check, label) {
    for (let i = 0; i < 120; i++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Timed out waiting for ' + label);
  }
  async function screenshot(label) {
    if (evidence && win) fs.writeFileSync(path.join(evidence, scenario + '-' + label + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  async function startPage() {
    // Use the desktop origin so production delivery IPC performs its real trust checks.
    const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/workbench-annotations.html'), 'utf8')
      .replace('<meta charset="utf-8">', '<meta charset="utf-8"><base href="' + pathToFileURL(path.join(__dirname, 'fixtures') + path.sep).href + '">')
      .replace('<script src="../../components/panels/chat-output-links.js">', '<script src="../../core/markdown.js"></script><script src="../../core/media-declaration.js"></script><script src="../../core/named-deliverables.js"></script><script src="../../components/panels/chat-output-links.js">')
      .replace('<script src="../../components/panels/chat-message-renderer.js">', ['library-file-icons', 'chat-decorate-carry', 'chat-media', 'chat-deliveries',
        'chat-turn-summary', 'chat-plugin-mention-model', 'chat-plugin-mention'].map(name =>
        '<script src="../../components/panels/' + name + '.js"></script>').join('') + '<script src="../../components/panels/chat-message-renderer.js">')
      .replace('</title>', '</title><link rel="stylesheet" href="../../components/panels/panels-library.css"><link rel="stylesheet" href="../../components/panels/chat-deliveries.css"><link rel="stylesheet" href="../../components/panels/chat-media.css">');
    win = new BrowserWindow({ show: false, width: 1120, height: 800, webPreferences: {
      preload: path.join(client, 'preload.js'), nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
    await win.webContents.session.protocol.handle('file', request => request.url === desk
      ? new Response(fixture, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      : electron.net.fetch(request.url, { bypassCustomProtocolHandlers: true }));
    await win.loadURL(desk);
    await js('SoduWorkAPI.taskStorageKey=()=>"isolated-owner";window.librarySaves=[];SoduWorkAPI.saveLibraryDelivery=async p=>{librarySaves.push(p);return {ok:true,delivery:{id:"saved",files:p.manifest.files}}};void 0');
  }
  function snapshotFor(done, prose) {
    return { adapterId: 'pi', status: done ? 'idle' : 'streaming', execution: { running: !done },
      messages: [{ role: 'user', text: question, submissionId: turnId },
        { role: 'assistant', done: true, stopReason: 'toolUse', blocks: [{ kind: 'toolcall', index: 0, done: true,
          toolCall: { id: 'render', name: 'bash', arguments: { command: 'python draw.py' } } }] },
        { role: 'assistant', done,
        blocks: [{ kind: 'text', index: 0, text: prose, done }] }],
      tools: [{ id: 'render', name: 'bash', state: 'done', after: 1, args: { command: 'python draw.py' }, result: names.join(', ') }] };
  }
  async function enter(chat) {
    await js('NativeChat.enter("",' + JSON.stringify(chat) + ',{adapterId:"pi"});void 0');
    await until(() => js('NativeChat.sessionInfo()?.sessionId===' + JSON.stringify(chat)), 'opening ' + chat);
  }
  async function visibleState() {
    return js(`(()=>{const list=document.querySelector('#nchatList'),visible=n=>Boolean(n?.getClientRects().length);
      const all=q=>[...list.querySelectorAll(q)].filter(visible);
      return {links:all('.ntext [data-open-app]').map(n=>[n.textContent,n.dataset.openApp]),
        images:all('[data-output-image]').map(n=>[n.querySelector('img')?.naturalWidth||0,n.querySelector('img')?.naturalHeight||0,n.dataset.outputImage]),
        cards:all('.ndelivery [data-delivery-title]').map(n=>[n.textContent,n.closest('.ndelivery').querySelector('[data-delivery-retry]')?.disabled]),
        separate:all('[data-output-image]').every(n=>!n.closest('.ndelivery'))};})()`);
  }
  async function verify(label) {
    let observed;
    const expectedNames = [...names].sort();
    const receiptFile = path.join(root, 'delivery-receipt.json');
    const previous = label === 'settled' ? null : JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    try {
      await until(async () => {
        observed = await visibleState();
        return observed.links.length === names.length && observed.cards[0] &&
          (!imageCase || observed.images[0]?.[0] === width);
      }, label);
    } catch (error) { throw Error(error.message + ' ' + JSON.stringify(observed)); }
    assert.equal(await js('Array.from(document.querySelectorAll(".ntext code")).some(n=>n.textContent==="草稿.png" && !n.querySelector("button,a"))'), true,
      'an unverified filename stays plain text and receives no action');
    assert.deepEqual(observed.links.map(([name]) => name).sort(), expectedNames);
    assert.deepEqual(observed.images, imageCase ? [[width, height, observed.links[0][1]]] : []);
    assert.equal(observed.cards.length, 1);
    assert.equal(observed.cards[0][1], false);
    if (imageCase) assert.equal(observed.cards[0][0], names[0]);
    assert.equal(observed.separate, true);
    for (const [, key] of observed.links) assert.match(key, /^version:/);
    const titleIs = filename => js('document.querySelector(".ndelivery [data-delivery-title]")?.textContent===' + JSON.stringify(filename));
    if (previous) {
      assert.deepEqual(observed.links, previous.links);
      await until(() => titleIs(previous.filename), label + ' hydrated card title');
    }
    if (imageCase) {
      const paneIsReady = () => js('document.querySelector(".ncw-image img")?.naturalWidth===' + width);
      const imageTabs = () => js('Array.from(document.querySelectorAll("[data-wb-tab-label]")).filter(tab=>tab.textContent===' + JSON.stringify(names[0]) + ').length');
      if (label === 'settled') {
        await until(paneIsReady, 'automatically opening the settled image');
        assert.equal(await imageTabs(), 1);
      }
      await js('document.querySelector(".ntext [data-open-app]").click()');
      await until(paneIsReady, label + ' linked image opens in the right pane');
      assert.equal(await imageTabs(), 1, 'the link reuses the preview tab for the same artifact');
    }
    if (previous) await screenshot(label);
    await js('document.querySelector(".ndelivery [data-delivery-retry]").click()');
    await until(() => js('librarySaves.length===1'), label + ' file action through IPC');
    const saved = await js('librarySaves.shift()');
    const receipt = { filename: saved.filename, title: saved.manifest.title, links: observed.links };
    if (previous) assert.deepEqual(receipt, previous);
    else fs.writeFileSync(receiptFile, JSON.stringify(receipt));
    await until(() => titleIs(saved.filename), label + ' visible card title matches the saved file');
    if (!previous) await screenshot(label);
    assert.deepEqual(saved.manifest.files.map(file => file.path).sort(), expectedNames);
    const bytes = Buffer.from(saved.data, 'base64');
    const files = imageCase ? new Map([[saved.filename, bytes]]) : require('../main/plugin-package-reader.cjs')._readEntries(bytes);
    assert.deepEqual([...files.keys()].sort(), expectedNames);
    for (const name of names) assert.deepEqual(files.get(name), fs.readFileSync(path.join(root, 'expected', name)));
    console.log(scenario, label, JSON.stringify({ ...receipt, cardTitle: (await visibleState()).cards[0][0] }));
  }
  async function verifyReport(label) {
    await until(async () => (await visibleState()).cards.length > 0, label + ' report');
    const state = await visibleState();
    assert.equal(state.cards.length, 1, JSON.stringify(state));
    await until(() => js('document.querySelector(".ndelivery [data-delivery-retry]")?.disabled===false'), 'report action');
    await js('document.querySelector(".ndelivery [data-delivery-retry]").click()');
    await until(() => js('librarySaves.length===1'), label + ' save');
    const saved = await js('librarySaves.shift()');
    assert.deepEqual(saved.manifest.files.map(file => file.path), ['report.html']);
    assert.equal(Buffer.from(saved.data, 'base64').toString(), '<title>Assessment report</title><p>3</p>');
    await js('document.querySelector("[data-wb-files]")?.click()');
    await until(() => js('document.querySelectorAll(".ncw-file-group [data-wb-export]").length === 2'), label + ' version history');
    const counts = await js('Array.from(document.querySelectorAll(".ncw-file-group"), group => group.querySelectorAll(".ncw-file-row").length)');
    assert.deepEqual(counts, [1, 2, 6], 'one current report, two older revisions and six research files');
    const oldIds = await js('Array.from(document.querySelectorAll("[data-wb-export]"), node => node.dataset.deliveryExportVersion)');
    assert.equal(new Set(oldIds).size, 2);
    assert.ok(oldIds.every(id => id.startsWith('version:')));
    await js('document.querySelector("[data-wb-export]").closest("details").open=true');
    const exported = [];
    for (const [index, id] of oldIds.entries()) {
      const destination = path.join(root, label + '-' + index + '.html');
      electron.dialog.showSaveDialog = async () => ({ canceled: false, filePath: destination });
      const selector = 'document.querySelectorAll("[data-wb-export]")[' + index + ']';
      await js(selector + '.click()');
      await until(() => fs.existsSync(destination) && js(selector + '.disabled===false'), 'export ' + id);
      exported.push(fs.readFileSync(destination, 'utf8'));
    }
    assert.deepEqual(exported.sort(), [1, 2].map(n => '<title>Assessment report</title><p>' + n + '</p>'));
    await js('document.querySelector(".ndelivery").scrollIntoView({block:"center",behavior:"instant"})');
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    await screenshot(label);
    console.log(scenario, label, 'one card, latest report bytes only');
  }
  async function syntheticImage() {
    const data = await js(`(()=>{const c=document.createElement('canvas');c.width=${width};c.height=${height};
      const g=c.getContext('2d');g.fillStyle='#cde9f3';g.fillRect(0,0,c.width,c.height);
      g.fillStyle='#b4cf9c';g.fillRect(0,95,c.width,33);g.font='78px sans-serif';
      g.textAlign='center';g.fillText('👧🏻',c.width/2,91);return c.toDataURL('image/png').split(',')[1];})()`);
    return Buffer.from(data, 'base64');
  }
  async function run() {
    const session = { historyEntry: require('../main/pi-session/session').historyEntry, findBySessionId: () => null };
    const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'history.sqlite'));
    history = require('../main/conversation/shared-history.cjs').create({ app, store, session, identityOf: () => identity, workRoot: () => root });
    require('../main/agent-runtime/pi-session-bridge').get = ref => sessions.get(ref);
    require('../main/pi-session/artifact-ipc').install({ app, BrowserWindow, ipcMain, session: sessions, workDir: () => root });
    require('../main/file-type-icons.cjs').install({ app, ipcMain });
    require('../main/work-preview').install({ app, BrowserWindow, ipcMain, WebContentsView: electron.WebContentsView });
    ipcMain.handle('pi-session-open-application', () => ({ ok: true, handled: false }));
    ipcMain.handle('access-preferences-get', () => ({ ok: true, mode: 'standard' }));
    ipcMain.handle('pi-session-runtimes', () => ({ ok: true, runtimes: require('../main/agent-runtime/runtime-catalog').runtimes() }));
    ipcMain.handle('pi-session-history', () => ({ ok: true, chats: [] }));
    ipcMain.handle('pi-session-runtime-models', () => ({ ok: true, items: [] }));
    ipcMain.handle('pi-session-release', async (_event, ref) => {
      const handle = sessions.get(ref); artifactRuntime.closeRef(ref);
      if (handle?.historyPreview) await handle.close();
      sessions.delete(ref); return { ok: true };
    });
    ipcMain.handle('pi-session-snapshot', (_event, ref) => ({ ok: true, snapshot: sessions.get(ref)?.snapshot() }));
    if (scenario === 'media-declarations') {
      await startPage();
      return require('./fixtures/archived-media-declarations.cjs').run({ ipcMain, sessions, root, phase, win, js, until, screenshot });
    }
    ipcMain.handle('pi-session-open', async (_event, { chatId }) => {
      let handle;
      if (chatId !== id) handle = { sessionId: chatId, ref: 'other-' + ++serial, cwd: path.join(root, 'other'),
        snapshot: () => empty, outputSnapshot: () => ({ files: [], delivery: { items: [] } }) };
      else if (live && serial === 0) { serial++; handle = live; }
      else handle = await history.open(id, { historyPreview: true, allowContinuation: true });
      assert.ok(handle, 'native archive exists');
      sessions.set(handle.ref, handle);
      return { ok: true, ref: handle.ref, sessionId: handle.sessionId, cwd: handle.cwd, adapterId: 'pi',
        localReplica: Boolean(handle.localReplica), snapshot: handle.snapshot() };
    });
    await startPage();
    if (scenario === 'report-revisions' && phase === 'restart') {
      await enter(id);
      await verifyReport('restarted');
      return;
    }
    if (phase === 'restart') {
      // Older releases could archive verified deliverables as ordinary workspace files.
      const saved = await store.deviceHistory(id), index = await store.get(id);
      for (const version of saved.localArtifactHistory.archive.versions) {
        assert.equal(version.turnId, turnId);
        version.metadata.primary = false;
      }
      for (const item of saved.localArtifactHistory.items) item.metadata.primary = false;
      if (scenario === 'website-replay') {
        // Earlier releases could also store a second ID for the same Pi write.
        const versions = saved.localArtifactHistory.archive.versions;
        const original = versions.find(file => file.relative === names[0]);
        const replayId = 'pi-history:' + id + ':1';
        const versionId = require('node:crypto').createHash('sha256')
          .update(JSON.stringify([replayId, original.relative, original.sha256])).digest('hex');
        versions.push({ ...original, turnId: replayId, versionId, source: { ...original.source, turnId: replayId } });
      }
      const updated = await store.saveDeviceHistory(id, saved, { expectedRevision: index.replicaRevision,
        expectedHistoryDigest: saved.digest });
      assert.equal(updated.ok, true);
      await enter(id);
      await verify('restarted');
      assert.deepEqual(await js('window.errors'), []);
      return;
    }
    fs.mkdirSync(path.dirname(row.path), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const started = Date.now() - 1000;
    const header = { type: 'session', id, cwd, timestamp: new Date(started).toISOString() };
    const replay = scenario === 'website-replay';
    const messages = [{ role: 'user', content: question, ...(replay ? {} : { submissionId: turnId }), timestamp: started + 1 }];
    const writeArchive = () => fs.writeFileSync(row.path, [header, ...messages.map(message => ({ type: 'message', message }))].map(JSON.stringify).join('\n'));
    writeArchive();
    snapshot = snapshotFor(false, '正在生成文件。');
    // The terminal receipt can arrive before the output scanner publishes the new file.
    const scan = () => {
      const journal = scenario === 'report-revisions' && snapshot.fileChanges;
      const result = require('../main/pi-session/outputs').scan(cwd, 0, started, journal || undefined);
      return journal ? { ...result, fileChanges: journal } : result;
    };
    const previousIndex = scan();
    let published = false, settledScans = 0;
    live = { ref: scratch, cwd, sessionId: id, adapterId: 'pi', snapshot: () => snapshot,
      historyRow: () => ({ ...row, count: messages.length }), outputSnapshot: () => {
        if (snapshot.status === 'idle') settledScans++;
        return published ? scan() : previousIndex;
      } };
    history.observe(live, identity);
    if (scenario === 'report-revisions') {
      messages.length = 0;
      snapshot = { ...empty, messages: [] };
      for (let n = 1; n <= 3; n++) {
        const prior = await fileChanges.snapshot(cwd);
        const submissionId = 'report-' + n, request = n === 1 ? 'Generate an HTML assessment report' : 'Revise the conclusion';
        const answer = n === 1 ? 'Assessment complete.' : 'Updated [report](report.html).';
        if (n === 1) {
          for (const name of ['SKILL.md', 'UPSTREAM.md', '评测总览.md', '对比报告-A.md', '对比报告-B.md'])
            fs.writeFileSync(path.join(cwd, name), '# Research');
          fs.mkdirSync(path.join(cwd, 'examples'));
          fs.writeFileSync(path.join(cwd, 'examples', 'relaydesk.html'), '<title>RelayDesk</title>');
        }
        fs.writeFileSync(path.join(cwd, 'report.html'), '<title>Assessment report</title><p>' + n + '</p>');
        const journal = fileChanges.compare(prior, await fileChanges.snapshot(cwd), { turnId: submissionId });
        journal.userMessageIndex = messages.length;
        messages.push({ role: 'user', submissionId, content: request, timestamp: started + n * 10 },
          { role: 'assistant', stopReason: 'stop', timestamp: started + n * 10 + 1, content: [{ type: 'text', text: answer }] });
        writeArchive();
        snapshot = { ...empty, messages: [...snapshot.messages, { role: 'user', text: request, submissionId },
          { role: 'assistant', done: true, blocks: [{ kind: 'text', text: answer, done: true }] }], fileChanges: journal };
        published = true;
        await live.captureArtifactTurn(journal);
        if (n === 1) await enter(id);
        else win.webContents.send('pi-session-event', { ref: live.ref, kind: 'turn-finished', snapshot });
        await until(() => js('document.querySelectorAll("#nchatList .nmsg.ai").length===' + n +
          ' && Boolean(Array.from(document.querySelectorAll("#nchatList .nmsg.ai")).at(-1)?.querySelector(".ndelivery"))'), 'turn ' + n);
        const state = await visibleState();
        assert.equal(state.cards.length, 1, JSON.stringify(state));
        assert.match(state.cards[0][0], /report/i);
      }
      const versions = (await store.deviceHistory(id)).localArtifactHistory.archive.versions;
      assert.equal(versions.length, 9);
      assert.deepEqual(versions.filter(v => v.metadata.primary).map(v => v.relative), Array(3).fill('report.html'));
      await verifyReport('settled');
      await enter('another-chat');
      await enter(id);
      await verifyReport('reopened');
      return;
    }
    const before = await fileChanges.snapshot(cwd);
    await enter(id);
    await until(() => js('document.querySelector("#nchatList")?.innerText.includes("正在生成文件")'), 'initial live text');
    assert.deepEqual((await visibleState()).cards, []);
    fs.mkdirSync(path.join(root, 'expected'));
    const contents = imageCase ? [await syntheticImage()] : [
      Buffer.from('<!doctype html><meta charset="utf-8"><title>读书会</title><h1>社区读书会</h1>'),
      Buffer.from('报名说明：请填写姓名并选择活动日期。\n')];
    names.forEach((name, index) => {
      fs.writeFileSync(path.join(cwd, name), contents[index]);
      fs.writeFileSync(path.join(root, 'expected', name), contents[index]);
    });
    const tool = replay ? { name: 'write', arguments: { path: names[0], content: contents[0].toString() } } :
      { name: 'bash', arguments: { command: 'python draw.py' } };
    messages.push({ role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(), content: [
      { type: 'toolCall', id: 'render', ...tool }] },
    { role: 'toolResult', toolCallId: 'render', toolName: tool.name, isError: false, timestamp: Date.now(), content: [] },
    { role: 'assistant', stopReason: 'stop', timestamp: Date.now(), content: [{ type: 'text', text: answer }] });
    writeArchive();
    const journal = fileChanges.compare(before, await fileChanges.snapshot(cwd), { turnId });
    snapshot = snapshotFor(true, answer);
    win.webContents.send('pi-session-event', { ref: live.ref, kind: 'settled', snapshot });
    await until(() => settledScans >= 3, 'terminal refresh and both retries see the prior index');
    snapshot = { ...snapshot, fileChanges: journal };
    published = true;
    await live.captureArtifactTurn(journal);
    // An attached view may first receive the journal on the final snapshot.
    const kind = replay ? 'turn-finished' : 'file-changes';
    win.webContents.send('pi-session-event', { ref: live.ref, kind, snapshot });
    await verify('settled');
    await enter('another-chat');
    await until(async () => {
      const state = await visibleState();
      return !state.links.length && !state.images.length && !state.cards.length;
    }, 'switching away clears the previous chat outputs');
    await enter(id);
    await verify('reopened');
    assert.deepEqual(await js('window.errors'), []);
  }
  app.whenReady().then(run).catch(async error => {
    console.error(error.stack);
    await screenshot('failure-' + phase).catch(() => {});
    process.exitCode = 1;
  }).finally(async () => { await history?.close(); win?.destroy(); app.exit(process.exitCode || 0); });
}
