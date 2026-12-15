'use strict';
// Real terminal capture, immutable archive, runtime wire and Electron delivery decorators.
const electron = require('electron');
if (typeof electron === 'string') {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const output = process.argv[2];
  if (!output || !path.isAbsolute(output)) throw Error('Absolute evidence directory required');
  const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-format-rework-')));
  const env = {...process.env, SODUWORK_FORMAT_REWORK_ROOT: temporary};
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[key];
  const child = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)],
    {env, stdio: 'inherit', windowsHide: true, timeout: 120000});
  const file = path.join(output, 'report.json');
  const report = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  try { fs.rmSync(temporary, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}); if (report) report.cleanup = {ok: true}; }
  catch (error) { if (report) { report.cleanup = {ok: false, error: String(error)}; report.ok = false; } }
  if (report) fs.writeFileSync(file, JSON.stringify(report, null, 2));
  process.exit(report?.cleanup?.ok === false ? 1 : child.status ?? 1);
} else {
  const {app, BrowserWindow} = electron;
  const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
  const {pathToFileURL} = require('node:url');
  const client = path.resolve(__dirname, '..'), output = process.argv[2], temporary = process.env.SODUWORK_FORMAT_REWORK_ROOT;
  if (!temporary || !output || !path.isAbsolute(output)) throw Error('Run through the Node launcher');
  fs.mkdirSync(output, {recursive: true});
  app.setPath('userData', path.join(temporary, 'profile')); app.disableHardwareAcceleration();
  const baseline = process.argv.includes('--baseline'), passiveOnly = process.argv.includes('--passive-only');
  const legacyOnly = passiveOnly || process.argv.includes('--legacy-only');
  const source = file => baseline && ['main/conversation/device-history.cjs', 'components/panels/chat-deliveries.js',
    'components/panels/chat-output-links.js'].includes(file)
    ? require('node:child_process').execFileSync('git', ['show', 'HEAD:client/' + file], {cwd: client, encoding: 'utf8'})
    : fs.readFileSync(path.join(client, file), 'utf8');
  function historyModule() {
    if (!baseline) return require('../main/conversation/device-history.cjs');
    const Module = require('node:module'), filename = path.join(client, 'main/conversation/device-history.cjs');
    const module = new Module(filename); module.filename = filename; module.paths = Module._nodeModulePaths(path.dirname(filename));
    module._compile(source('main/conversation/device-history.cjs'), filename); return module.exports;
  }
  const runtime = require('../main/conversation/artifact-runtime');
  const journal = require('../main/conversation/file-change-journal');
  const bindings = require('../main/conversation/workspace-binding.cjs');
  const outputs = require('../main/pi-session/outputs');
  const markdown = require('../core/markdown');
  const report = {ok: false, baseline, legacyOnly, passiveOnly, platform: process.platform, electron: process.versions.electron,
    boundary: 'Synthetic Pi transcript and generated files; real SQLite, trusted workspace binding, captureTurn, archive readers, runtime output projection and Electron DOM. Acceptance text is deterministic; no model, real Hub, account or user data.',
    checks: [], errors: [], network: [], cleanup: {ok: false}};
  let win, store, history, state, changes, turnSince = 0;
  const workRoot = path.join(temporary, 'work'), id = 'synthetic-pi-format-rework';
  const cwd = path.join(workRoot, 'temp', 'chat-11111111-1111-4111-8111-111111111111'), ref = 'pi-short-ref';
  const md = '端午节范文.md', html = '端午节范文.html', proof = '验收报告.md';
  const turns = ['ui-format-original-1', 'ui-format-rework-2', 'ui-format-review-3'];
  const replies = ['已完成 [' + md + '](' + md + ')。',
    '已改为 [' + html + '](' + html + ')。上一版 `' + md + '` 保留在工作区未删除，两版以文件扩展名和 HTML 页脚标注区分。',
    '自动验收已完成。HTML 内容与本轮要求一致。'];
  const requests = ['写一篇端午节小学一年级范文，保存为 Markdown 文件。', '改为html格式文件', '【自动验收】核对本轮 HTML 交付物'];
  const messages = [];
  const js = async code => {
    const value = await win.webContents.executeJavaScript(`(async()=>{try{return await(0,eval)(${JSON.stringify(code)})}
      catch(error){return{fixtureError:error.stack||String(error)}}})()`, true);
    if (value?.fixtureError) throw Error(value.fixtureError); return value;
  };
  async function render(label, handle, {files: supplied, carry = false} = {}) {
    const files = supplied || runtime.decorate(ref, await runtime.viewSnapshotAsync(handle));
    const dom = messages.map((message, index) => '<article id="row-' + index + '" class="nmsg ' +
      (message.role === 'user' ? 'user' : 'ai') + '" data-chat-node="message:' + index + '" data-message-owner="' + index +
      '" data-delivery-current="' + (index === messages.length - 1) + '" data-delivery-final="true"' +
      (message.role === 'assistant' ? ' data-output-task=""' : '') +
      '><div class="ntext">' + (index === 5 ? '<div class="nacceptance-result">' : '') +
      markdown.parse(message.text) + (index === 5 ? '</div>' : '') + '</div></article>').join('');
    await js(`${carry ? '' : "dispatchEvent(new Event('soduwork-data-scope-changed'));"}window.files=${JSON.stringify(files)};
      window.snapshot=${JSON.stringify(state)};messages.innerHTML=ChatOutputLinks.decorate(${JSON.stringify(dom)},files,${JSON.stringify(ref)},snapshot,${carry ? 'messages' : 'null'});void 0;`);
    const view = await js(`(()=>{const byId=new Map(files.map(file=>[file.artifactId,file]));
      const owned=index=>[...new Set([...document.querySelectorAll('#row-'+index+' .ndelivery [data-open-app],#row-'+index+' .noutput-library-row [data-library-output]')]
        .map(button=>byId.get(button.dataset.openApp||button.dataset.libraryOutput)?.relative).filter(Boolean))].sort();
      return{original:owned(1),rework:owned(3),review:owned(5),published:document.querySelectorAll('.noutput-library-row').length,
        local:document.querySelectorAll('.ndelivery').length,
        reworkInline:[...document.querySelectorAll('#row-3 .ntext .noutput-inline[data-open-app]')]
          .map(button=>({id:button.dataset.openApp,relative:byId.get(button.dataset.openApp)?.relative})),
        cardGroups:[...document.querySelectorAll('.ndelivery')].map(card=>({owner:card.closest('.nmsg')?.id,
          actionIds:[...new Set([...card.querySelectorAll('[data-open-app]')].map(button=>button.dataset.openApp))],
          files:[...new Set([...card.querySelectorAll('[data-open-app]')].map(button=>byId.get(button.dataset.openApp)?.relative).filter(Boolean))].sort()}))}})()`);
    const saved = store.deviceHistory(id)?.localArtifactHistory;
    report.checks.push({label, ...view, wire: files.map(file => ({relative: file.relative, turnId: file.turnId,
      primary: file.primary, changedInTurn: file.changedInTurn, versionId: file.versionId, processEvidence: file.processEvidence})),
      versions: (saved?.archive?.versions || []).map(file => ({relative: file.relative, turnId: file.turnId,
        primary: file.metadata.primary, processEvidence: file.metadata.processEvidence}))});
    fs.writeFileSync(path.join(output, label + '.png'), (await win.webContents.capturePage()).toPNG()); return view;
  }
  async function turn(index, filename, bytes) {
    const before = await journal.snapshot(cwd);
    turnSince = Date.now();
    fs.writeFileSync(path.join(cwd, filename), bytes);
    changes = journal.compare(before, await journal.snapshot(cwd), {turnId: turns[index]});
    changes.userMessageIndex = index * 2;
    messages.push({role: 'user', text: requests[index], submissionId: turns[index], sentAt: turnSince},
      {role: 'assistant', text: replies[index], done: true, completedAt: Date.now(), blocks: [{kind: 'text', text: replies[index]}]});
    state = {status: 'idle', localReplica: false, messages, tools: [], execution: {running: false}};
    await history.captureTurn(id, {ref, journal: changes, snapshot: state});
  }
  app.whenReady().then(async () => {
    fs.mkdirSync(cwd, {recursive: true});
    bindings.write(app, id, bindings.capture(cwd), null);
    assert.equal(bindings.read(app, id).scratchRef, undefined);
    assert.equal(require('../main/conversation/runtime-segments').read(app, id), null);
    store = require('../main/conversation/replica-store.cjs').create(path.join(temporary, 'history.sqlite'));
    store.register([{id, adapterId: 'pi', cwd, taskId: 'synthetic-requirement', historyProtection: 'account'}]);
    history = historyModule().create({app, session: {}, store, resolve: async key => store.get(key), workRoot: () => workRoot,
      guard: () => () => {}, authorize: () => {}, identityOf: () => ({}), register: async () => {}});
    const handle = {cwd, sessionId: id, taskId: 'synthetic-requirement', snapshot: () => state,
      outputSnapshotAsync: () => outputs.scanAsync(cwd, 0, turnSince, changes)};
    runtime.bindTurnArchives(handle, () => require('../main/conversation/artifact-versions.cjs')
      .readers(app.getPath('userData'), id, store.deviceHistory(id)?.localArtifactHistory?.archive, () => {}));
    const page = path.join(temporary, 'fixture.html');
    fs.writeFileSync(page, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
      ['theme/variables.css', 'components/panels/chat-deliveries.css', 'components/panels/library-transfer.css'].map(file =>
        '<link rel="stylesheet" href="' + pathToFileURL(path.join(client, file)).href + '">').join('') +
      '<style>body{margin:24px;font:15px/1.7 sans-serif}main{max-width:900px;margin:auto}.nmsg{margin:16px 0}</style></head><body><main id="messages"></main></body></html>');
    win = new BrowserWindow({show: false, width: 1100, height: 1000, webPreferences: {contextIsolation: true,
      nodeIntegration: false, offscreen: true, backgroundThrottling: false}});
    win.webContents.session.webRequest.onBeforeRequest({urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']},
      (request, done) => {report.network.push(request.url); done({cancel: true});});
    await win.loadFile(page);
    await js(`window.errors=[];window.SoduWorkAPI={taskStorageKey:()=> 'synthetic-format-owner'};
      addEventListener('error',event=>errors.push(event.message));addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));void 0;`);
    for (const file of ['core/named-deliverables.js', 'components/panels/chat-output-links.js',
      'components/panels/chat-deliveries.js', 'components/panels/library-transfer.js']) await js(source(file) + '\nvoid 0;');
    await turn(0, md, '# 端午节\n今天我和家人一起吃粽子，听端午节的故事。我喜欢快乐的端午节。\n');
    const first = await render('original-md', handle);
    assert.deepEqual(first.original, [md]);
    await turn(1, html, '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>端午节</title><body><h1>端午节</h1><p>今天我和家人一起吃粽子，听端午节的故事。</p><footer>HTML 修订版</footer></body></html>');
    const rework = await render('rework-html', handle);
    assert.deepEqual(rework.rework, [html]);
    await turn(2, proof, '# 验收报告\n本轮 HTML 交付物满足验收要求。\n');
    const reviewed = await render('after-automatic-review', handle);
    if (!legacyOnly) {
      assert.deepEqual(reviewed.rework, [html], 'Automatic review must not restore the old Markdown as a rework delivery');
      assert.deepEqual(reviewed.original, [md], 'The original Markdown stays on its own turn');
      assert.deepEqual(reviewed.review, []); assert.equal(reviewed.published, 0);
      assert.ok(reviewed.cardGroups.every(card => card.actionIds.every(id => /^version:[a-f0-9]{64}$/.test(id))));
      const versions = report.checks.at(-1).versions;
      assert.deepEqual(versions.filter(file => file.primary && !file.processEvidence).map(file => [file.turnId, file.relative]).sort(),
        [[turns[0], md], [turns[1], html]].sort());
      assert.ok(versions.some(file => file.turnId === turns[2] && file.relative === proof && file.processEvidence));
      const snapshot = await runtime.viewSnapshotAsync(handle);
      for (const [turnId, relative] of [[turns[0], md], [turns[1], html]]) {
        const file = snapshot.items.find(file => file.turnId === turnId && file.relative === relative);
        assert.ok(file); assert.equal((await runtime.action(handle, ref, file.artifactId, 'read', {})).ok, true);
      }
    }
    const legacyHandle = {...handle, sessionId: 'synthetic-legacy-without-archives'};
    const local = runtime.decorate(ref, await runtime.viewSnapshotAsync(legacyHandle));
    assert.equal(local.some(file => file.versionId), false);
    const mixed = await render('legacy-before-receipts', legacyHandle, {files: local});
    assert.deepEqual(mixed.rework, [html, md].sort()); assert.equal(mixed.local, 1);
    const receipts = [md, html].map((filename, index) => ({id: 'synthetic-output-' + index, filename, role: 'output',
      size: fs.statSync(path.join(cwd, filename)).size, createdAt: Date.now(),
      sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(cwd, filename))).digest('hex'),
      evidenceMeta: {conversationId: id, identifier: turns[index]}}));
    const merged = await js(`ChatOutputLinks.load({outputs:async()=>({artifacts:${JSON.stringify(local)}})},${JSON.stringify(ref)},
      ['synthetic-requirement'],[],{listAttachments:async()=>${JSON.stringify(receipts)}},{conversationId:${JSON.stringify(id)}})`);
    const recovered = await render('legacy-receipts-after-carried-card', legacyHandle, {files: merged, carry: true});
    if (!passiveOnly) {
      assert.deepEqual([recovered.original, recovered.rework, recovered.review], [[md], [html], []]);
      assert.deepEqual([recovered.local, recovered.published], [0, 2], 'Published turn receipts must replace the carried mutable mixed card');
    }
    const unmatched = await render('legacy-unmatched-submission', legacyHandle,
      {files: merged.map(file => file.publishedTurnId ? {...file, publishedTurnId: 'unrelated-submission'} : file)});
    assert.deepEqual(unmatched.rework, [html, md].sort()); assert.equal(unmatched.published, 0);
    state = {...state, localReplica: true, execution: {...state.execution, readOnly: true}};
    const passive = await render('legacy-passive-with-receipts', legacyHandle, {files: merged});
    assert.deepEqual([passive.original, passive.rework, passive.review], [[md], [html], []]);
    assert.deepEqual([passive.local, passive.published], [0, 2]);
    const oldReference = passive.reworkInline.find(file => file.relative === md);
    assert.ok(oldReference, 'The old Markdown remains an inline file reference');
    assert.equal((await runtime.action(legacyHandle, ref, oldReference.id, 'read', {})).ok, true);
    assert.deepEqual(await js('errors'), []); assert.deepEqual(report.network, []); report.ok = true;
  }).catch(async error => {
    report.errors.push(error.stack || String(error));
    if (win) fs.writeFileSync(path.join(output, 'failure.png'), (await win.webContents.capturePage()).toPNG());
  }).finally(async () => {
    runtime.closeAll(); await history?.close(); store?.close(); win?.destroy();
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ok: report.ok, baseline, checks: report.checks.length, errors: report.errors, output}));
    app.exit(report.ok ? 0 : 1);
  });
}
