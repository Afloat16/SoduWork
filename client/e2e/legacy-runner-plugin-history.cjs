'use strict';

// Real Chromium, preload, conversation IPC, SQLite and Runner adapters. The
// native journal and model responses come from an isolated Runner transport.
const electron = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { isolateProfile, withTemporaryRoot } = require('./lib/isolated-profile.cjs');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[name];
  const child = withTemporaryRoot('soduwork-legacy-plugin-', temp =>
    require('node:child_process').spawnSync(electron, [__filename], {
      env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp }, stdio: 'inherit', windowsHide: true, timeout: 90000 }));
  if (child.error) console.error(child.error);
  process.exit(child.status ?? 1);
}
const { app, BrowserWindow, ipcMain } = electron;
const { pathToFileURL } = require('node:url');
const { userData: profile } = isolateProfile(app, 'legacy-runner-plugin');
app.disableHardwareAcceleration();
const client = path.resolve(__dirname, '..'), cwd = path.join(profile, 'work');
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(profile, 'chat-config.json'), JSON.stringify({ workDir: cwd }));
const actor = require('../tests/helpers/platform-session-fixture.cjs').identity();
const owner = require('../main/platform-connections/runtime.cjs').scope(actor);
const catalog = require('../main/agent-runtime/runtime-catalog');
const runtime = require('../main/runner-runtime');
const plugin = { pluginId: 'local:catalog-fixture', name: 'Catalog fixture', version: '1.0.0' };
const admissions = [], records = new Map(), followup = 'Use the next catalog entry.';
let win, services;
const js = s => win.webContents.executeJavaScript(s, true);
async function until(test, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await test()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw Error(label + ': ' + JSON.stringify(await js('({info:NativeChat.sessionInfo(),notices,errors,body:document.querySelector("#cpChat")?.innerText.slice(-800)})')));
}
function runTransport(method, args) {
  if (method === 'job.session') {
    const items = records.get(args.ref);
    if (!items) return { ok: true, data: { ok: false, code: 'NATIVE_HISTORY_MISSING', ref: args.ref, items: [] } };
    return { ok: true, data: { ok: true, ref: args.ref, status: 'done', seq: items.length,
      items: items.filter(item => item.seq > (args.since || 0)).slice(0, args.limit || items.length) } };
  }
  if (method === 'job.dispatch' || method === 'job.comment') {
    const first = method === 'job.dispatch';
    const id = first ? require('../main/agent-runtime/runner-adapter').runnerRefForDispatch(args.dispatchId) : args.ref;
    const text = first ? args.ctx.conversationUserText : args.text;
    const submissionId = first ? args.ctx.conversationSubmissionId : args.conversationSubmissionId;
    admissions.push({ method, id, text, submissionId });
    const entries = records.get(id) || [];
    entries.push({ seq: entries.length + 1, kind: 'user', text, submissionId },
      { seq: entries.length + 2, kind: 'say', text: 'Verified next catalog entry.' },
      { seq: entries.length + 3, kind: 'turn-end', status: 'done' });
    records.set(id, entries);
    return { ok: true, data: { ok: true, ref: id } };
  }
  if (method === 'runtime.detect') return { ok: true, data: { ready: true, accessControl: catalog.runtime(args.key)?.accessControl } };
  if (method === 'job.runs') return { ok: true, data: { items: [] } };
  if (method === 'job.has') return { ok: true, data: { has: records.has(args.ref), persisted: records.has(args.ref),
    inflight: false, localWorkPending: false, admissionDurable: true, bootId: 'fixture-boot', admissionKey: args.admissionKey } };
  throw Error('Unexpected fixture Runner operation ' + method);
}
async function seed(adapterId, conflict, key = adapterId + (conflict ? '-conflict' : '-matched')) {
  const id = 'archive-' + key;
  const original = 'Use the Catalog fixture for the following work:\nDescribe specimen ' + key + '.';
  const saved = conflict ? original.replace('Describe specimen', 'Compare specimen') + '\n' : original + '\n';
  const answer = 'Archived findings for specimen ' + key + '.';
  records.set(id, [
    { seq: 1, kind: 'user', text: original, plugins: [plugin], submissionId: 'first-' + key },
    { seq: 2, kind: 'thinking', text: 'Looking up the catalog entry.' },
    { seq: 3, kind: 'say', text: answer },
    { seq: 4, kind: 'turn-end', status: 'done' },
  ]);
  const row = { id, title: key, adapterId, cwd, count: 3, at: Date.now(), workOwner: owner,
    creator: { account: 'one', hub: actor.hub } };
  const history = services.deviceHistory, store = history.store;
  await history.register([row]);
  const native = await history.backfill(id);
  assert.equal(native.coverage.complete, true);
  assert.deepEqual(native.snapshot.messages.filter(m => m.role === 'user').map(m => m.text), [original]);
  const indexed = await store.get(id);
  const wrote = await store.saveConversationTranscript(id, [{ role: 'user', text: saved }, { role: 'assistant', text: answer }],
    { expectedRevision: indexed.replicaRevision, expectedCatalogRevision: indexed.revision, expectedTransferId: '' });
  assert.equal(wrote.ok, true);
  return { id, adapterId, original, answer };
}
async function open(chat) {
  const opened = await js('NativeChat.enter("",' + JSON.stringify(chat.id) + ',{adapterId:' + JSON.stringify(chat.adapterId) + '})');
  if (!opened) throw Error('Open ' + chat.id + ': ' + JSON.stringify(await js('({info:NativeChat.sessionInfo(),notices,errors,body:document.querySelector("#cpChat")?.innerText.slice(-800)})')));
  await until(() => js('document.querySelector("#nchatList")?.innerText.includes(' + JSON.stringify(chat.answer) + ')'), 'Original answer opens');
}
async function rendered() {
  return js('({users:[...document.querySelectorAll("#nchatList .nmsg.user")].map(n=>n.innerText),answers:[...document.querySelectorAll("#nchatList .nmsg.ai .ntext")].map(n=>n.innerText),boundary:!!document.querySelector("[data-chat-node^=history-source]"),disabled:document.querySelector("#nchatInput").disabled})');
}
async function verifyDelayedJournal(chat) {
  const before = admissions.length;
  await open(chat);
  // The desktop has a newer complete reply than the Runner when the user
  // tries to send from a preview that was previously safe to continue.
  const store = services.deviceHistory.store;
  const first = await store.conversationTranscript(chat.id, { includeDraftState: true });
  assert.deepEqual(first, [{ role: 'user', text: chat.original + '\n' }, { role: 'assistant', text: chat.answer }]);
  const prompt = 'Describe the next specimen.', answer = 'The next specimen has been cataloged.';
  const updated = [...first, { role: 'user', text: prompt }, { role: 'assistant', text: answer }];
  // Opening a preview can still update the catalog. Retry only the fixture
  // append, and only while the original replica and transcript are unchanged.
  let row = await store.get(chat.id);
  await until(async () => {
    const saved = await store.saveConversationTranscript(chat.id, updated,
      { expectedRevision: row.replicaRevision, expectedCatalogRevision: row.revision, expectedTransferId: '' });
    if (!saved.stale) {
      assert.deepEqual(saved, { ok: true });
      return true;
    }
    const latest = await store.get(chat.id);
    assert.equal(latest.replicaRevision, row.replicaRevision);
    assert.ok(latest.revision > row.revision);
    assert.deepEqual(await store.conversationTranscript(chat.id, { includeDraftState: true }), first);
    row = latest;
    return false;
  }, 'Append the delayed reply to the original transcript');
  assert.deepEqual(await store.conversationTranscript(chat.id, { includeDraftState: true }), updated);
  await js('document.querySelector("#nchatInput").focus()');
  await win.webContents.insertText(followup);
  await js('document.querySelector("#nchatSend").click()');
  const visibleRetries = (panel = '') => js('[...document.querySelectorAll(' +
    JSON.stringify(panel + ' [data-session-retry]') +
    ')].filter(b => b.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && b.innerText.trim()).length');
  for (let attempt = 0; attempt < 2; attempt++) {
    const panel = '.nstatus.show';
    const selector = JSON.stringify(panel + ' [data-session-retry]');
    await until(() => visibleRetries(panel), 'Reopen action in ' + panel);
    assert.equal(await visibleRetries(), 1);
    assert.equal(await js('document.querySelector("#nchatInput").value'), followup);
    assert.equal((await rendered()).disabled, false);
    for (const locale of attempt ? ['ja-JP', 'ko-KR', 'zh-CN'] : ['zh-CN', 'en-US']) {
      const view = await js(`(() => {
        const i18n = SoduWorkI18n;
        i18n.setLocale('${locale}', { persist: false, broadcast: false });
        const input = document.querySelector('#nchatInput');
        return { draft: input.value, id: NativeChat.sessionInfo().sessionId, placeholder: input.placeholder,
          retry: document.querySelector('.nstatus.show [data-session-retry]').innerText,
          notice: document.querySelector('.nstatus.show .nstatus-copy').innerText,
          expected: ['发送后将在新对话中继续…', '重新打开会话', '原记录已保留。发送后将在新对话中继续，不会自动重试之前的操作。']
            .map(text => i18n.translateText(text)) };
      })()`);
      assert.equal(view.id, chat.id);
      assert.equal(view.draft, followup);
      assert.equal(view.placeholder, view.expected[0], locale + ' placeholder');
      assert.equal(view.retry, view.expected[1], locale + ' retry');
      assert.ok(view.notice.includes(view.expected[2]), locale + ' notice: ' + view.notice);
    }
    const fork = await js('soduWorkAPI.conversationSession.newChatWorkdir(NativeChat.sessionInfo().ref, true)');
    assert.equal(fork.ok, true, fork.reason);
    assert.ok(fork.contextPrompt.includes(chat.answer));
    assert.ok(!fork.contextPrompt.includes(followup), 'Unsent text must not appear twice in a new chat');
    assert.equal(admissions.length, before);
    // The first reopen still offers a new chat. The second verifies the reply.
    if (attempt === 1) {
      const journal = records.get(chat.id), seq = journal.length;
      journal.push({ seq: seq + 1, kind: 'user', text: prompt, submissionId: 'late-turn' },
        { seq: seq + 2, kind: 'say', text: answer }, { seq: seq + 3, kind: 'turn-end', status: 'done' });
    }
    const previous = await js('NativeChat.sessionInfo().ref');
    await js('document.querySelector(' + selector + ').click()');
    await until(async () => {
      const ref = await js('NativeChat.sessionInfo().ref');
      return ref && ref !== previous;
    }, 'A new preview replaces the previous one');
  }
  await until(async () => {
    const view = await rendered();
    return !view.disabled && view.answers.some(text => text.includes(answer)) &&
      await js('document.querySelector("#nchatInput").placeholder !== "发送后将在新对话中继续…" && !document.querySelector("#nchatSend").disabled');
  }, 'Verified journal enables the original draft');
  assert.equal(await visibleRetries(), 0);
  assert.equal(await js('document.querySelector("#nchatInput").value'), followup);
  assert.equal(admissions.length, before);
  await js('document.querySelector("#nchatSend").click()');
  await until(() => js('document.querySelector("#nchatList")?.innerText.includes("Verified next catalog entry.")'), 'Explicit follow-up');
  assert.equal(admissions.length, before + 1);
  assert.equal(admissions.at(-1).text, followup);
  assert.equal(await js('NativeChat.sessionInfo().sessionId'), chat.id);
  console.log('PASS delayed Runner history preserves the draft until one explicit send');
}
async function main() {
  runtime.rpc = async (method, args) => runTransport(method, args);
  require('../main/pi-session/model-config').fetchModel = async () => ({ ok: true,
    model: { id: 'fixture', name: 'fixture', baseUrl: 'https://fixture.invalid', key: 'fixture' } });
  require('../main/conversation/skill-roots').discoverAsync = async () => [];
  require('../main/conversation/requirement-context').cachedIdentity = () => actor;
  global.fetch = async url => {
    if (String(url).endsWith('/api/v1/skills')) return Response.json({ skills: [], enabled: [] });
    if (String(url).endsWith('/api/v1/memories/organization-context')) return Response.json({ prompt: '' });
    throw Error('Fixture network is disabled');
  };
  global.WebSocket = class { constructor() { throw Error('Fixture network is disabled'); } };
  services = require('../main/pi-session/ipc').install({ app, BrowserWindow, ipcMain, identityOf: async () => actor });
  require('../main/work-preview').install({ app, BrowserWindow, ipcMain, WebContentsView: electron.WebContentsView });
  const matches = [await seed('kimi', false), await seed('qwen', false)], conflict = await seed('kimi', true);
  const delayed = await seed('qwen', false, 'qwen-delayed');
  const dir = path.join(__dirname, 'fixtures'), origin = pathToFileURL(path.join(client, 'desk.html')).href;
  const html = fs.readFileSync(path.join(dir, 'workbench-annotations.html'), 'utf8')
    .replace('<meta charset="utf-8">', '<meta charset="utf-8"><base href="' + pathToFileURL(dir + path.sep).href + '">');
  win = new BrowserWindow({ show: false, width: 1050, height: 800, webPreferences: {
    preload: path.join(client, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.session.protocol.handle('file', req => req.url === origin
    ? new Response(html, { headers: { 'content-type': 'text/html;charset=utf-8' } })
    : electron.net.fetch(req.url, { bypassCustomProtocolHandlers: true }));
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_req, done) => done({ cancel: true }));
  await win.loadURL(origin);
  const read = file => fs.readFileSync(path.join(client, file), 'utf8');
  for (const file of JSON.parse(read('core/locales/manifest.json'))) await js(read('core/locales/' + file));
  for (const file of ['core/i18n-dom.js', 'core/i18n.js']) await js(read(file) + '\nvoid 0;');
  await js('SoduWorkAPI.myModels=async()=>({usable:[{name:"fixture",label:"Fixture"}]});void 0');
  for (const chat of matches) {
    const before = admissions.length;
    await open(chat); await open(conflict);
    assert.deepEqual([(await rendered()).boundary, (await rendered()).disabled], [true, false]);
    await open(chat);
    const state = await rendered();
    assert.deepEqual([state.boundary, state.disabled], [false, false], chat.adapterId + ' should continue from matching history');
    assert.equal(state.users.length, 1);
    assert.equal(state.answers.filter(text => text.includes(chat.answer)).length, 1);
    assert.equal(admissions.length, before, 'Browsing must not start a Runner turn');
    await js('document.querySelector("#nchatInput").focus()');
    await win.webContents.insertText(followup);
    await js('document.querySelector("#nchatSend").click()');
    await until(() => js('document.querySelector("#nchatList")?.innerText.includes("Verified next catalog entry.")'), 'New Runner answer');
    assert.equal(admissions.length, before + 1);
    assert.equal(admissions.at(-1).text, followup);
    assert.ok(admissions.at(-1).submissionId);
    assert.equal(await js('NativeChat.sessionInfo().sessionId'), chat.id);
    const after = await rendered();
    assert.equal(after.users.length, 2);
    assert.equal(after.answers.filter(text => text.includes(chat.answer)).length, 1);
    assert.equal(after.answers.filter(text => text.includes('Verified next catalog entry.')).length, 1);
    console.log('PASS', chat.adapterId, 'switch away and back, one archival plugin turn and one explicit follow-up');
  }
  await verifyDelayedJournal(delayed);
  assert.deepEqual(await js('errors'), []);
}
app.whenReady().then(main).catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(async () => {
  await services?.dispose(); win?.destroy(); app.exit(process.exitCode || 0);
});
