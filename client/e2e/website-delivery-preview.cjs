'use strict';
// Actual Chromium webpage capture -> trusted filesystem index -> production
// preload/IPC -> right workbench. Isolated profile and files, no model/Hub calls.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  require('node:child_process').spawn(electron, [__filename], { env, windowsHide: true, stdio: 'inherit' })
    .on('error', error => { console.error(error); process.exitCode = 1; })
    .on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow, WebContentsView, ipcMain, nativeImage } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
  const output = path.resolve(__dirname, '../../outputs/website-delivery-preview');
  const cwd = path.join(output, 'work'), evidence = path.join(cwd, '.soduwork/evidence');
  fs.mkdirSync(evidence, { recursive: true });
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-website-screenshot-')));
  app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
  const outputs = require('../main/pi-session/outputs'), runtime = require('../main/conversation/artifact-runtime');
  const handle = { cwd, sessionId: 'website-delivery-preview', outputSnapshot: () => outputs.scan(cwd, 0, 1) };
  const sessions = new Map([['preview-fixture', handle]]);
  const getSession = ref => sessions.get(ref);
  const report = { ok: false, cases: [], limits: ['Deterministic webpage and transcript; no paid model or Hub calls.',
    'Uses actual Chromium capture, production artifact IPC, native image decoding and mouse input.',
    'The isolated fixture replaces the desktop page trust check only for its exact main frame; delivery inspection uses production workers.',
    'Library save uses a fixture receipt after production packaging; no account is required.',
    'Clipboard captured at browser API boundary; does not overwrite the system clipboard.',
    'Offscreen host screenshots omit native child surfaces; separate page captures load the exact archived preview URL in isolated Chromium.'] };
  let win, capture, applicationServer; const views = [];
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const js = code => win.webContents.executeJavaScript(code, true);
  async function until(fn, label) {
    for (let i = 0; i < 160; i++) { if (await fn()) return; await delay(40); }
    throw Error('Timed out: ' + label);
  }
  async function click(selector) {
    const point = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e?.checkVisibility())throw Error('Hidden click target');
      e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    await delay(150);
  }
  async function screenshot(name) {
    await until(() => js('Number(getComputedStyle(document.querySelector(".ncw")).opacity) >= .999'), 'preview opening transition');
    await delay(100); fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  async function verifyDraftLinks() {
    const ref = 'preview-fixture';
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(app.getPath('userData'), 'app-work-')));
    const journal = require('../main/conversation/file-change-journal');
    const before = await journal.snapshot(project);
    const folder = path.join(project, 'app');
    const { draft } = require('../../skills/app-developer/scripts/scaffold.cjs').scaffold({
      out: folder, key: 'calendar-app', name: 'Calendar', nameEn: 'Calendar',
    });
    const body = JSON.parse(fs.readFileSync(draft));
    body.resources.push({ path: 'assets/theme.css', kind: 'asset' }, { path: 'references/design.md', kind: 'reference' });
    const audio = Buffer.from('declared media bytes');
    const digest = require('node:crypto').createHash('sha256').update(audio).digest('hex');
    body.sharedMedia = { 'shared-media/theme.mp3': { size: audio.length, sha256: digest },
      'shared-media/stale.mp3': { size: audio.length, sha256: '0'.repeat(64) } };
    fs.mkdirSync(path.join(folder, 'shared-media'));
    for (const name of ['theme.mp3', 'stale.mp3']) fs.writeFileSync(path.join(folder, 'shared-media', name), audio);
    fs.writeFileSync(draft, JSON.stringify(body));
    for (const dir of ['assets', 'references']) fs.mkdirSync(path.join(folder, dir));
    fs.writeFileSync(path.join(folder, 'references/design.md'), '# Calendar design');
    fs.writeFileSync(path.join(folder, 'assets/theme.css'), 'h1 {color: rgb(7, 32, 81)}');
    fs.appendFileSync(path.join(folder, 'ui/index.html'), '<link rel="stylesheet" href="../assets/theme.css">');
    fs.mkdirSync(path.join(project, 'activity'));
    for (let n = 0; n < 64; n++) fs.writeFileSync(path.join(project, 'activity', n + '.txt'), 'Workspace file');
    // Same-name nonmembers must not capture the package-relative reply links.
    fs.writeFileSync(path.join(project, 'design.md'), '# Unrelated design');
    fs.writeFileSync(path.join(project, 'index.html'), '<title>Other page</title>');
    const markdown = '[Install draft](app/soduwork-plugin-draft.json) [Preview](ui/index.html) [Design](references/design.md)';
    const snapshot = { status: 'idle', messages: [
      { role: 'user', blocks: [{ kind: 'text', text: 'Create an application' }] },
      { role: 'assistant', blocks: [{ kind: 'text', text: markdown }] },
    ] };
    const source = { cwd: project, sessionId: ref, snapshot: () => snapshot, outputSnapshot: () => outputs.scan(project, 0, 1) };
    sessions.set(ref, source);
    await js(`ChatWorkbench.reset(); window.previewMarkdown=${JSON.stringify(markdown)}; ChatOutputLinks.load(soduWorkAPI.conversationSession,'preview-fixture',[],[],null).then(configure)`);
    const entry = () => views.find(view => view.webContents && !view.webContents.isDestroyed() && view.webContents.getTitle() === 'Calendar');
    await until(() => Boolean(entry()), 'automatic preview of the declared package page');
    await until(async () => (await entry().webContents.executeJavaScript('getComputedStyle(document.querySelector("h1")).color')) === 'rgb(7, 32, 81)', 'declared sibling stylesheet');
    const uri = entry().webContents.getURL();
    assert.equal((await fetch(new URL('../soduwork-plugin-draft.json', uri))).status, 404);
    assert.equal((await fetch(new URL('../references/design.md', uri))).status, 200);
    const clip = await fetch(new URL('../shared-media/theme.mp3', uri), { headers: { Range: 'bytes=0-7' } });
    assert.equal(clip.status, 206); assert.equal(clip.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await clip.text(), 'declared');
    assert.equal((await fetch(new URL('/shared-media/stale.mp3', uri))).status, 404);
    for (const [label, relative] of [['Install draft', 'app/soduwork-plugin-draft.json'], ['Design', 'app/references/design.md'], ['Preview', 'app/ui/index.html']]) {
      const id = await js(`document.querySelectorAll('.nmd [data-open-app]').length && [...document.querySelectorAll('.nmd [data-open-app]')].find(button => button.textContent === ${JSON.stringify(label)})?.dataset.openApp`);
      assert.ok(id, 'Missing action: ' + label);
      assert.equal(await js(`files.find(file => file.artifactId === ${JSON.stringify(id)}).relative`), relative);
      await click('.nmd [data-open-app="' + id + '"]');
      if (label === 'Design') await until(() => js('document.querySelector(".ncw-markdown h1")?.textContent === "Calendar design"'), 'linked design document');
      else if (label === 'Install draft') await until(() => js('document.querySelector(".CodeMirror")?.CodeMirror?.getValue().includes("calendar-app")'), 'linked JSON draft');
      else await until(() => Boolean(entry()), 'manual package page preview');
    }
    const turnId = 'app-turn', profile = app.getPath('userData');
    const changes = journal.compare(before, await journal.snapshot(project), { turnId });
    changes.userMessageIndex = 0;
    const history = await require('../main/conversation/device-history-artifacts.cjs').capture({
      row: { id: ref, cwd: project, adapterId: 'pi' }, journal: changes, verifiedTurn: true, snapshot,
    });
    const saved = await require('../main/conversation/device-artifact-archive.cjs').preserve(profile, ref, history, undefined, () => {});
    runtime.bindTurnArchives(source, () => require('../main/conversation/artifact-versions.cjs').readers(profile, ref, saved.archive, () => {}));
    const records = await js('soduWorkAPI.conversationSession.outputs("preview-fixture")');
    const originals = records.artifacts.filter(file => file.turnId === turnId && file.versionId);
    const page = originals.find(file => file.pluginPageEntry);
    assert.equal(page?.pluginRelativePath, 'ui/index.html');
    assert.equal(originals.find(file => file.relative === 'app/references/design.md')?.pluginRelativePath, 'references/design.md');
    const historical = await runtime.preview(source, ref, page.artifactId);
    assert.equal(historical.ok, true);
    assert.equal(await (await fetch(new URL('../assets/theme.css',historical.url))).text(), 'h1 {color: rgb(7, 32, 81)}');
    assert.equal((await fetch(new URL('../soduwork-plugin-draft.json',historical.url))).status, 404);
    assert.equal((await fetch(new URL('/shared-media/stale.mp3',historical.url))).status, 404);
    report.cases.push('With a truncated workspace index, app links open the draft, design document and page. CSS siblings and verified media ranges load, while undeclared and mismatched bytes stay unavailable.');
  }
  async function verifySavedTurnPreview() {
    const journal = require('../main/conversation/file-change-journal');
    const history = require('../main/conversation/device-history-artifacts.cjs');
    const storage = require('../main/conversation/device-artifact-archive.cjs');
    const versions = require('../main/conversation/artifact-versions.cjs');
    const ref = 'versioned-preview', profile = app.getPath('userData');
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(profile, 'turn-site-')));
    const file = path.join(project, 'index.html');
    const source = { cwd: project, sessionId: ref, outputSnapshot: () => outputs.scan(project, 0, 1) };
    sessions.set(ref, source);
    let saved;
    const record = async (turnId, before) => {
      const changes = journal.compare(before, await journal.snapshot(project), { turnId });
      const next = await history.capture({ row: { id: ref, cwd: project, adapterId: 'pi' }, previous: saved, journal: changes, verifiedTurn: true });
      const current = await storage.preserve(profile, ref, next, saved, () => {});
      await storage.retire(profile, ref, saved?.archive, current.archive, true);
      saved = current;
    };
    const contents = title => '<!doctype html><title>' + title + '</title><h1>' + title + '</h1>';
    const beforeFirst = await journal.snapshot(project);
    fs.writeFileSync(file, contents('First round'));
    await record('first', beforeFirst);
    runtime.bindTurnArchives(source, () => versions.readers(profile, ref, saved.archive, () => {}));
    const beforeSecond = await journal.snapshot(project);
    fs.writeFileSync(file, contents('Second round'));
    await js(`window.configureTurns(${JSON.stringify(ref)})`);
    const card = '[data-chat-node="message:3"] [data-delivery]';
    const heading = card + ' .ndelivery-heading [data-open-app]';
    const liveId = await js(`document.querySelector(${JSON.stringify(heading)}).dataset.openApp`);
    assert.ok(liveId && !liveId.startsWith('version:'), 'current card must own the live ID');
    await click(heading);
    const byTitle = title => views.filter(view => view.webContents && !view.webContents.isDestroyed() && view.webContents.getTitle() === title);
    await until(() => byTitle('Second round').length > 0, 'latest live website');
    await click('[data-wb-close]');
    assert.equal(await js('ChatWorkbench.state().open'), false);

    // The background archive index can settle before a live card is replaced.
    await record('second', beforeSecond);
    await js('refreshTurnIndex()');
    assert.deepEqual(await js(`files.filter(f=>f.originalArtifactId===${JSON.stringify(liveId)}).map(f=>f.turnId).sort()`), ['first','second']);
    await click(card + ' [data-delivery-retry]');
    await until(() => js('Boolean(window.savedPayload)'), 'upload to fixture library');
    assert.equal(Buffer.from(await js('savedPayload.data'), 'base64').toString(), contents('Second round'));
    await until(() => js(`document.querySelector(${JSON.stringify(card + ' [data-delivery-retry]')}).classList.contains('is-saved')`), 'saved delivery actions');
    fs.writeFileSync(file, contents('Later workspace edit'));
    await click(heading);
    await until(() => js('ChatWorkbench.state().open'), 'saved card reopens preview');
    const archived = () => byTitle('Second round').find(view => view.webContents.getURL().includes('/.soduwork-preview-'));
    await until(() => Boolean(archived()), 'second turn original in native website preview');
    assert.equal(await archived().webContents.executeJavaScript('document.querySelector("h1").textContent'), 'Second round');
    await click('[data-wb-close]');
    assert.equal(await js('ChatWorkbench.state().open'), false);
    await click('[data-chat-node="message:3"] .ntext [data-open-app]');
    await until(() => archived()?.getVisible(), 'the retained inline link opens its own frozen file after a workspace edit');
    await click('[data-wb-close]');
    await click(card + ' .ndelivery-icon');
    await until(() => js('ChatWorkbench.state().open'), 'saved card icon reopens preview');
    assert.equal(await js('document.querySelector("[data-wb-tab][aria-selected=true]").textContent.trim()'), 'Second round');
    report.cases.push('Click, close, upload, and reopen a website card by title and icon after archiving two same-named turns; upload and preview retain the clicked turn.');
  }
  async function verifyArchivedChineseWebsite() {
    const pi = require('../main/conversation/pi-history-artifacts.cjs');
    const versions = require('../main/conversation/artifact-versions.cjs');
    const ref = 'archived-chinese-preview', profile = app.getPath('userData');
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(profile, 'archived-site-')));
    const name = '中文文件名.html', row = { id: ref, cwd: project, adapterId: 'pi' };
    const user = { type: 'message', message: { role: 'user', content: '完善汇报版' } };
    const content = '<!doctype html><meta charset="utf-8"><title>归档网页</title><h1>第一轮归档内容</h1>';
    // Neither the workspace nor the declared cache path contains a disk copy.
    const entries = [{ type: 'session', ...row }, user,
      { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', name: 'write', id: 'site', arguments: { path: path.join(profile, 'cache', name), content } },
      ] } },
      { type: 'message', timestamp: new Date().toISOString(),
        message: { role: 'toolResult', toolCallId: 'site', toolName: 'write', isError: false } },
      { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: '已写入 `' + name + '`。' } }];
    const { localHtml } = pi.evidence(entries, row, 'fixture', new Map([[user, { turnId: 'first', userMessageIndex: 0 }]]));
    assert.equal(localHtml.length, 1);
    const saved = await pi.recoverPage(profile, row, undefined, localHtml[0], () => {}, []);
    const version = saved.archive.versions.find(row => row.metadata.relative === name && row.turnId === 'first');
    assert.equal(version.metadata.kind, 'website');
    assert.equal(version.source.userMessageIndex, 0);
    assert.deepEqual(fs.readdirSync(project), []);
    const source = { cwd: project, sessionId: ref, outputSnapshot: () => outputs.scan(project, 0, 1) };
    sessions.set(ref, source);
    runtime.bindTurnArchives(source, () => versions.readers(profile, ref, saved.archive, () => {}));
    await js(`configureTurns(${JSON.stringify(ref)},${JSON.stringify(name)})`);
    const id = 'version:' + version.versionId;
    assert.deepEqual(await js('files.map(f=>[f.artifactId,f.primary,f.archivedReadOnly])'), [[id,true,true]]);
    assert.equal(await js('document.querySelectorAll("#list [data-delivery]").length'), 1);
    const reply = '[data-chat-node="message:1"]';
    for (const target of [reply + ' .ntext code [data-open-app]', reply + ' [data-delivery] .ndelivery-heading [data-open-app]']) {
      assert.equal(await js(`document.querySelector(${JSON.stringify(target)})?.dataset.openApp`), id);
      await click(target);
      const page = () => views.find(view => view.webContents && !view.webContents.isDestroyed() && view.getVisible() &&
        view.webContents.getTitle() === '归档网页' && view.webContents.getURL().includes('/.soduwork-preview-'));
      await until(() => Boolean(page()), 'archived Chinese website opens from ' + target);
      assert.equal(await js('ChatWorkbench.state().open'), true);
      assert.equal(await page().webContents.executeJavaScript('document.querySelector("h1").textContent'), '第一轮归档内容');
      await click('[data-wb-close]');
      assert.equal(await js('ChatWorkbench.state().open'), false);
    }
    report.cases.push('A backticked Chinese HTML filename and its only card both open the first turn’s read-only website in the right workbench without a workspace copy.');
  }
  async function verifySegmentedTurnPreview() {
    const journal = require('../main/conversation/file-change-journal');
    const history = require('../main/conversation/device-history-artifacts.cjs');
    const storage = require('../main/conversation/device-artifact-archive.cjs');
    const versions = require('../main/conversation/artifact-versions.cjs');
    const ref = 'segmented-preview', profile = app.getPath('userData');
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(profile, 'segmented-site-')));
    const row = { id: ref, cwd: project, adapterId: 'pi' }, file = path.join(project, 'index.html');
    const before = await journal.snapshot(project, { includeEvidence: true });
    const partial = '<!doctype html><html><head><meta charset="utf-8"><title>Segmented ocean</title>' +
      '<style>body{background:#002b45;color:white;font:28px system-ui;padding:40px}button{font:inherit}</style></head>';
    fs.writeFileSync(file, partial);
    const user = { type: 'message', message: { role: 'user' } };
    const entries = [{ type: 'session', cwd: project }, user,
      { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'partial-write', name: 'write', arguments: { path: 'index.html', content: partial } }] } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'partial-write', toolName: 'write', isError: false } }];
    const evidence = require('../main/conversation/pi-history-artifacts.cjs').evidence(entries, row, 'partial-revision',
      new Map([[user, { turnId: 'segmented-turn', userMessageIndex: 0 }]]));
    const passive = await history.capture({ row, journal: evidence.localJournal, nativePiEvidence: true });
    const early = passive && await storage.preserve(profile, ref, passive, undefined, () => {}, { pinLegacyDeliveries: true });
    assert.equal(early?.archive?.versions?.length || 0, 0,
      'An in-flight write must not freeze the completed turn’s version');
    fs.appendFileSync(file, '<body><h1>完整深海网页</h1><p id="depth">10,935 M</p>' +
      '<button onclick="this.textContent=\'已下潜\'">开始下潜</button></body></html>');
    const shots = path.join(project, '.soduwork/evidence');fs.mkdirSync(shots, { recursive: true });
    capture = new BrowserWindow({ show: false, width: 800, height: 500, useContentSize: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
    await capture.loadFile(file);
    const png = (await capture.webContents.capturePage()).toPNG();
    fs.writeFileSync(path.join(shots, 'preview-test.png'), png);
    capture.destroy();capture = null;
    const changes = journal.compare(before, await journal.snapshot(project, { includeEvidence: true }), { turnId: 'segmented-turn' });
    changes.userMessageIndex = 0;
    const collected = await history.capture({ row, previous: early, journal: changes, verifiedTurn: true });
    const saved = await storage.preserve(profile, ref, collected, early, () => {}, { pinLegacyDeliveries: true });
    const final = saved.archive.versions.find(version => version.relative === 'index.html' && version.turnId === 'segmented-turn');
    assert.equal(final.metadata.size, fs.statSync(file).size);
    const source = { cwd: project, sessionId: ref, outputSnapshot: () => outputs.scan(project, 0, 1) };
    sessions.set(ref, source);
    runtime.bindTurnArchives(source, () => versions.readers(profile, ref, saved.archive, () => {}));
    const malformed = '已生成[预览测试网页](index.html)。\n\n.soduwork-media\n```gallery\n' +
      '{"items":[{"url":".soduwork/evidence/preview-test.png"}]}\n```';
    const request = [
      '请在同一轮中完成一次“网页预览和图片展示”的复现测试，严格按顺序执行：', '',
      '1. 用 write 工具创建 index.html，只写 HTML 开始标签、head、标题和样式，暂时不写 body。页面标题为“双场景复现测试”，样式设置红色大字、居中显示。',
      '2. 通过终端执行 sleep 15。等待期间保持文件内容不变。',
      '3. 用终端追加 body 和结束标签，正文显示“预览测试成功”。这一步使用追加方式，保留第一步写入的内容。',
      '4. 读取完整文件，确认正文已经写入。',
      '5. 用浏览器打开工作目录中完整的 index.html，实际截图，保存到 .soduwork/evidence/preview-test.png。',
      '6. 确认截图文件真实存在后，交付网页入口及截图。', '',
      '最终回复严格使用下面的内容。为测试格式兼容性，请保留 .soduwork-media 开头的点、gallery 围栏和 JSON 字段，不补充 type，不加外层代码框：', '',
      malformed,
    ].join('\n');
    const withMarkdownImage = '![验证截图](.soduwork/evidence/preview-test.png)\n\n' + malformed;
    const ready = async (markdown, localReplica) => {
      await js(`configureSegmented(${JSON.stringify(ref)},${JSON.stringify(markdown)},${JSON.stringify(request)},${localReplica})`);
      assert.equal(await js('document.querySelector("#list .nmsg.user .nbubble").textContent'), request);
      const inline = '#list .nmsg.ai [data-output-image] img';
      await until(() => js(`document.querySelector("${inline}")?.naturalWidth > 0`), 'recovered screenshot');
      const dimensions = await js(`Array.from(document.querySelectorAll("${inline}"), img => [img.naturalWidth, img.naturalHeight])`);
      assert.equal(dimensions.length, 1, 'duplicate Markdown should not repeat the screenshot');
      const [width, height] = dimensions[0];
      assert.equal(width, 720);
      // Capture and resize can round a fractional physical pixel differently.
      assert.ok(Math.abs(height - width * png.readUInt32BE(20) / png.readUInt32BE(16)) <= 1, JSON.stringify(dimensions));
      assert.equal(await js('document.querySelector("#list .nmsg.ai").textContent.includes("soduwork-media")'), false);
      assert.equal(await js('document.querySelector("#list .nmsg.ai").textContent.includes(\'"items"\')'), false);
      assert.equal(await js('document.querySelectorAll("#list .nmsg.ai pre").length'), 0);
      const heading = '.ndelivery-heading [data-open-app]';
      assert.equal(await js(`document.querySelector(${JSON.stringify(heading)}).dataset.openApp`), 'version:' + final.versionId);
      await click(heading);
      const page = () => views.find(view => view.webContents && !view.webContents.isDestroyed() && view.webContents.getTitle() === 'Segmented ocean' && view.getVisible());
      await until(async () => page() && await page().webContents.executeJavaScript('document.querySelector("h1")?.textContent==="完整深海网页"'), 'completed archived website body');
      assert.equal(await page().webContents.executeJavaScript('document.querySelector("#depth").textContent'), '10,935 M');
      await page().webContents.executeJavaScript('document.querySelector("button").click()');
      assert.equal(await page().webContents.executeJavaScript('document.querySelector("button").textContent'), '已下潜');
      return page();
    };
    const pageScreenshot = async (view, name) => {
      capture = new BrowserWindow({ show: false, width: 640, height: 640, useContentSize: true,
        webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
      await capture.loadURL(view.webContents.getURL());await delay(100);
      assert.equal(await capture.webContents.executeJavaScript('document.querySelector("h1").textContent'), '完整深海网页');
      fs.writeFileSync(path.join(output, name + '.png'), (await capture.webContents.capturePage()).toPNG());
      capture.destroy();capture = null;
    };
    await ready(malformed, false);
    const livePage = await ready(withMarkdownImage, false);await screenshot('segmented-website-and-gallery');
    await pageScreenshot(livePage, 'segmented-archived-page');
    fs.rmSync(project, { recursive: true });
    win.webContents.reload();await until(() => js('typeof configureSegmented==="function"').catch(() => false), 'segmented history reload');
    await ready(malformed, true);
    const reopenedPage = await ready(withMarkdownImage, true);await screenshot('reopened-segmented-website-and-gallery');
    await pageScreenshot(reopenedPage, 'reopened-segmented-archived-page');
    report.cases.push('A passive replay between a partial write and appended body never freezes the unfinished turn; the original website request prescribing media syntax renders exactly one real screenshot without protocol or JSON residue, including duplicate Markdown references, live and after workspace removal and history reload.');
  }
  app.whenReady().then(async () => {
    fs.writeFileSync(path.join(cwd, 'style.css'), ':root{color-scheme:light}');
    fs.writeFileSync(path.join(cwd, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Screenshot regression garden</title>
      <link rel="stylesheet" href="style.css">
      <style>body{margin:0;background:#12372e;color:#f6f5e8;font:20px system-ui;padding:54px}small{color:#b7d6ac}h1{font-size:58px;margin:18px 0}
      button{padding:14px 22px;background:#d8e7ba;border:0;border-radius:18px;font:inherit}aside{border-top:1px solid #5d7c64;margin-top:50px;padding-top:24px}</style>
      <small>WEB PREVIEW / 2026</small><h1>看见每一次生长</h1><p>网页截图应在右侧完整呈现。</p><button onclick="this.textContent='交互已验证'">查看花园</button><aside>截图回归 · 独立测试页面</aside></html>`);
    const web = runtime.snapshot(handle).items.find(file => file.kind === 'website');
    assert.ok(web);
    const started = await runtime.preview(handle, 'preview-fixture', web.artifactId); assert.equal(started.ok, true);
    capture = new BrowserWindow({ show: false, width: 800, height: 500, useContentSize: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
    await capture.loadURL(started.url); await delay(200);
    const png = (await capture.webContents.capturePage()).toPNG();
    const dims = nativeImage.createFromBuffer(png).getSize(); assert.ok(dims.width >= 800 && dims.height >= 500);
    fs.writeFileSync(path.join(evidence, 'homepage.png'), png); capture.destroy(); capture = null;
    const indexed = runtime.snapshot(handle), shot = indexed.items.find(file => file.relative === '.soduwork/evidence/homepage.png');
    assert.ok(shot, 'a real webpage screenshot in the instructed evidence directory must be addressable');
    assert.equal(shot.primary, false); assert.equal(shot.processEvidence, true);
    assert.equal(indexed.delivery.items.some(file => file.artifactId === shot.artifactId), false);
    report.cases.push('Actual webpage capture is indexed as evidence without changing the HTML deliverable or acceptance list');
    require('../main/agent-runtime/pi-session-bridge').get = getSession;
    require('../main/pi-session/artifact-ipc').install({ app, ipcMain, BrowserWindow, session: { get: getSession }, workDir: () => output });
    require('../main/file-type-icons.cjs').install({ app, ipcMain });
    require('../main/work-preview').install({ ipcMain, BrowserWindow,
      WebContentsView: function (options) { const view = new WebContentsView(options); views.push(view); return view; },
      shell: { openExternal: async () => { throw Error('Unexpected external navigation'); } } });
    win = new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: {
      preload: path.join(__dirname, '../preload.js'), contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
    const fixtureURL = require('node:url').pathToFileURL(path.join(__dirname, 'fixtures/website-delivery-preview.html')).href;
    require('../main/access-control/preferences').isTrusted = event => event.sender === win.webContents &&
      event.senderFrame === win.webContents.mainFrame && win.webContents.getURL() === fixtureURL;
    await win.loadFile(path.join(__dirname, 'fixtures/website-delivery-preview.html'));
    const markdown = '网站已完成。[打开网页](index.html)\n\n![网页截图](.soduwork/evidence/homepage.png)';
    const configure = () => js(`window.previewMarkdown=${JSON.stringify(markdown)};ChatOutputLinks.load(soduWorkAPI.conversationSession,'preview-fixture',[],[],null).then(configure)`);
    await configure();
    await until(() => js(`document.querySelector('.ncw-image img')?.naturalWidth===${dims.width}`), 'automatic right-side screenshot');
    assert.equal(await js('document.querySelectorAll("#list .nmsg img:not(.library-native-file-icon img)").length'), 1);
    assert.equal(await js('document.querySelectorAll(".noutput-image").length'), 1, 'Screenshots render above the output collection');
    assert.equal(await js('document.querySelectorAll(".ndelivery").length'), 1);
    assert.equal(await js(`document.querySelectorAll('[data-output-image="${shot.artifactId}"]').length`), 1);
    await until(() => js('document.querySelector("[data-delivery-files-count]")?.textContent.startsWith("2 ")'), 'website dependency inspection');
    assert.equal(await js('document.querySelector("[data-delivery-title]")?.textContent'), 'Screenshot regression garden.zip');
    assert.equal(await js('document.querySelector("[data-delivery-title]").parentElement.dataset.openApp'), web.artifactId);
    assert.equal(await js('document.querySelector(".ndelivery-actions [data-delivery-archive]").hidden'), false);
    report.cases.push('The multi-file delivery exposes its ZIP, retaining the website title and CSS dependency while excluding screenshot evidence');
    assert.equal((await js('document.querySelector("[data-wb-file-location]")?.textContent'))?.replaceAll('\\','/'), path.join(evidence,'homepage.png').replaceAll('\\','/'));
    const bytes = await runtime.action(handle, 'preview-fixture', shot.artifactId, 'image-full', {});
    assert.deepEqual(Buffer.from(bytes.data, 'base64'), png);
    await screenshot('right-screenshot'); report.cases.push('A referenced screenshot shows a bounded inline thumbnail and full original pixels in the right panel');
    await click('.ndelivery-icon');
    await until(() => views.some(view => !view.webContents.isDestroyed() && view.webContents.getTitle() === 'Screenshot regression garden'), 'open the inspected website with its CSS by clicking the package icon');
    const address = await js('document.querySelector(".ncw-address input")?.value || document.querySelector("[data-wb-address]")?.value');
    assert.equal(address?.replaceAll('\\','/'), path.join(cwd,'index.html').replaceAll('\\','/'));
    await screenshot('website-address');
    await click('[data-wb-copy-location]');
    assert.equal((await js('clipboardWrites.at(-1)'))?.replaceAll('\\','/'), path.join(cwd,'index.html').replaceAll('\\','/'));
    report.cases.push('Website collection name comes from HTML title; displayed and copied location is its absolute file path');
    const websiteView = views.find(view => !view.webContents.isDestroyed() && view.webContents.getTitle() === 'Screenshot regression garden');
    const sourceUrl = websiteView.webContents.getURL();
    const initialTab = await js('document.querySelector("[data-wb-tab][aria-selected=true]")?.dataset.wbTab');
    await click('[data-wb-address]');
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Return' });
    await until(() => !websiteView.webContents.isLoading(), 'unchanged local address reload');
    assert.equal(websiteView.webContents.getURL(), sourceUrl);
    assert.equal(await js('document.querySelector("[data-wb-address]").validationMessage'), '');
    assert.equal(await js('document.querySelector("[data-wb-tab][aria-selected=true]")?.dataset.wbTab'), initialTab);
    assert.equal((await js('document.querySelector("[data-wb-address]").value')).replaceAll('\\','/'), path.join(cwd,'index.html').replaceAll('\\','/'));
    report.cases.push('Pressing Enter on the displayed local path reloads the original HTTP page and retains artifact ownership');
    // Leave address editing before simulating the application's navigation;
    // production deliberately preserves an actively edited address field.
    await click('[data-wb-copy-location]');
    const spaUrl = new URL('/garden/42?mode=edit#scene',sourceUrl).href;
    await websiteView.webContents.executeJavaScript("history.pushState({}, '', '/garden/42?mode=edit#scene')");
    await until(()=>js(`document.querySelector('[data-wb-address]')?.value===${JSON.stringify(spaUrl)}`), 'managed application route address');
    await click('[data-wb-copy-location]');
    assert.equal(await js('clipboardWrites.at(-1)'),spaUrl);
    await websiteView.webContents.executeJavaScript(`history.replaceState({}, '', ${JSON.stringify(sourceUrl)})`);
    await until(()=>js(`document.querySelector('[data-wb-address]')?.value===${JSON.stringify(path.join(cwd,'index.html').replaceAll('\\','/'))}`), 'return to static file address');
    report.cases.push('An in-page application route inside a managed preview keeps the HTTP route; returning to the actual HTML file restores its local path');
    const websiteTab = await js('document.querySelector("[data-wb-tab][aria-selected=true]")?.dataset.wbTab');
    await configure();
    assert.equal(await js('document.querySelector("[data-wb-tab][aria-selected=true]")?.dataset.wbTab'), websiteTab,
      'repeated snapshot must not steal the manually selected website');
    await click('[data-output-image="' + shot.artifactId + '"]');
    await until(() => js(`document.querySelector('.ncw-image img')?.naturalWidth===${dims.width}`), 'clicked screenshot');
    await click('[data-wb-copy-location]');
    assert.equal((await js('clipboardWrites.at(-1)'))?.replaceAll('\\','/'), path.join(evidence,'homepage.png').replaceAll('\\','/'));
    report.cases.push('Mouse switches between real HTML and screenshot; background updates preserve manual tab selection');
    await click('[data-wb-close]'); await configure();
    assert.equal(await js('ChatWorkbench.state().open'), false);
    await click('[data-output-image="' + shot.artifactId + '"]');
    await until(() => js('ChatWorkbench.state().open'), 'manual reopen');
    report.cases.push('Manual close survives index updates; clicking the inline screenshot reopens the panel');
    win.webContents.reload(); await until(() => js('typeof window.configure === "function"').catch(() => false), 'reload');
    await configure(); await until(() => js(`document.querySelector('.ncw-image img')?.naturalWidth===${dims.width}`), 'screenshot after reload');
    assert.equal(await js('document.querySelectorAll("#list .nmsg img:not(.library-native-file-icon img)").length'), 1);
    await screenshot('reopened-screenshot'); report.cases.push('Reopening restores the trusted screenshot preview without persisting image bytes in conversation markup');
    // Result cards expose file actions; follow-up text stays in the composer.
    await click('#nchatInput');
    assert.equal(await js('document.activeElement.id'), 'nchatInput');
    assert.equal(await js('document.querySelector("#nchatInput").value'), '保留待发送草稿');
    report.cases.push('Returning from preview to the visible composer preserves the existing follow-up draft');
    applicationServer = require('node:http').createServer((_req,res)=>{
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end('<!doctype html><title>Garden application</title><main>Running application route</main>');
    });
    await new Promise(resolve=>applicationServer.listen(0,'127.0.0.1',resolve));
    const applicationUrl = 'http://127.0.0.1:' + applicationServer.address().port + '/garden?mode=edit#scene';
    await js(`ChatWorkbench.openLink(${JSON.stringify(applicationUrl)})`);
    await until(()=>views.some(view=>view.webContents && !view.webContents.isDestroyed() && view.webContents.getTitle()==='Garden application'), 'running application route');
    assert.equal(await js('document.querySelector("[data-wb-address]").value'),applicationUrl);
    await click('[data-wb-copy-location]');
    assert.equal(await js('clipboardWrites.at(-1)'),applicationUrl);
    await screenshot('application-address');
    report.cases.push('A running application displays and copies its actual HTTP URL including route, query and hash, separately from local static files');
    await click('[data-output-image="' + shot.artifactId + '"]');
    await until(() => js(`document.querySelector('.ncw-image img')?.naturalWidth===${dims.width}`), 'return from application to image');
    await js('document.body.classList.add("dark")');
    await screenshot('dark-screenshot');
    await js('document.body.classList.remove("dark")');
    for (const width of [680, 390]) {
      win.setSize(width, 860); await delay(180);
      assert.ok(await js('document.documentElement.scrollWidth<=innerWidth'), 'No page overflow at ' + width);
      await screenshot('width-' + width);
    }
    win.setSize(1280, 860);
    await verifySavedTurnPreview();
    await verifyArchivedChineseWebsite();
    await verifySegmentedTurnPreview();
    await verifyDraftLinks();
    assert.deepEqual(await js('errors'), []); report.ok = true;
  }).catch(async error => {
    report.error = error.stack || String(error);
    if (win && !win.isDestroyed()) report.debug = await js('({errors,files,state:ChatWorkbench.state(),html:document.querySelector(".ncw")?.outerHTML})').catch(() => null);
  }).finally(() => {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, debug: report.debug ? { errors: report.debug.errors } : undefined }, null, 2));
    capture?.destroy(); win?.destroy(); runtime.closeAll(); applicationServer?.close(); app.exit(report.ok ? 0 : 1);
  });
}
