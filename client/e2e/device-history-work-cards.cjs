'use strict';

// Real workspace, preload, SQLite worker, local history and work-card IPC.
// Only account selection and unrelated desktop services are synthetic.
const electron = require('electron');
const { isolateProfile, withTemporaryRoot } = require('./lib/isolated-profile.cjs');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const run = withTemporaryRoot('sw-card-history-', temp => require('node:child_process').spawnSync(electron, [__filename], {
    env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp }, windowsHide: true, stdio: 'inherit', timeout: 45000 }));
  if (run.error) console.error(run.error.message);
  process.exit(run.status ?? 1);
}

const { app, BrowserWindow, ipcMain } = electron;
const { userData } = isolateProfile(app, 'device-history-work-cards');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { identity } = require('../tests/helpers/platform-session-fixture.cjs');
const { scope } = require('../main/platform-connections/runtime.cjs');
const workCards = require('../main/conversation/work-conversation-cards');
const client = path.resolve(__dirname, '..');
app.commandLine.appendSwitch('use-mock-keychain');
app.disableHardwareAcceleration();

let win, store, current = identity();
const js = source => win.webContents.executeJavaScript(source, true);
async function until(source) {
  for (let i = 0; i < 200; i++) {
    if (await (typeof source === 'function' ? source() : js(source))) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error('Timed out waiting for ' + source);
}

async function run() {
  store = require('../main/conversation/replica-store.cjs').createWorker(path.join(userData, 'history.sqlite'));
  const id = 'form-only', chat = 'with-transcript';
  const common = { adapterId: 'pi', historyProtection: 'account', workOwner: scope(current),
    creator: { account: 'one', hub: current.hub } };
  const [, row] = await store.register([
    { ...common, id, title: 'Saved work form', workOnly: true, count: 0 },
    { ...common, id: chat, title: 'Requirement chat', count: 2 },
  ]);
  const messages = [{ role: 'user', text: 'Original request' }, { role: 'assistant', text: 'Original reply' }];
  assert.ok((await store.saveDeviceHistory(chat, { snapshot: { messages, tools: [] }, coverage: { complete: true } },
    { expectedRevision: row.replicaRevision })).ok);
  const calls = [], actions = [], reads = [];
  const unexpectedCalls = () => calls.filter(name => /^pi-session-(open|send|work-cards|save-work|reserve-work)/.test(name));
  let releaseEdit, authorizations = 0;
  const handlers = new Map();
  const ipc = { handle(name, fn) { handlers.set(name, fn); } };
  const session = { archivedConversation: (_app, key) => store.get(key), history: async () => ({ ok: true, chats: [] }) };
  const dependencies = { app, BrowserWindow, ipcMain: ipc, session, sharedHistory: { store },
    identityOf: async () => { authorizations++; return current; } };
  const service = workCards.install(dependencies);
  for (const key of [id, chat]) {
    const saved = await service.save(key, {
      id: 'saved-' + key, actionId: key === id ? 'work.automation.create' : 'work.requirement.create',
      prompt: 'Saved prompt ' + key, seed: { transcriptAnchor: { after: key === id ? -1 : 1 } },
      state: { phase: 'draft', ownerScope: 'creator-only', draft: { title: 'Title ' + key, note: 'Note ' + key } },
      files: [{ name: 'spec.txt', type: 'text/plain', lastModified: 1, data: Buffer.alloc(300 * 1024, 65).toString('base64') }],
    });
    assert.equal(saved.ok, true, saved.reason);
  }
  const receipt = async () => ({
    catalog: await store.catalogVersion(), transcript: await store.deviceHistoryVersion(chat),
    cards: [id, chat].map(key => {
      const file = workCards.location(app, key);
      return [fs.statSync(file, { bigint: true }).mtimeNs, require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    }),
  });
  const original = await receipt();
  current = null; authorizations = 0;
  require('../main/pi-session/environment-ipc').install(dependencies);
  const use = new Set(['pi-session-history', 'pi-session-read-local', 'pi-session-prefetch-local', 'pi-session-edit-work-card',
    'pi-session-save-work-card', 'pi-session-save-work-draft-selection', 'pi-session-work-cards']);
  const preload = path.join(client, 'preload.js');
  // Keep the production handlers on the tested paths, including their origin checks.
  const channels = fs.readFileSync(preload, 'utf8').matchAll(/(?:timedPageInvoke|ipcRenderer\.invoke)\('([^']+)'/g);
  for (const name of new Set(Array.from(channels, match => match[1]))) {
    ipcMain.handle(name, async (event, ...args) => {
      calls.push(name);
      if (!use.has(name)) return name.startsWith('pi-first-send-') ? [] : { ok: false };
      if (name === 'pi-session-history' && args[0]?.source === 'account') return { ok: true, chats: [] };
      const reply = await handlers.get(name)(event, ...args);
      if (name === 'pi-session-edit-work-card') {
        actions.push(reply);
        if (reply.ok) await new Promise(resolve => { releaseEdit = resolve; });
      }
      if (name === 'pi-session-read-local' && reply.workCards) reads.push(reply);
      return reply;
    });
  }
  for (const name of ['runtime-form', 'client-distribution-info', 'work-preview-suppress'])
    ipcMain.on(name, event => { event.returnValue = name === 'runtime-form' ? 'packaged' : {}; });
  win = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_request, done) => done({ cancel: true }));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadFile(path.join(client, 'desk.html'), { query: { panel: 'workspace', view: 'create' } });
  await until('document.querySelectorAll("#wsChats .ws-chat").length === 2');
  assert.equal(await js('document.querySelector("#wsChats").checkVisibility({visibilityProperty:true})'), false);
  const signIn = async user => {
    current = identity(user);
    await js(`(() => {
      const user = { id: ${JSON.stringify(user)} }, detail = { user, state: 'active', authenticated: true };
      Object.assign(SoduWorkAPI, { clientAuthSnapshot: () => detail, taskStorageKey: key => user.id + '-' + key,
        registerClient: async () => ({ ok: true, user }), hubBase: () => 'https://fixture.invalid' });
      dispatchEvent(new CustomEvent('soduwork-data-scope-changed', { detail }));
      dispatchEvent(new CustomEvent('soduwork-device-auth', { detail }));
    })()`);
    await until('document.querySelector("#wsChats .ws-chat")?.checkVisibility({visibilityProperty:true})');
  };
  await signIn('two');
  assert.equal(authorizations, 0, 'Listing local sessions must not authorize work-card operations');
  for (const key of [id, chat]) {
    const beforeRead = authorizations;
    const location = '[data-work-card-slot="saved-' + key + '"] .nchat-work-record';
    const record = 'document.querySelector(' + JSON.stringify(location) + ')';
    await js(`document.querySelector('[data-chat-id="${key}"]').click()`);
    await until(record + '?.checkVisibility({visibilityProperty:true})');
    const read = reads.at(-1);
    assert.equal(read.sessionId, key);
    assert.equal(read.snapshot.devicePage, true);
    assert.equal(!!read.snapshot.workOnly, key === id);
    assert.doesNotMatch(JSON.stringify(read), /creator-only|ownerScope|"data":|submission/);
    assert.deepEqual(read.workCards.cards[0].files, [{ name: 'spec.txt' }]);
    if (key === chat) assert.ok(await js('document.querySelector("#nchatList").innerText.includes("Original reply")'));
    const details = record + '.querySelector("details")';
    assert.equal(await js(details + '.open'), key === id);
    if (key === chat) await js(details + '.querySelector("summary").click()');
    const text = await js(details + '.innerText');
    assert.ok(text.includes('Note ' + key), text);
    assert.ok(text.includes('spec.txt'));
    assert.equal(actions.length, key === id ? 0 : 1);
    assert.equal(authorizations, beforeRead, 'Opening and expanding a card must not request an identity');
    await js(record + '.querySelector("button").click()');
    await until(record + '.querySelector("[role=status]:not([hidden])")?.textContent.includes("无权操作")');
    assert.deepEqual([actions.at(-1).ok, actions.at(-1).code, actions.at(-1).card], [false, 'WORK_CARD_FORBIDDEN', undefined]);
    assert.ok(authorizations > beforeRead, 'Editing must use the current account');
    assert.equal(await js('document.querySelectorAll("#cpCreate, #wazForm").length'), 0);
    assert.deepEqual(await receipt(), original);
  }
  assert.equal(reads.length, 2);
  assert.deepEqual(unexpectedCalls(), []);
  await signIn('one');
  await js(`document.querySelector('[data-chat-id="${id}"]').click()`);
  await until('!!document.querySelector(".nchat-work-saved[open]")');
  assert.deepEqual(await receipt(), original);
  // Hold a successful owner response until another user has taken over
  // the window. The obsolete editor must not replace the saved record.
  const form = 'document.querySelector(".nchat-work-record button")';
  await js(form + '.click()');
  await until(() => !!releaseEdit);
  assert.equal(actions.at(-1).ok, true);
  assert.equal(actions.at(-1).card.id, 'saved-' + id);
  await signIn('two');
  releaseEdit();
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await until(form + '?.disabled === false');
  await js(form + '.click()');
  await until('document.querySelector(".nchat-work-record [role=status]:not([hidden])")?.textContent.includes("无权操作")');
  assert.equal(actions.length, 4);
  assert.equal(actions.at(-1).code, 'WORK_CARD_FORBIDDEN');
  assert.equal(await js('document.querySelectorAll("#cpCreate, #wazForm").length'), 0);
  assert.deepEqual(unexpectedCalls(), []);
  assert.deepEqual(await receipt(), original);
  console.log('PASS local work-card history, passive reading, account switching and denied edits without mutations');
}

app.whenReady().then(run).then(() => finish(0), async error => {
  console.error(error);
  if (win && !win.isDestroyed()) console.error(await js('document.body.innerText.slice(0, 1200)').catch(() => ''));
  await finish(1);
});
async function finish(code) {
  win?.destroy();
  await store?.close();
  app.exit(code);
}
