'use strict';

// Real workspace, preload, SQLite worker, local history and work-card IPC.
// Account selection, read-only preview handles and unrelated desktop services are synthetic.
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
app.on('window-all-closed', () => {}); // Keep the local store alive across renderer restarts.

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
  const sentAt = 1792700000000;
  const question = { role: 'user', text: 'Check the skill', sentAt };
  const answer = { role: 'assistant', blocks: [{ kind: 'text', text: 'Check completed', done: true }],
    done: true, completedAt: sentAt + 23000 };
  // Each detail must trigger a preview independently, with no image or media hint in the text.
  const archives = new Map([
    ['tool-history', { snapshot: { messages: [question,
      { role: 'assistant', blocks: [{ kind: 'text', text: 'Reading the skill', done: true }], done: true, stopReason: 'toolUse' }, answer],
      tools: [{ id: 'read-doc', name: 'read', toolKind: 'read', args: { path: 'SKILL.md' },
        state: 'done', after: 1, result: 'Saved tool reply' }] } }],
    ['file-history', { snapshot: { messages: [
      { ...question, attachments: [{ name: 'guide.pdf', type: 'application/pdf', size: 100 }] }, answer], tools: [] } }],
    ['skill-history', { snapshot: { messages: [question, answer], tools: [] }, localArtifactHistory: { artifacts: [
      { artifactId: 'skill-package', name: 'demo.skill', relative: 'demo.skill', at: sentAt + 10000, size: 100,
        pluginDraft: true, skillPackage: true, pluginIdentity: 'demo', pluginName: 'Demo', pluginValidation: { state: 'ready' } },
    ] } }],
    ['title-history', { snapshot: { messages: [{ ...question, text: 'Read the original record' }, answer], tools: [] } }],
  ]);
  const [, row, ordinary, ...detailRows] = await store.register([
    { ...common, id, title: 'Saved work form', workOnly: true, count: 0 },
    { ...common, id: chat, title: 'Requirement chat', count: 2 },
    { id: 'ordinary', adapterId: 'pi', title: 'Ordinary conversation', count: 4 },
    ...Array.from(archives, ([id, body]) => ({ id, adapterId: 'pi', title: id, count: body.snapshot.messages.length })),
  ]);
  for (const entry of detailRows) {
    if (entry.id === 'title-history') continue; // Only the authorized preview has this transcript.
    const data = { ...archives.get(entry.id), coverage: { complete: true } };
    assert.ok((await store.saveDeviceHistory(entry.id, data, { expectedRevision: entry.replicaRevision })).ok);
  }
  const messages = [{ role: 'user', text: 'Original request' }, { role: 'assistant', text: 'Original reply' }];
  const turnMetrics = [{ fromMessage: 0, toMessage: 1, elapsedMs: 17000 }];
  assert.ok((await store.saveDeviceHistory(chat, { snapshot: { messages, tools: [], turnMetrics }, coverage: { complete: true } },
    { expectedRevision: row.replicaRevision })).ok);
  // A transcript-only conversation uses its own message times. A later tool
  // preamble also has a timestamp but must never become a completed answer.
  assert.ok((await store.saveConversationTranscript(ordinary.id, [
    { role: 'user', text: 'Check my work', sentAt },
    { role: 'assistant', text: 'All done', done: true, completedAt: sentAt + 23000 },
    { role: 'user', text: 'Check again', sentAt: sentAt + 30000 },
    { role: 'assistant', text: 'Checking files', done: true, completedAt: sentAt + 36000, stopReason: 'toolUse' },
  ], { expectedRevision: ordinary.replicaRevision, expectedCatalogRevision: ordinary.revision, expectedTransferId: '' })).ok);
  const calls = [], actions = [], reads = [], previews = [], outputs = new Map();
  const unexpectedCalls = () => calls.filter(name => /^pi-session-(open|send|work-cards|save-work|reserve-work)/.test(name));
  let releaseEdit, pendingBadge, pendingDetails, titlePage, authorizations = 0;
  const handlers = new Map();
  const ipc = { handle(name, fn) { handlers.set(name, fn); } };
  const session = { archivedConversation: (_app, key) => store.get(key), history: async () => ({ ok: true, chats: [] }) };
  const dependencies = { app, BrowserWindow, ipcMain: ipc, session, sharedHistory: { store },
    identityOf: async () => { authorizations++; return current; } };
  const service = workCards.install(dependencies);
  require('../main/conversation/requirement-context').cachedIdentity = () => current;
  for (const key of [id, chat]) {
    const saved = await service.save(key, {
      id: 'saved-' + key, actionId: key === id ? 'work.automation.create' : 'work.requirement.create',
      prompt: 'Saved prompt ' + key, seed: { transcriptAnchor: { after: key === id ? -1 : 1 } },
      state: { phase: 'draft', ownerScope: 'creator-only', draft: { title: 'Title ' + key, note: 'Note ' + key } },
      files: [{ name: 'spec.txt', type: 'text/plain', lastModified: 1, data: Buffer.alloc(300 * 1024, 65).toString('base64') }],
    });
    assert.equal(saved.ok, true, saved.reason);
  }
  const selection = await service.saveDraftSelection(id, { revision: 0, selection: { adapterId: 'pi',
    modelName: 'form-model', modelLabel: 'Form model', modelProviderId: 'second', requestedAccessMode: 'readonly' } });
  assert.ok(selection.ok, selection.reason);
  // Share the large-attachment archive so both receipts also exercise its display prefix.
  const created = 1792700000000;
  const requirement = await service.save(chat, {
    id: 'requirement', actionId: 'work.requirement.create', prompt: '写一篇作文', seed: { transcriptAnchor: { after: -1 } },
    state: { phase: 'succeeded', draft: { note: '正文两百字', check: ['围绕冬天展开'], tags: ['作文', '写作'] },
      receipt: { id: 'private-task', title: '作文《冬天》', kind: 'other', priority: 'high', assigneeName: '小陈',
        createdAt: created, updatedAt: created + 60000, attachments: [{ id: 'private-file', filename: '参考.txt' }] } },
  });
  assert.ok(requirement.ok, requirement.reason);
  const automation = await service.save(chat, {
    id: 'automation', actionId: 'work.automation.create', prompt: '每天提醒', seed: { transcriptAnchor: { after: 0 } },
    state: { phase: 'succeeded', receipt: { id: 'private-schedule', title: '晨间提醒', every: 'daily',
      atHour: 9, atMinute: 15, timeZone: 'Asia/Shanghai', enabled: true } },
  });
  assert.ok(automation.ok, automation.reason);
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
      if (name === 'pi-session-runtimes') return { ok:true, runtimes:[require('../main/agent-runtime/runtime-catalog').runtime('pi')] };
      if (name === 'access-preferences-get') return { ok:true, mode:'standard', revision:1 };
      if (name === 'pi-session-open' && archives.has(args[0]?.chatId)) {
        previews.push(args[0]);
        const sessionId = args[0].chatId, ref = 'preview-' + sessionId;
        const titleOnly = sessionId === 'title-history';
        if (titleOnly && previews.filter(item => item.chatId === sessionId).length === 1)
          return { ok: false, code: 'HISTORY_PREVIEW_VERSION_CHANGED', retryable: true };
        const body = titleOnly ? archives.get(sessionId) : await store.deviceHistory(sessionId);
        if (sessionId === 'tool-history' && !args[0].previewOnly) {
          if (!args[0].modelName) return { ok: true, sessionId, ref: 'unavailable', localReplica: true,
            modelUnavailable: true, snapshot: { localReplica: true, execution: { readOnly: true } } };
          return { ok: true, sessionId, ref: 'owner-live', adapterId: 'pi',
            snapshot: { ...body.snapshot, status: 'idle', localReplica: false, execution: {}, adapterId: 'pi',
              modelSelection: { name: args[0].modelName, model: { id: args[0].modelName, label: 'DeepSeek V3' } } } };
        }
        outputs.set(ref, body.localArtifactHistory?.artifacts || []);
        if (sessionId === 'tool-history') await pendingDetails.promise;
        return { ok: true, sessionId, ref, localReplica: true, snapshot: { ...body.snapshot,
          ...(sessionId === 'tool-history' ? { modelSelection: { name: 'former', model: { id: 'former', label: 'Former' } } } : {}),
          status: 'idle', adapterId: 'pi', localReplica: true, execution: { readOnly: true, canContinueOnDevice: !titleOnly,
            ...(sessionId === 'tool-history' ? { ownerHistoryPreview: true, legacyAccess: true } : {}) } } };
      }
      if (name === 'pi-session-outputs' && outputs.has(args[0])) return { ok: true, artifacts: outputs.get(args[0]) };
      if (!use.has(name)) return name.startsWith('pi-first-send-') ? [] : { ok: false };
      if (name === 'pi-session-history' && args[0]?.source === 'account') return { ok: true, chats: [] };
      if (name === 'pi-session-read-local' && args[1]?.readLabels && args[0] === pendingBadge?.ref)
        return pendingBadge.promise;
      const reply = await handlers.get(name)(event, ...args);
      if (name === 'pi-session-read-local' && args[0] === 'title-history' && reply.snapshot) titlePage = reply.snapshot;
      if (name === 'pi-session-read-local' && args[0] === ordinary.id && pendingBadge) {
        pendingBadge.ref = reply.ref;
        reply.labelsPending = true;
      }
      if (name === 'pi-session-read-local' && args[0] === 'tool-history') reply.snapshot.previewAccessMode = 'full';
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
  async function openWorkspace() {
    win = new BrowserWindow({ show: false, width: 1280, height: 900,
      webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_request, done) => done({ cancel: true }));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadFile(path.join(client, 'desk.html'), { query: { panel: 'workspace', view: 'create' } });
    await until('document.querySelectorAll("#wsChats .ws-chat").length === ' + (3 + archives.size));
    assert.equal(await js('document.querySelector("#wsChats").checkVisibility({visibilityProperty:true})'), false);
  }
  await openWorkspace();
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
    // The timeline uses content-visibility:auto, so layout may precede visible text.
    await until(record + '?.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true})');
    const read = reads.at(-1);
    assert.equal(read.sessionId, key);
    assert.equal(read.snapshot.devicePage, true);
    assert.equal(!!read.snapshot.workOnly, key === id);
    assert.doesNotMatch(JSON.stringify(read), /creator-only|ownerScope|"data":|submission|form-model|requestedAccessMode/);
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
  const model = 'document.querySelector("#nchatModel button span")?.textContent';
  const permission = 'document.querySelector("#nchatModeName")?.textContent';
  await until(model + ' === "Form model" && ' + permission + ' === "只读"');
  assert.equal(reads.at(-1).workCards.draftSelection.modelProviderId, 'second');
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
  await until(model + ' !== "Form model" && ' + permission + ' !== "只读"');
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await until(form + '?.disabled === false');
  await js(form + '.click()');
  await until('document.querySelector(".nchat-work-record [role=status]:not([hidden])")?.textContent.includes("无权操作")');
  assert.equal(actions.length, 4);
  assert.equal(actions.at(-1).code, 'WORK_CARD_FORBIDDEN');
  assert.equal(await js('document.querySelectorAll("#cpCreate, #wazForm").length'), 0);

  const durations = () => js('Array.from(document.querySelectorAll("#nchatList .nturn-summary-values"), node => node.textContent.trim())');
  // Switch back, then reopen a fresh renderer against the same device archive.
  for (const reopen of [false, true]) {
    if (reopen) {
      win.destroy();
      await openWorkspace();
      await signIn('two');
    }
    const beforeRead = authorizations, previousActions = actions.length;
    pendingBadge = Promise.withResolvers();
    await js(`document.querySelector('[data-chat-id="${ordinary.id}"]').click()`);
    await until('document.querySelector("#nchatList")?.innerText.includes("Checking files")');
    assert.equal(await js(permission), '', 'Do not flash an unconfirmed permission while the badge is loading');
    assert.equal(await js('document.querySelector("#nchatMode").getAttribute("aria-busy")'), 'true');
    pendingBadge.resolve({ ok:true, labels:{ previewAccessMode:'readonly' } });
    await until(permission + ' === "只读"');
    pendingBadge = null;
    assert.deepEqual(await durations(), ['用时 23s']);
    assert.deepEqual(await js('Array.from(document.querySelectorAll("#nchatList .nmsg.ai[data-delivery-final]"), node => node.dataset.deliveryFinal)'),
      ['true', 'false']);
    assert.doesNotMatch(await js('document.querySelector("#nchatList").innerText'), /用时\s*未记录/);
    await js(`document.querySelector('[data-chat-id="${chat}"]').click()`);
    await until('!!document.querySelector("[data-work-card-slot=requirement]")?.childElementCount');
    assert.deepEqual(await durations(), ['用时 17s']);
    const read = reads.at(-1);
    assert.equal(read.sessionId, chat);
    assert.doesNotMatch(JSON.stringify(read), /private-(task|file|schedule)/);
    const projected = read.workCards.cards.find(item => item.id === 'requirement');
    assert.equal(projected.state.draft.note, '正文两百字');
    assert.deepEqual(projected.state.draft.check, ['围绕冬天展开']);
    assert.deepEqual(projected.state.draft.tags, ['作文', '写作']);
    assert.deepEqual(projected.files, [{ name: '参考.txt' }]);
    const result = 'document.querySelector("[data-work-card-slot=requirement]")';
    const card = result + '.querySelector(".wes-layer.is-complete.is-inline .cp-card.cp-ok")';
    assert.ok(await js(card + '?.checkVisibility({visibilityProperty:true})'), 'inline requirement receipt');
    assert.equal(await js('getComputedStyle(' + card + ').display'), 'grid');
    assert.match(await js(result + '.querySelector(".pui-turn-prompt-bubble").textContent'), /写一篇作文/);
    assert.equal(await js(card + '.querySelector(".cp-done-title").textContent'), '作文《冬天》');
    assert.match(await js(card + '.querySelector(".cp-receipt-meta").textContent'), /其它.*小陈.*高.*创建时间/);
    assert.equal(await js(card + '.querySelector(".cp-receipt-time").dateTime'), new Date(created).toISOString());
    assert.equal(await js(result + '.querySelectorAll(".nchat-work-saved").length'), 0);
    const schedule = 'document.querySelector("[data-work-card-slot=automation]")';
    assert.match(await js(schedule + '.querySelector(".pui-turn-prompt-bubble").textContent'), /每天提醒/);
    assert.match(await js(schedule + '.querySelector(".waz-saved").textContent'), /晨间提醒.*09:15/);
    assert.equal(await js(schedule + '.querySelectorAll(".nchat-work-saved").length'), 0);
    assert.equal(await js('document.querySelectorAll("#cpCreate,#wazForm,[data-waz-edit],[data-waz-pause]").length'), 0);
    assert.equal(authorizations, beforeRead);
    assert.equal(actions.length, previousActions);
    for (const [button, kind] of [[card + '.querySelector(".cp-acts button")', '需求'],
      [schedule + '.querySelector(".waz-saved button")', '自动化']]) {
      const beforeClick = authorizations, count = actions.length;
      const layout = () => js(`(() => {
        const button = ${button}, rect = button.getBoundingClientRect();
        const card = button.closest('.nchat-work-record').getBoundingClientRect();
        return [card.width, card.height, rect.x - card.x, rect.y - card.y, rect.width, rect.height];
      })()`);
      const before = await layout();
      await js(button + '.click()');
      await until(() => actions.length > count);
      assert.equal(actions.at(-1).code, 'WORK_CARD_FORBIDDEN');
      assert.ok(authorizations > beforeClick);
      await until(`document.querySelector('#deskToast.show[role=status]')?.textContent.includes('无权查看此${kind}')`);
      assert.equal(await js(button + '.disabled'), false);
      assert.deepEqual(await layout(), before, 'denied access leaves the receipt and its button in place');
    }
  }
  assert.deepEqual(unexpectedCalls(), []);
  assert.deepEqual(await receipt(), original);
  // The previous visit's label may be stale even for the very same chat.
  pendingBadge = Promise.withResolvers();
  await js(`document.querySelector('[data-chat-id="${ordinary.id}"]').click()`);
  await until('document.querySelector("#nchatList")?.innerText.includes("Checking files")');
  assert.equal(await js(permission), '');
  assert.equal(await js('document.querySelector("#nchatMode").getAttribute("aria-busy")'), 'true');
  pendingBadge.resolve({ ok:true, labels:{ previewAccessMode:'standard' } });
  await until(permission + ' === "默认权限"');
  pendingBadge = null;
  pendingDetails = Promise.withResolvers();
  await js(`(() => {
    window.manualDetails = [];
    window.detailObserver = new MutationObserver(changes => {
      for (const change of changes) for (const node of change.addedNodes) {
        if (node.matches?.('[data-device-details]') || node.querySelector?.('[data-device-details]'))
          manualDetails.push(node.textContent);
      }
    });
    detailObserver.observe(document.body, {childList:true, subtree:true});
  })()`);
  // Selecting the chat is the only user gesture. Completed tool details stay folded by default.
  for (const [key, selector] of [
    ['tool-history', '.ntool'],
    ['file-history', '.nuser-att[title="guide.pdf"]'],
    ['skill-history', '[data-skill-package="true"] [data-install-plugin-draft="skill-package"]'],
  ]) {
    await js(`document.querySelector('[data-chat-id="${key}"]').click()`);
    if (key === 'tool-history') {
      await until(() => previews.some(item => item.chatId === key));
      assert.equal(await js(permission), '', 'An unverified device label must not flash before the authorized details');
      assert.equal(await js('document.querySelector("#nchatMode").getAttribute("aria-busy")'), 'true');
      pendingDetails.resolve();
      await until(permission + ' === "旧版权限"');
      assert.equal(await js('document.querySelector("#nchatMode").getAttribute("aria-busy")'), 'false');
    }
    const node = 'document.querySelector(' + JSON.stringify('#nchatList ' + selector) + ')';
    await until(node + (key === 'tool-history' ? '?.textContent.includes("SKILL.md")' : '?.checkVisibility({visibilityProperty:true})'));
    assert.equal(await js('document.querySelectorAll("#nchatList [data-device-details]").length'), 0);
    assert.equal(await js('document.querySelector("#nchatList").innerText.includes("Check completed")'), true);
  }
  await js(`document.querySelector('[data-chat-id="title-history"]').click()`);
  await until('document.querySelector("#nchatList").innerText.includes("Read the original record")');
  assert.equal(titlePage.historyRecovery?.bodyMissing, true);
  assert.equal(titlePage.execution.readOnly, true);
  assert.notEqual(titlePage.execution.canContinueOnDevice, true);
  assert.deepEqual(await js('detailObserver.disconnect(); manualDetails'), []);
  const expectedPreviews = [...archives.keys(), 'title-history'].map(chatId => ({ chatId, historyIntent: 'view', previewOnly: true }));
  assert.deepEqual(previews, expectedPreviews);
  assert.deepEqual(unexpectedCalls(), Array(expectedPreviews.length).fill('pi-session-open'));
  // Follow an authorized receipt to its live details without changing the chat
  // or converting the saved timeline row into a creation or management form.
  await signIn('one');
  await js(`window.scheduleReads=0; window.scheduleWrites=0;
    Object.assign(SoduWorkAPI, {
      listSchedules:async()=>{scheduleReads++;return [{id:'private-schedule',title:'当前晨间提醒',note:'<em>阅读日报</em>',
        sourceRequirement:{title:'<b>日报</b>'},
        assigneeId:'local:pi',timeZone:'Asia/Shanghai',every:'daily',atHour:9,atMinute:45,enabled:true,isOriginDevice:false}]},
      createSchedule:()=>{scheduleWrites++},updateSchedule:()=>{scheduleWrites++},preflightSchedule:()=>{scheduleWrites++}
    });
    document.querySelector('[data-chat-id="${chat}"]').click()`);
  const trigger = 'document.querySelector("[data-work-card-slot=automation] [data-waz-open]")';
  await until(trigger + '?.isConnected');
  async function viewReceipt() {
    releaseEdit = null;
    await js(trigger + '.click()');
    await until(() => !!releaseEdit);
    assert.equal(actions.at(-1).card.id, 'automation');
    releaseEdit();
    await until('!!document.querySelector(".waz-detail:modal")');
  }
  assert.equal(await js('scheduleReads'), 0);
  await viewReceipt();
  await until('document.querySelector(".waz-detail h3")?.textContent === "当前晨间提醒"');
  assert.match(await js('document.querySelector(".waz-detail").textContent'), /09:45.*在其他设备执行.*<em>阅读日报<\/em>/s);
  assert.equal(await js('!!document.querySelector(".waz-detail em,#wazForm,#schPanel.show,[data-waz-edit]")'), false);
  assert.equal(await js('document.querySelector(".waz-detail dd:last-child").textContent'), '<b>日报</b>');
  assert.equal(await js('document.querySelector(".waz-detail dd:last-child").childElementCount'), 0);
  assert.equal(await js('WorkspaceHost.view'), 'create');
  assert.equal(await js('document.querySelector(".ws-chat.is-active")?.dataset.chatId'), chat);
  await js('document.querySelector(".waz-detail .sch-editor-close").click()');
  await until('!document.querySelector(".waz-detail")');
  await js('SoduWorkAPI.listSchedules=async()=>[];void 0');
  await viewReceipt();
  await until('document.querySelector(".waz-detail")?.textContent.includes("已移除或当前账号无权访问")');
  await js('document.querySelector(".waz-detail").click()');
  await until('!document.querySelector(".waz-detail")');
  await js('SoduWorkAPI.listSchedules=()=>new Promise(resolve=>{window.finishSchedules=resolve});void 0');
  await viewReceipt();
  await js('window.firstResponse=finishSchedules;document.querySelector(".waz-detail").close()');
  await until('!document.querySelector(".waz-detail")');
  assert.equal(await js(trigger + '.disabled'), false);
  await viewReceipt();
  await js('firstResponse([{id:"private-schedule",title:"stale"}])');
  assert.equal(await js('!!document.querySelector(".waz-detail h3")'), false);
  await signIn('two');
  await js('finishSchedules([{id:"private-schedule",title:"stale"}])');
  await until('!document.querySelector(".waz-detail")');
  assert.equal(await js('scheduleWrites'), 0);
  assert.equal(await js(trigger + '?.isConnected'), true);
  assert.deepEqual(unexpectedCalls(), Array(expectedPreviews.length).fill('pi-session-open'));
  assert.deepEqual(await receipt(), original);
  // Keep the badge IPC pending across a user choice, a navigation and a new
  // renderer. Sample every animation frame, including the first visible one.
  const badge = { ok:true, labels:{ previewAccessMode:'standard',
    modelSelection:{ name:'glm-5', model:{ id:'glm-5', label:'GLM 5' } } } };
  const openOrdinary = 'document.querySelector(\'[data-chat-id="ordinary"]\').click()';
  const catalog = `SoduWorkAPI.myModels = async () => ({ usable:[
    { name:'glm-5', label:'GLM 5' }, { name:'deepseek-chat', label:'DeepSeek V3' }
  ] }); void 0`;
  await js(catalog);
  pendingBadge = Promise.withResolvers();
  await js(openOrdinary);
  await until(() => !!pendingBadge.ref);
  pendingBadge.resolve(badge);
  await until(model + ' === "GLM 5" && ' + permission + ' === "默认权限"');
  for (const selector of ['#nchatModel .nmodel-button', '[data-model-name="deepseek-chat"]',
    '#nchatMode', '[data-access-mode="readonly"]']) {
    const node = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await until(node + '?.matches(":enabled")');
    await js(node + '.click()');
  }
  const chosen = model + ' === "DeepSeek V3" && ' + permission + ' === "只读"';
  await until(chosen);
  pendingBadge = null;
  for (const restart of [false, true]) {
    if (restart) {
      win.destroy();
      await openWorkspace();
      await signIn('two');
      await js(catalog);
    }
    await js(`document.querySelector('[data-chat-id="${chat}"]').click()`);
    await until('!!document.querySelector("[data-work-card-slot=requirement]")?.childElementCount');
    pendingBadge = Promise.withResolvers();
    await js(`(() => {
      window.framesSeen = [];
      function sample() {
        const button = document.querySelector('#nchatModel .nmodel-button');
        if (button?.checkVisibility() && document.querySelector('.ws-chat.is-active')?.dataset.chatId === 'ordinary')
          framesSeen.push([${model}, ${permission}]);
        window.nextSample = requestAnimationFrame(sample);
      }
      ${openOrdinary};
      window.nextSample = requestAnimationFrame(sample);
    })()`);
    await until(() => !!pendingBadge.ref);
    await until('framesSeen.length >= 2 && ' + chosen);
    pendingBadge.resolve(badge);
    await until('framesSeen.length >= 6');
    const seen = await js('cancelAnimationFrame(nextSample); framesSeen');
    assert.deepEqual([...new Set(seen.map(row => row.join('/')))], ['DeepSeek V3/只读']);
    pendingBadge = null;
  }
  await signIn('one');
  pendingBadge = Promise.withResolvers();
  await js(`document.querySelector('[data-chat-id="${chat}"]').click()`);
  await until('!!document.querySelector("[data-work-card-slot=requirement]")?.childElementCount');
  await js(openOrdinary);
  await until(() => !!pendingBadge.ref);
  pendingBadge.resolve(badge);
  await until(model + ' === "GLM 5" && ' + permission + ' === "默认权限"');
  pendingBadge = null;
  // A protected session may need a new model before its native runtime can
  // start. Picking one may reopen it, but must never submit the user's text.
  await js(`document.querySelector('[data-chat-id="tool-history"]').click()`);
  await until(permission + ' === "旧版权限" && ' + model + ' === "Former"');
  await js(`const draft = document.querySelector('#nchatInput'); draft.value = 'Unsent text';
    draft.dispatchEvent(new Event('input', { bubbles:true }));
    document.querySelector('#nchatModel .nmodel-button').click()`);
  const replacement = `document.querySelector('[data-model-name="deepseek-chat"]')`;
  await until(replacement + '?.matches(":enabled") && ' + model + ' === "模型不存在"');
  assert.equal(await js('document.querySelector("#nchatSend").disabled'), true);
  await js(replacement + '.click()');
  await until(model + ' === "DeepSeek V3"');
  assert.deepEqual(previews.at(-1), { chatId:'tool-history', historyIntent:'view', ownerModelRef:'preview-tool-history',
    modelName:'deepseek-chat', modelProviderId:'' });
  assert.equal(await js('document.querySelector("#nchatInput").value'), 'Unsent text');
  assert.deepEqual(calls.filter(name => /^pi-session-(send|select-model|set-access)/.test(name)), []);
  console.log('PASS passive history, automatic tool, file, skill and title-only previews, read-only retries and denied edits without mutations');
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
