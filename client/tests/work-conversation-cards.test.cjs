'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const sessions = require('../main/pi-session/session');
const memories = require('../main/conversation/session-memory');
const { scope } = require('../main/platform-connections/runtime.cjs');

function identity(uid = 'account-a', clientId = 'device-a', hub = 'https://fixture.invalid') {
  const now = Math.floor(Date.now() / 1000);
  return { hub, clientId,
    session: Buffer.from(JSON.stringify({ typ: 'device', uid, cid: clientId, iat: now - 10, exp: now + 3600 })).toString('base64url') + '.' + 'a'.repeat(64) };
}
const card = (patch = {}) => ({ id: 'draft-1', actionId: 'work.requirement.create', prompt: '记录完整需求',
  seed: { instruction: '记录完整需求' }, state: { note: '完整原文末尾', checklist: ['真实验收'] },
  files: [{ name: '原材料.txt', type: 'text/plain', lastModified: 12, data: Buffer.from('原材料完整末尾').toString('base64') }], closed: false, ...patch });

async function fixture(t, options = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'soduwork-work-cards-'));
  const beforeCleanup = [];
  t.after(async () => {
    try {
      for (const close of beforeCleanup.splice(0).reverse()) await close();
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  const app = { getPath: () => root }, live = new Map();
  let current = identity(), imported = 0;
  const native = await import(pathToFileURL(path.resolve(__dirname, '../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js')).href);
  const module = require('../main/conversation/work-conversation-cards');
  const dependencies = { app, identityOf: async () => current,
    session: { findBySessionId: id => live.get(id), archivedConversation: async (_app, id) => (await sessions.historyEntry(app, id)).entry || null },
    newCwd: () => { const cwd = path.join(root, 'workspace'); fs.mkdirSync(cwd, { recursive: true }); return cwd; },
    loadStorageSdk: async () => { imported++; return native; }, ...options };
  const store = module.create(dependencies);
  return { root, app, store, module, dependencies, native, live, current: () => current,
    beforeCleanup: close => beforeCleanup.push(close),
    changeIdentity: value => { current = value; }, imported: () => imported };
}

test('device work-card history is an inert display projection even with a submission, a legacy action and a damaged selection', async t => {
  const f = await fixture(t);
  const row = {id:'local-form', workOnly:true, localReplica:true, count:0};
  const file = f.module.location(f.app, row.id);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const raw = JSON.stringify({ version:1, sessionId:row.id, owner:'private-owner', draftSelection:{ token:'private-token' },
    cards:[card({revision:2, seed:{bindingContext:{taskId:'private-task'}, transcriptAnchor:{after:0,messageKey:'private-key'}},
      state:{phase:'submitting', ownerScope:'private-user', submission:{token:'private-submission'}, error:'失败 Bearer private-source',
        draft:{title:'已保存标题', note:'原文', who:{name:'成员', id:'private-assignee'}, check:['检查项'], pluginInputs:{key:'private-key'}},
        receipt:{id:'private-id', attachments:[{filename:'清单.pdf', url:'private-url'}]}}}),
      card({id:'automation',actionId:'work.automation.create',state:{phase:'draft',proposal:{title:'提醒',every:'daily',atHour:0,runnerId:'private-runner'}}}),
      card({id:'former',actionId:'work.agent.install',state:{phase:'submitted',token:'private-retired'}})] });
  await fsp.writeFile(file, raw);
  const before = (await fsp.stat(file)).mtimeMs;
  t.mock.method(require('../main/conversation/history-access'), 'actor', () => assert.fail('must not authorize a read'));
  t.mock.method(require('../main/device-auth'), 'profiles', () => assert.fail('must not select an identity'));
  const history = await f.module.readLocalHistory(f.app, row);
  assert.equal(history.workOnly, true);
  assert.equal(history.cards.length, 3);
  assert.deepEqual(history.cards[0].state.draft, {title:'已保存标题',note:'原文',who:'成员',check:['检查项']});
  assert.deepEqual(history.cards[0].seed, {transcriptAnchor:{after:0}});
  assert.equal(history.cards[0].state.phase, 'submitting');
  assert.match(history.cards[0].state.error,/凭据已隐藏/);
  assert.deepEqual(history.cards[0].files, [{name:'原材料.txt'},{name:'清单.pdf'}]);
  assert.deepEqual(history.cards[1].state.proposal, {title:'提醒',every:'daily',atHour:0});
  assert.doesNotMatch(JSON.stringify(history), /private-|ownerScope|submission|"data"|"token"|draftSelection/);
  f.changeIdentity(null);
  assert.deepEqual(await f.module.readLocalHistory(f.app, row), history);
  for (const started of [{count:1}, {nativeSessionStarted:true}, {localHistoryMessageCount:1}])
    assert.equal((await f.module.readLocalHistory(f.app, {...row, ...started})).workOnly, false);
  for (const key of ['deleted','cached','remoteProjection','accountProjection','cloud','source','sourceClientId','deviceTransferId','importedHistory'])
    assert.deepEqual((await f.module.readLocalHistory(f.app, {...row, [key]:true})).cards, []);
  assert.equal((await fsp.stat(file)).mtimeMs, before);
  assert.equal(await fsp.readFile(file,'utf8'), raw);
  assert.equal(f.imported(), 0);
});

test('display history retains only the confirmed requirement creation time across repeated projection', () => {
  const { project } = require('../main/conversation/work-card-history.cjs');
  const createdAt = '2026-11-11T08:30:00+08:00';
  const projectReceipt = value => project(card({createdAt: 1, updatedAt: 2,
    state: {phase:'succeeded', receipt:{createdAt:value, updatedAt:3, id:'private-id', title:'已确认'}}}));
  const display = projectReceipt(createdAt);
  assert.deepEqual(display.state.receipt, {title:'已确认', createdAt: Date.parse(createdAt)});
  assert.deepEqual(project(display), display);
  for (const missing of [undefined, 'private-source', {token:'private-source'}, -1])
    assert.deepEqual(projectReceipt(missing).state.receipt, {title:'已确认'});
});

test('a work card opens from a bounded header, but editing checks the current account, canonical id and revision', async t => {
  const f = await fixture(t);
  const shared = require('../main/conversation/shared-history.cjs').create({
    app:f.app, session:f.dependencies.session, identityOf:f.current,
  });
  f.beforeCleanup(() => shared.close());
  const api = f.module.create({...f.dependencies, sharedHistory:shared});
  const {sessionId:id} = await api.reserve({title:'仅有表单'});
  const saved = await api.save(id, card({files:[{...card().files[0],data:Buffer.alloc(300*1024).toString('base64')}]}));
  assert.equal(saved.ok, true, saved.reason);
  const row = await shared.store.get(id), file = f.module.location(f.app, id);
  const before = await fsp.readFile(file, 'utf8');
  assert.ok(JSON.parse(before).display);
  assert.equal(f.module.protection(f.app, id).hasRequirement, true);
  const reads = t.mock.method(require('../main/conversation/metadata-snapshot.cjs'), 'readAsync');
  f.changeIdentity(identity('account-b'));
  const history = await f.module.readLocalHistory(f.app, row);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal((await reads.mock.calls[0].result).bytes.length, 256 * 1024);
  assert.deepEqual(history.cards, [saved.display]);
  assert.ok(JSON.stringify(history).length < 2048);
  const open = () => api.edit(id, saved.card.id, saved.card.revision);
  for (const current of [identity('account-b'), identity('account-a','device-a','https://another.invalid'), null]) {
    f.changeIdentity(current);
    const denied = await open();
    assert.equal(denied.code, 'WORK_CARD_FORBIDDEN', denied.reason);
    assert.match(denied.reason, /无权操作/);
    assert.equal(denied.card, undefined);
    assert.equal((await api.save(id, card())).code, 'WORK_CARD_FORBIDDEN');
    assert.equal((await api.saveDraftSelection(id,{selection:{},revision:0})).code, 'WORK_CARD_FORBIDDEN');
  }
  assert.equal(await fsp.readFile(file, 'utf8'), before);
  f.changeIdentity(identity());
  assert.equal((await api.edit(id, saved.card.id, 0)).ok, false);
  assert.equal((await api.edit(id + '-unknown', saved.card.id, saved.card.revision)).ok, false);
  const allowed = await open();
  assert.equal(allowed.ok, true, allowed.reason);
  assert.deepEqual(allowed.card, saved.card);
  const offline = f.module.create({...f.dependencies, sharedHistory:shared, identityOf:async () => { throw Error('网络不可用'); }});
  assert.deepEqual(await offline.edit(id, saved.card.id, saved.card.revision), {ok:false, reason:'网络不可用'});
  const switchOnRead = f.module.create({...f.dependencies, sharedHistory:{store:{get:async () => {
    f.changeIdentity(identity('account-b')); return row;
  }}}});
  const stale = await switchOnRead.edit(id, saved.card.id, saved.card.revision);
  assert.equal(stale.ok, false);
  assert.equal(stale.card, undefined);
  f.changeIdentity(identity());
  let readsOfRow = 0;
  const removed = f.module.create({...f.dependencies,sharedHistory:{store:{get:async()=>++readsOfRow===1 ? row : {...row,deleted:true}}}});
  assert.equal((await removed.edit(id,saved.card.id,saved.card.revision)).ok,false);
});

test('unreadable work cards do not disclose paths or turn missing ordinary history into an error', async t => {
  const f = await fixture(t);
  const row = {id:'local-form',workOnly:true,localReplica:true}, file = f.module.location(f.app, row.id);
  assert.equal((await f.module.readLocalHistory(f.app,{...row,workOnly:false})).warning, undefined);
  await fsp.mkdir(path.dirname(file), {recursive:true});
  const data = id => JSON.stringify({version:1,sessionId:id,cards:[card()]});
  for (const text of ['{broken',data('another-id')]) {
    await fsp.writeFile(file, text);
    const result = await f.module.readLocalHistory(f.app, row);
    assert.deepEqual(result.cards, []);
    assert.match(result.warning, /无法读取/);
    assert.equal(result.warning.includes(f.root), false);
  }
  await fsp.writeFile(file, data(row.id));
  await fsp.link(file, file + '.link');
  assert.deepEqual((await f.module.readLocalHistory(f.app, row)).cards, []);
});

test('the desktop reader reopens a real, saved automation form after logout without a native runtime or profile lookup', async t => {
  const f=await fixture(t);
  const shared=require('../main/conversation/shared-history.cjs').create({
    app:f.app, session:f.dependencies.session, identityOf:f.current,
  });
  f.beforeCleanup(() => shared.close());
  const api=f.module.create({...f.dependencies,sharedHistory:shared});
  const {sessionId:id}=await api.reserve({title:'提醒',draftSelection:{adapterId:'pi',modelName:'private-model'}});
  const saved=await api.save(id,card({actionId:'work.automation.create',
    seed:{source:'web-app',runnerId:'private-runner'},state:{phase:'succeeded',createdId:'private-id',
      proposal:{every:'daily',atHour:9},receipt:{title:'提醒',enabled:true,id:'private-id'}}}));
  assert.equal(saved.ok,true,saved.reason);
  f.changeIdentity(null);
  const unexpected=t.mock.fn(()=>{throw Error('unexpected auth or native lookup');});
  t.mock.method(require('../main/conversation/history-access'),'actor',unexpected);
  const reader=require('../main/conversation/desktop-history-reader.cjs').create({
    app:f.app,session:{},store:shared.store,trusted:()=>true,native:{read:unexpected},
  });
  const opened=await reader.request({sender:{}},id);
  assert.equal(opened.ok,true,opened.reason);
  assert.equal(opened.ref,'');
  assert.equal(opened.snapshot.workOnly,true);
  assert.deepEqual(opened.workCards.cards,[saved.display]);
  assert.doesNotMatch(JSON.stringify(opened),/private-|draftSelection|ownerScope/);
  assert.equal(unexpected.mock.callCount(),0);
});

test('only a form owner recovers the draft model and requested permission, with no reusable grant', async t => {
  const f = await fixture(t);
  const shared = require('../main/conversation/shared-history.cjs').create({
    app:f.app, session:f.dependencies.session, identityOf:f.current,
  });
  f.beforeCleanup(() => shared.close());
  const api = f.module.create({...f.dependencies, sharedHistory:shared});
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', f.current);
  const reader = require('../main/conversation/desktop-history-reader.cjs').create({
    app:f.app, session:f.dependencies.session, store:shared.store, trusted:()=>true,
  });
  const owner = f.current();
  for (const actionId of ['work.automation.create', 'work.requirement.create']) {
    const selection = draftSelection({adapterId:'pi', modelProviderId:'private-provider', requestedAccessMode:'full'});
    const made = await api.reserve({title:'Work form', draftSelection:selection});
    assert.ok(made.ok, made.reason);
    const saved = await api.save(made.sessionId, card({actionId}));
    assert.ok(saved.ok, saved.reason);
    const read = () => reader.request({sender:{}}, made.sessionId);
    const opened = await read();
    assert.ok(opened.ok, opened.reason);
    assert.equal(opened.ref, '');
    assert.deepEqual(opened.workCards.draftSelection, selection);
    assert.equal(opened.workCards.draftSelectionRevision, 1);
    assert.doesNotMatch(JSON.stringify(opened), /accessPolicy|accessConsentId|accessDraftId|ownerScope/);
    const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
    const opening = require('../main/conversation/work-conversation-opening');
    const options = { chatId:made.sessionId, adapterId:'pi', accessMode:opened.workCards.draftSelection.requestedAccessMode };
    const work = opening.prepare(f.app, options, row, owner, true, sessions);
    const confirm = t.mock.fn(async () => false);
    const result = await opening.applyPolicy({ app:f.app, event:{sender:{}}, options, resume:row, work, cwd:row.cwd,
      BrowserWindow:{fromWebContents:()=>null}, confirmFullAccess:confirm });
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(result.ok, false);
    assert.equal(options.accessPolicy, undefined);
    f.changeIdentity(identity('other'));
    const other = await read();
    assert.equal(other.workCards.cards.length, 1);
    assert.doesNotMatch(JSON.stringify(other), /chosen-model|private-provider|draftSelection|requestedAccessMode/);
    f.changeIdentity(owner);
  }
});

test('a conversation reopens without replaying retired cards and preserves their archive when other cards change', async t => {
  const f = await fixture(t);
  const made = await f.store.reserve({title:'Earlier Pi conversation', draftSelection:{adapterId:'pi'}});
  const id = made.sessionId;
  const file = f.module.location(f.app, id);
  const stored = JSON.parse(await fsp.readFile(file, 'utf8'));
  const earlier = {id:'work.agent.install', actionId:'work.agent.install', revision:2, createdAt:10, updatedAt:11,
    prompt:'Install my agent', targetConnection:'older-device', files:[], seed:{key:'example', runnerId:'former-host'},
    state:{phase:'submitted', progress:{state:'done', completedAction:'probe', ok:true}}, closed:false};
  stored.cards.push(earlier);
  await fsp.writeFile(file, JSON.stringify(stored));
  const restored = await f.store.read(id);
  assert.equal(restored.ok, true, restored.reason);
  assert.deepEqual(restored.cards, []);
  assert.equal(restored.draftSelection.adapterId, 'pi');
  assert.equal((await f.store.save(id, earlier)).ok, false);
  assert.equal((await f.store.save(id, card({id:earlier.id, revision:2}))).ok, false);
  assert.equal((await f.store.save(id, card())).ok, true);
  assert.deepEqual(JSON.parse(await fsp.readFile(file, 'utf8')).cards[0], earlier);
});

test('creation lookup uses owned durable receipts and ignores deleted or unrelated archives', async t => {
  const f=await fixture(t), made=await f.store.reserve({title:'Origin'});
  await f.store.save(made.sessionId,card({state:{phase:'succeeded',receipt:{id:'task',title:'Task'}},files:[]}));
  assert.deepEqual(await f.store.findTaskCreation('task'),{ok:true,sessionId:made.sessionId});
  assert.deepEqual(await f.store.findTaskCreation('other'),{ok:true,sessionId:''});
  f.changeIdentity(identity('account-b'));
  assert.deepEqual(await f.store.findTaskCreation('task'),{ok:true,sessionId:''});
  f.changeIdentity(identity());
  const archive=(await sessions.historyEntry(f.app,made.sessionId)).entry;
  await fsp.unlink(archive.path);
  assert.deepEqual(await f.store.findTaskCreation('task'),{ok:true,sessionId:''});
});

test('saving only a requirement card publishes its native conversation in ordinary local history', async t => {
  const f = await fixture(t);
  const shared = require('../main/conversation/shared-history.cjs').create({
    app: f.app, session: f.dependencies.session, identityOf: f.current,
  });
  try {
    const controller = f.module.create({ ...f.dependencies, sharedHistory: shared });
    assert.deepEqual((await shared.page({})).chats, []);
    const made = await controller.reserve({ title: 'Card-only requirement' });
    assert.equal(made.ok, true, made.reason);
    const saved = await controller.save(made.sessionId, card({
      state: { phase: 'succeeded', receipt: { id: 'task' } }, files: [],
    }));
    assert.equal(saved.ok, true, saved.reason);
    assert.equal((await controller.read(made.sessionId)).cards[0].state.phase, 'succeeded');
    const page = await shared.page({});
    assert.deepEqual(page.chats.map(row => row.id), [made.sessionId]);
    assert.equal(page.chats[0].workOnly, true);
    assert.equal(page.chats[0].count, 0);
    f.changeIdentity(identity('account-b'));
    assert.deepEqual((await shared.page({})).chats.map(row => row.id), [made.sessionId]);
    t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', f.current);
    const sharedCards = await controller.read(made.sessionId, require('../main/conversation/history-access').actor(f.app));
    assert.equal(sharedCards.sharedOnDevice, true, sharedCards.reason);
    assert.equal(sharedCards.sameHub, true, 'A local form without a catalog creator recovers its verified Hub');
    assert.equal(sharedCards.cards[0].state.receipt.id, 'task');
    assert.equal((await controller.save(made.sessionId, saved.card)).ok, false);
  } finally { await shared.close(); }
});

test('an older card retries a missing index write without losing its revision or undoing a later archive or deletion', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: 'Legacy card' });
  const legacy = await f.store.save(made.sessionId, card());
  assert.equal(legacy.ok, true, legacy.reason);
  const shared = require('../main/conversation/shared-history.cjs').create({
    app: f.app, session: f.dependencies.session, identityOf: f.current,
  });
  try {
    const controller = f.module.create({ ...f.dependencies, sharedHistory: shared });
    t.mock.method(shared, 'register', async () => { throw Error('temporary index failure'); }, { times: 1 });
    const next = { ...legacy.card, state: { phase: 'succeeded', receipt: { id: 'task' } } };
    const failed = await controller.save(made.sessionId, next);
    assert.equal(failed.ok, false);
    assert.match(failed.reason, /temporary index failure/);
    assert.deepEqual((await controller.read(made.sessionId)).cards, [legacy.card]);
    const saved = await controller.save(made.sessionId, next);
    assert.equal(saved.ok, true, saved.reason);
    assert.deepEqual((await shared.page({})).chats.map(row => row.id), [made.sessionId]);

    await shared.store.lifecycle(made.sessionId, 'archive');
    const archived = await shared.store.get(made.sessionId);
    const edited = await controller.save(made.sessionId, { ...saved.card, closed: true });
    assert.equal(edited.ok, true, edited.reason);
    assert.deepEqual(await shared.store.get(made.sessionId), archived);
    assert.deepEqual((await shared.page({})).chats, []);
    await shared.store.lifecycle(made.sessionId, 'delete');
    assert.equal((await controller.save(made.sessionId, edited.card)).ok, false);
    assert.equal((await shared.store.get(made.sessionId)).deleted, true);
  } finally { await shared.close(); }
});

test('work cards use the logical size when reopening a form or looking up its task receipt', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: 'Managed work card' });
  const saved = await f.store.save(made.sessionId, card({ state: { phase: 'succeeded', receipt: { id: 'task' } } }));
  assert.equal(saved.ok, true, saved.reason);
  const target = f.module.location(f.app, made.sessionId), limit = f.module.MAX_STORE_BYTES;
  const lstat = fsp.lstat;
  t.mock.method(fsp, 'lstat', async (file, options) => {
    const stat = await lstat(file, options);
    if (file === target) stat.size = options?.bigint ? BigInt(limit + 1) : limit + 1;
    return stat;
  });
  const reopened = await f.store.read(made.sessionId);
  assert.equal(reopened.ok, true, reopened.reason);
  assert.deepEqual(reopened.cards[0], saved.card);
  assert.deepEqual(await f.store.findTaskCreation('task'), { ok: true, sessionId: made.sessionId });
  f.changeIdentity(identity('account-b'));
  assert.deepEqual(await f.store.findTaskCreation('task'), { ok: true, sessionId: '' });
});

test('a work card that disappears during lookup does not reopen as an empty form', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: 'Changing work card' });
  const saved = await f.store.save(made.sessionId, card());
  assert.equal(saved.ok, true, saved.reason);
  const target = f.module.location(f.app, made.sessionId), lstat = fsp.lstat;
  t.mock.method(fsp, 'lstat', async (file, options) => {
    const stat = await lstat(file, options);
    if (file === target) await fsp.rename(target, target + '.moved');
    return stat;
  });
  assert.equal((await f.store.read(made.sessionId)).ok, false);
});

test('draft selection restores the complete encoded local model reference', async t => {
  const f = await fixture(t);
  const modelName = require('../main/local-model-store.cjs').ref('p'.repeat(48), '模'.repeat(160));
  const made = await f.store.reserve({ title: 'Local model draft', draftSelection: { adapterId: 'pi', modelName } });
  assert.equal(made.ok, true, made.reason);
  assert.equal(made.draftSelection.modelName, modelName);
  const restored = await f.module.create(f.dependencies).read(made.sessionId);
  assert.equal(restored.draftSelection.modelName, modelName);
});

test('automation draft presence and reopened history retain the chosen runtime without claiming execution', async t => {
  const events = [], f = await fixture(t, { notify: event => events.push(event) });
  const made = await f.store.reserve({ title: '8分钟后提醒我', draftSelection: { adapterId: 'qwen' } });
  assert.equal(made.ok, true, made.reason);
  assert.equal(made.presence.draftAdapterId, 'qwen');
  assert.deepEqual(made.presence.usedHarnesses, []);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'work-conversation-created');
  const saved = await f.store.save(made.sessionId, card({ actionId: 'work.automation.create' }));
  assert.equal(saved.ok, true, saved.reason);
  assert.equal(events.at(-1).presence.draftAdapterId, 'qwen');
  const history = async () => f.module.visibleHistory(f.app, (await sessions.history(f.app)).chats, f.current());
  assert.equal((await history())[0].draftAdapterId, 'qwen');
  for (const [revision, adapterId] of [[1, 'codex-harness'], [2, 'dsh'], [3, 'pi']]) {
    const changed = await f.store.saveDraftSelection(made.sessionId, { selection: { adapterId }, revision });
    assert.equal(changed.ok, true, changed.reason);
    assert.equal(events.at(-1).kind, 'work-draft-selection-saved');
    assert.equal(events.at(-1).presence.draftAdapterId, adapterId);
    assert.deepEqual(events.at(-1).presence.usedHarnesses, []);
    assert.equal((await history())[0].draftAdapterId, adapterId);
    const reopened = await f.module.create(f.dependencies).read(made.sessionId);
    assert.equal(reopened.presence.draftAdapterId, adapterId);
  }
  const before = events.length;
  assert.equal((await f.store.saveDraftSelection(made.sessionId, { selection: { adapterId: 'qwen' }, revision: 1 })).ok, false);
  assert.equal(events.length, before, 'A rejected stale write cannot publish a selection');
  f.changeIdentity(identity('other'));
  assert.deepEqual(await history(), []);
  f.changeIdentity(identity());
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  f.native.SessionManager.open(entry.path).appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
  assert.equal((await history())[0].draftAdapterId, '');
  assert.equal((await f.store.read(made.sessionId)).presence.draftAdapterId, '');
});

test('legacy work archives without a saved selection do not inherit the Pi storage format as their chosen runtime', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '旧自动化' });
  assert.equal(made.presence.draftAdapterId, '');
  await f.store.save(made.sessionId, card({ seed: { adapterId: 'qwen' } }));
  const rows = f.module.visibleHistory(f.app, (await sessions.history(f.app)).chats, f.current());
  assert.equal(rows[0].draftAdapterId, '');
});

test('仅表单会话写入真实 Pi 存档、列入历史并可由 SDK 恢复，无模型消息', async t => {
  const f = await fixture(t);
  const created = await f.store.reserve({ title: '【需求】修复导出' });
  assert.equal(created.ok, true, created.reason);
  assert.equal(created.workOnly, true);
  assert.equal(created.presence.id, created.sessionId);
  assert.equal(f.imported(), 1);
  const history = await sessions.history(f.app, 50);
  const row = history.chats.find(item => item.id === created.sessionId);
  assert.ok(row, '真实历史必须包括尚未启动 Agent 的工作表单');
  assert.equal(row.title, '【需求】修复导出');
  assert.equal(row.workOnly, true);
  const manager = f.native.SessionManager.open(row.path);
  assert.equal(manager.getSessionId(), created.sessionId);
  assert.deepEqual(manager.buildSessionContext().messages, []);
  assert.doesNotThrow(() => memories.binding(f.app, created.sessionId, f.current()));
  assert.throws(() => memories.binding(f.app, created.sessionId, identity('other')), /另一个账号/);
});

test('卡片与二进制材料跨存储实例完整恢复，修改与关闭状态保持', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '自动化草稿' });
  const first = await f.store.save(made.sessionId, card());
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.card.revision, 1);
  const next = await f.store.save(made.sessionId, { ...first.card, closed: true, state: { note: '手动确认原文' } });
  assert.equal(next.ok, true, next.reason);
  const restored = await f.module.create(f.dependencies).read(made.sessionId);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.workOnly, true);
  assert.equal(restored.cards.length, 1);
  assert.deepEqual(restored.cards[0], next.card);
  assert.equal(Buffer.from(restored.cards[0].files[0].data, 'base64').toString(), '原材料完整末尾');
});

test('cached work-card preparation preserves canonical presence and requires current account and Hub ownership', async t => {
  const f = await fixture(t);
  const index = require('../main/conversation/replica-store.cjs').createWorker(path.join(f.root, 'replicas', 'history.sqlite'));
  const shared = require('../main/conversation/shared-history.cjs').create({ app: f.app,
    session: f.dependencies.session, store: index, identityOf: f.current });
  try {
    await index.register([{ id: 'imported-copy', cached: true, importedHistory: true, archived: true,
      title: 'Explicit imported history', adapterId: 'pi', contentLocation: 'replica',
      creator: { account: 'account-a', hub: f.current().hub }, historyAliasIds: ['copy-alias'] }]);
    for (const dependencies of [
      { ...f.dependencies, sharedHistory: { store: index } },
      { ...f.dependencies, session: { ...f.dependencies.session, indexedHistoryRow: id => index.get(id) } },
    ]) {
      const controller = f.module.create(dependencies);
      for (const id of ['imported-copy', 'copy-alias']) {
        const result = await controller.read(id);
        assert.equal(result.ok, true, result.reason);
        assert.equal(result.sessionId, 'imported-copy');
        assert.equal(result.presence.id, 'imported-copy');
        assert.equal(result.presence.contentLocation, 'replica');
        assert.equal(result.presence.importedHistory, true);
        assert.deepEqual(result.cards, []);
        assert.equal(result.workOnly, false);
        assert.equal(result.draftSelection, null);
        assert.equal((await controller.save(id, card())).ok, false);
        assert.equal((await controller.saveDraftSelection(id, { selection: {}, revision: 0 })).ok, false);
      }
      for (const actor of [identity('account-b'), identity('account-a', 'device-a', 'https://other.invalid'), null]) {
        f.changeIdentity(actor);
        const denied = await controller.read('copy-alias');
        assert.equal(denied.ok, false);
        assert.equal(denied.presence, undefined);
      }
      f.changeIdentity(identity());
      assert.equal((await controller.read('imported-copy')).ok, true, 'returning to the original account restores its copy');
    }
    const view = await shared.open('imported-copy');
    assert.equal(view.snapshot().execution.readOnly, true);
    f.live.set('imported-copy', view);
    const opened = f.module.create({ ...f.dependencies, sharedHistory: shared });
    assert.equal((await opened.read('imported-copy')).ok, true);
    for (const rejected of [await opened.save('imported-copy', card()),
      await opened.saveDraftSelection('imported-copy', { selection: {}, revision: 0 })]) {
      assert.equal(rejected.ok, false);
      assert.match(rejected.reason, /只读历史副本/);
    }
    assert.equal(fs.existsSync(f.module.location(f.app, 'imported-copy')), false,
      'opening a passive history handle cannot create a work-card archive');
    f.live.delete('imported-copy');
    view.close?.();
    await index.lifecycle('imported-copy', 'delete');
    const removed = await f.module.create({ ...f.dependencies, sharedHistory: { store: index } }).read('copy-alias');
    assert.equal(removed.ok, false);
    assert.equal(removed.presence, undefined);
    assert.equal(fs.existsSync(f.module.location(f.app, 'imported-copy')), false);
  } finally { await shared.close(); }
});

test('native work-card reads and writes require the original Hub and never claim unknown live history', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: 'Original Hub draft' });
  assert.equal((await f.store.save(made.sessionId, card())).ok, true);
  const file = f.module.location(f.app, made.sessionId), before = fs.readFileSync(file);
  f.changeIdentity(identity('account-a', 'device-a', 'https://other.invalid'));
  for (const result of [await f.store.read(made.sessionId), await f.store.save(made.sessionId, card()),
    await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 0 })]) {
    assert.equal(result.ok, false);
    assert.match(result.reason, /账号|服务/);
  }
  assert.deepEqual(fs.readFileSync(file), before);
  f.changeIdentity(identity());
  assert.equal((await f.store.read(made.sessionId)).cards.length, 1);
  f.live.set('unknown', { historyRow: () => ({ id: 'unknown', adapterId: 'pi', workOnly: true }) });
  assert.equal((await f.store.read('unknown')).ok, false);
  assert.equal((await f.store.save('unknown', card())).ok, false);
  assert.equal((await f.store.saveDraftSelection('unknown', { selection: {}, revision: 0 })).ok, false);
  assert.equal(fs.existsSync(f.module.location(f.app, 'unknown')), false);
});

test('work-card protection refreshes same-size owner changes using only the bounded header', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-cards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, module = require('../main/conversation/work-conversation-cards');
  const id = 'header-owner', file = module.location(app, id);
  const make = owner => JSON.stringify({ version: 1, sessionId: id, owner,
    protection: { version: 1, owner, hasRequirement: true }, cards: [{ data: 'x'.repeat(2300000) }] });
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, make('owner-a'));
  const original = fs.lstatSync, stat = original(file), big = original(file, { bigint: true });
  fs.lstatSync = function (target, options) {
    return String(target) === file ? options?.bigint ? big : stat : original.apply(this, arguments);
  };
  const read = fs.readSync; let bytesRead = 0;
  fs.readSync = function (...args) { const count = read.apply(this, args); bytesRead += count; return count; };
  try {
    const first = module.protectionSnapshot(app, file);
    assert.equal(first.summary.owner, 'owner-a'); assert.ok(bytesRead <= 8192);
    bytesRead = 0;
    assert.strictEqual(module.protection(app, id), first.summary, 'unchanged header bytes reuse the parsed summary');
    assert.ok(bytesRead <= 8192, 'even a cache check reads only the bounded header');
    assert.equal(Buffer.byteLength(make('owner-b')), Buffer.byteLength(make('owner-a')));
    fs.writeFileSync(file, make('owner-b')); bytesRead = 0;
    const changed = module.protectionSnapshot(app, file);
    assert.equal(changed.summary.owner, 'owner-b'); assert.notEqual(changed.revision, first.revision);
    assert.ok(bytesRead <= 8192, 'authorization never reads the large attachment payload');
  } finally { fs.lstatSync = original; fs.readSync = read; }
});

test('legacy work-card protection hashes bounded contents beyond the header despite timestamp collisions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-cards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, module = require('../main/conversation/work-conversation-cards');
  const id = 'legacy-body', file = module.location(app, id);
  const make = (actionId, padding) => Buffer.from(JSON.stringify({ version: 1, sessionId: id, owner: 'owner-a',
    cards: [{ padding: 'x'.repeat(padding), actionId }] }));
  const before = make('work.automation.create', 9000), after = make('work.requirement.create', 8999);
  assert.equal(before.length, after.length); assert.deepEqual(before.subarray(0, 8192), after.subarray(0, 8192));
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, before);
  const original = fs.lstatSync, stat = original(file), big = original(file, { bigint: true });
  fs.lstatSync = function (target, options) {
    return String(target) === file ? options?.bigint ? big : stat : original.apply(this, arguments);
  };
  try {
    const first = module.protectionSnapshot(app, file); assert.equal(first.summary.hasRequirement, false);
    fs.writeFileSync(file, after);
    const changed = module.protectionSnapshot(app, file);
    assert.equal(changed.summary.hasRequirement, true); assert.notEqual(changed.revision, first.revision);
  } finally { fs.lstatSync = original; }
});

test('an incomplete legacy work-card header read still blocks desktop history until metadata stabilizes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-cards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, cards = require('../main/conversation/work-conversation-cards');
  const metadata = require('../main/conversation/metadata-snapshot.cjs');
  const access = require('../main/conversation/history-access');
  const id = 'legacy-card', file = cards.location(app, id), viewer = identity('account-b');
  const row = { id, nativeHistory: true, creator: { account: 'account-a', hub: viewer.hub } };
  const visible = () => access.visibleOnDevice(app, [row], viewer);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: id, owner: scope(identity()),
    cards: [{ actionId: 'work.requirement.create' }] }));
  assert.deepEqual(visible(), [row]);
  assert.deepEqual(access.visible(app, [row], viewer), []);

  const read = metadata.read;
  t.mock.method(metadata, 'read', (root, target, options) => {
    const result = read(root, target, options);
    if (target === file && options?.prefix) fs.renameSync(file, file + '.moved');
    return result;
  });
  assert.deepEqual(visible(), [], 'an incomplete protection read cannot expose the conversation');
  assert.equal(fs.existsSync(file + '.moved'), true);
  assert.deepEqual(visible(), [row], 'a later lookup can establish that the native chat has no card');
});

test('work-card protection snapshots reject mismatched filenames and outside paths', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-work-cards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, module = require('../main/conversation/work-conversation-cards');
  const id = 'valid-identity', file = module.location(app, id);
  const bytes = JSON.stringify({ version: 1, sessionId: id, owner: 'owner-a',
    protection: { version: 1, owner: 'owner-a', hasRequirement: true }, cards: [] });
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
  assert.equal(module.protectionSnapshot(app, file).summary.hasRequirement, true);
  const mismatch = module.location(app, 'different-identity'); fs.writeFileSync(mismatch, bytes);
  const outside = path.join(root, path.basename(file)); fs.writeFileSync(outside, bytes);
  for (const candidate of [mismatch, outside]) {
    const value = module.protectionSnapshot(app, candidate);
    assert.equal(value.summary.invalid, true); assert.equal(typeof value.revision, 'string');
  }
});

for (const actionId of ['work.automation.create', 'work.requirement.create']) {
  test(`large ${actionId} records persist a bounded protection header before intact attachments`, async t => {
    const f = await fixture(t), made = await f.store.reserve({ title: 'Large synthetic work card' });
    const bytes = Buffer.alloc(1700000, 65), data = bytes.toString('base64');
    const saved = await f.store.save(made.sessionId, card({ actionId,
      files: [{ name: 'synthetic.txt', type: 'text/plain', lastModified: 1, data }] }));
    assert.equal(saved.ok, true, saved.reason);
    const file = f.module.location(f.app, made.sessionId), text = fs.readFileSync(file, 'utf8');
    assert.ok(Buffer.byteLength(text) > 2 * 1024 * 1024);
    const boundary = text.indexOf(',"cards":');
    assert.ok(boundary > 0 && boundary < 8192);
    const header = JSON.parse(text.slice(0, boundary) + '}');
    assert.deepEqual(header.protection, { version: 1, owner: scope(f.current()),
      ...(actionId === 'work.automation.create' ? { hasPrivateCards: true } : {}),
      hasRequirement: actionId === 'work.requirement.create' });
    assert.deepEqual(f.module.protection(f.app, made.sessionId), header.protection);
    const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
    assert.equal(f.module.visibleHistory(f.app, [row], identity('other')).length, 0,
      'classifying an automation as ordinary never grants another account access');
    assert.deepEqual(f.module.visibleHistory(f.app, [row], f.current()).map(item => item.id), [made.sessionId]);
    const restored = await f.module.create(f.dependencies).read(made.sessionId);
    assert.equal(restored.ok, true, restored.reason);
    assert.equal(restored.cards[0].files[0].data, data);
    assert.deepEqual(Buffer.from(restored.cards[0].files[0].data, 'base64'), bytes);
    if (actionId === 'work.requirement.create') {
      const changed = await f.store.save(made.sessionId, { ...saved.card, actionId: 'work.automation.create' });
      assert.equal(changed.ok, true, changed.reason);
      const selected = await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 0 });
      assert.equal(selected.ok, true, selected.reason);
      assert.equal(f.module.protection(f.app, made.sessionId).hasRequirement, true,
        'editing the card type or draft selection cannot downgrade existing requirement protection');
      assert.equal(f.module.visibleHistory(f.app, [row], identity('other')).length, 0);
    }
  });
}

test('large legacy automation records stay conservative after a full read without a bounded protection header', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: 'Legacy synthetic automation' });
  const saved = await f.store.save(made.sessionId, card({ actionId: 'work.automation.create',
    files: [{ name: 'synthetic.txt', type: 'text/plain', lastModified: 1, data: Buffer.alloc(1700000, 66).toString('base64') }] }));
  assert.equal(saved.ok, true, saved.reason);
  const file = f.module.location(f.app, made.sessionId), legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete legacy.protection;
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.equal(f.module.protection(f.app, made.sessionId).unknown, true);
  const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  assert.equal(f.module.visibleHistory(f.app, [row], identity('other')).length, 0);
  assert.equal((await f.store.read(made.sessionId)).ok, true);
  assert.equal(f.module.protection(f.app, made.sessionId).unknown, true,
    'a full UI read cannot turn a stat-only cache into authority for an unbounded legacy record');
  assert.equal(f.module.visibleHistory(f.app, [row], identity('other')).length, 0,
    'warming classification cannot bypass account and Hub isolation');
  assert.deepEqual(f.module.visibleHistory(f.app, [row], f.current()).map(item => item.id), [made.sessionId]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).protection, undefined,
    'reading a legacy record does not rewrite its bytes');
});

test('account history restores cards from its owned native archive before any runtime starts', async t => {
  let item;
  const f = await fixture(t, { accountHistory: { row: async id => id === item?.id ? item : null } });
  const made = await f.store.reserve({ title: 'Account source draft' });
  const saved = await f.store.save(made.sessionId, card());
  item = { id: 'acct-source', sourceSessionId: made.sessionId, sourceClientId: f.current().clientId };
  const restored = await f.store.read(item.id);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.sessionId, made.sessionId);
  assert.equal(restored.workOnly, true, 'reading an account alias must not start a form-only Agent');
  assert.deepEqual(restored.cards, [saved.card]);
  assert.equal(f.live.size, 0);
  assert.equal(fs.existsSync(f.module.location(f.app, item.id)), false, 'no second card store is created for the alias');

  const archive = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  f.native.SessionManager.open(archive.path).appendMessage({ role: 'user',
    content: [{ type: 'text', text: 'Continue the existing conversation' }], timestamp: Date.now() });
  const chat = await f.store.read(item.id);
  assert.equal(chat.ok, true, chat.reason);
  assert.equal(chat.workOnly, false);
  assert.equal(chat.sessionId, made.sessionId);
  assert.deepEqual(chat.cards, [saved.card]);
});

test('another device account projection cannot read coincident local cards or gain a draft runtime', async t => {
  let item;
  const f = await fixture(t, { accountHistory: { row: async () => item } });
  const made = await f.store.reserve({ title: 'Independent local draft' });
  await f.store.save(made.sessionId, card());
  item = { id: 'acct-remote', sourceSessionId: made.sessionId, sourceClientId: 'another-device' };
  const restored = await f.store.read(item.id);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.sessionId, item.id);
  assert.equal(restored.workOnly, false);
  assert.deepEqual(restored.cards, []);
  assert.equal(restored.draftSelection, null);
  assert.equal(f.live.size, 0);
  assert.equal((await f.store.save(item.id, card())).ok, false, 'read preparation grants no account-alias write authority');
});

test('account card recovery rejects missing, deleted, foreign-owned and identity-switched sources', async t => {
  let item, changed = false;
  const f = await fixture(t, { accountHistory: { row: async () => {
    if (changed) f.changeIdentity(identity('account-b'));
    return item;
  } } });
  const made = await f.store.reserve({ title: 'Owned source' });
  await f.store.save(made.sessionId, card());
  assert.equal((await f.store.read('acct-missing')).ok, false);
  item = { id: 'acct-source', sourceSessionId: made.sessionId, sourceClientId: f.current().clientId, deleted: true };
  assert.equal((await f.store.read(item.id)).ok, false);
  item.deleted = false;
  f.changeIdentity(identity('account-b'));
  const denied = await f.store.read(item.id);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /账号|权限/);
  f.changeIdentity(identity()); changed = true;
  const stale = await f.store.read(item.id);
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /账号或服务已切换/);
});

test('owned account aliases retain card corruption failures instead of silently opening empty content', async t => {
  let item;
  const f = await fixture(t, { accountHistory: { row: async () => item } });
  const made = await f.store.reserve({ title: 'Corrupt source cards' });
  await f.store.save(made.sessionId, card());
  item = { id: 'acct-corrupt', sourceSessionId: made.sessionId, sourceClientId: f.current().clientId };
  await fsp.writeFile(f.module.location(f.app, made.sessionId), '{broken');
  const restored = await f.store.read(item.id);
  assert.equal(restored.ok, false);
  assert.match(restored.reason, /损坏|读取/);
});

const draftSelection = (patch = {}) => ({ adapterId: 'qwen', modelName: 'chosen-model', modelLabel: 'Selected model',
  reasoningEffort: 'high', thinkingLevel: 'medium', ...patch });

const requirementScope = (hub = 'https://fixture.invalid', device = 'device-a', uid = 'account-a') =>
  ['soduwork_work_task_ops_v1', ...[hub, device, uid].map(encodeURIComponent)].join('@');
const requirementState = (patch = {}) => ({ version: 1, cardId: 'draft-1', ownerScope: requirementScope(), phase: 'draft',
  draft: { title: '保留标题', note: '保留原文', check: ['保留验收'], who: { kind: 'me' } }, receipt: null, error: '', ...patch });

test('同账号同服务设备重登记后仅恢复未提交需求草稿副本，不改写磁盘原档', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '设备重登记草稿' });
  for (const phase of ['draft', 'loading', 'error']) {
    const saved = await f.store.save(made.sessionId, card({ state: requirementState({ phase }) }));
    const file = f.module.location(f.app, made.sessionId), before = await fsp.readFile(file, 'utf8');
    f.changeIdentity(identity('account-a', 'device-new'));
    const restored = await f.module.create(f.dependencies).read(made.sessionId);
    assert.equal(restored.ok, true, restored.reason);
    assert.deepEqual(restored.cards[0], { ...saved.card, state: { ...saved.card.state,
      ownerScope: requirementScope('https://fixture.invalid', 'device-new') } });
    assert.equal(await fsp.readFile(file, 'utf8'), before);
    f.changeIdentity(identity());
  }
});

test('设备重登记不重绑提交或回执、跨服务账号及不完整的需求归属', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '恢复隔离边界' });
  const rejected = [
    { phase: 'submitting' }, { phase: 'succeeded' }, { phase: 'unexpected' }, { version: 2 },
    { submission: {} }, { submission: { id: 'pending-create', createStarted: true } }, { receipt: { id: 'remote-task' } },
    { ownerScope: requirementScope('https://other.invalid') },
    { ownerScope: requirementScope('https://fixture.invalid', 'device-a', 'account-b') },
    { ownerScope: requirementScope() + '@extra' }, { ownerScope: requirementScope().replace('device-a', '%ZZ') },
    { ownerScope: requirementScope().replace('device-a', '') }, { ownerScope: 'malformed-scope' },
    { ownerScope: '' }, { ownerScope: null },
  ];
  for (const patch of rejected) {
    f.changeIdentity(identity());
    const saved = await f.store.save(made.sessionId, card({ state: requirementState(patch) }));
    f.changeIdentity(identity('account-a', 'device-new'));
    const restored = await f.store.read(made.sessionId);
    assert.equal(restored.ok, true, restored.reason);
    assert.deepEqual(restored.cards, [saved.card], '仅返回旧状态，不赋予新设备提交权限');
  }
  f.changeIdentity(identity());
  const automation = await f.store.save(made.sessionId, card({ actionId: 'work.automation.create', state: requirementState() }));
  f.changeIdentity(identity('account-a', 'device-new'));
  assert.deepEqual((await f.store.read(made.sessionId)).cards, [automation.card]);
  f.changeIdentity(identity('account-b', 'device-new'));
  assert.equal((await f.store.read(made.sessionId)).ok, false, '外层授权先拒绝异账号');
});

test('恢复草稿归属的最后身份检查拒绝读取期间设备或账号切换', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '恢复末检' });
  await f.store.save(made.sessionId, card({ state: requirementState() }));
  for (const changed of [identity('account-a', 'device-other'), identity('account-b', 'device-new')]) {
    f.changeIdentity(identity('account-a', 'device-new'));
    let checks = 0;
    const racing = f.module.create({ ...f.dependencies, identityOf: async () => {
      if (++checks === 7) f.changeIdentity(changed);
      return f.current();
    } });
    const restored = await racing.read(made.sessionId);
    assert.equal(restored.ok, false);
    assert.match(restored.reason, /账号或服务已切换/);
  }
});

test('恢复身份末检等待期间已启动会话不能返回草稿执行选项', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '恢复末检启动', draftSelection: draftSelection() });
  await f.store.save(made.sessionId, card({ state: requirementState() }));
  let checks = 0;
  const racing = f.module.create({ ...f.dependencies, identityOf: async () => {
    if (++checks === 7) f.live.set(made.sessionId, { historyRow: () => ({ id: made.sessionId, workOnly: true }) });
    return f.current();
  } });
  const restored = await racing.read(made.sessionId);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.workOnly, false);
  assert.equal(restored.presence.workOnly, false);
  assert.equal(restored.draftSelection, null);
  assert.equal(restored.draftSelectionRevision, 0);
});

test('仅表单会话独立保存执行选择，跨实例恢复且不读取表单 seed', async t => {
  const f = await fixture(t), selection = draftSelection({modelProviderId: 'provider-b'});
  const made = await f.store.reserve({ title: '保存执行选择', draftSelection: selection });
  assert.equal(made.ok, true, made.reason);
  assert.deepEqual(made.draftSelection, selection);
  assert.equal(made.draftSelectionRevision, 1);
  const saved = await f.store.save(made.sessionId, card({ seed: { model: 'different-parser-model', adapterId: 'pi' } }));
  assert.equal(saved.ok, true, saved.reason);
  const loaded = await f.module.create(f.dependencies).read(made.sessionId);
  assert.deepEqual(loaded.draftSelection, selection);
  assert.equal(loaded.draftSelectionRevision, 1);
  assert.equal(loaded.cards[0].seed.model, 'different-parser-model');
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  assert.deepEqual(f.native.SessionManager.open(entry.path).buildSessionContext().messages, []);
});

test('旧表单会话无选择记录时明确返回空值，不把 card seed 当成执行选择', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '旧草稿' });
  await f.store.save(made.sessionId, card({ seed: { model: 'parser-model', adapterId: 'codex' } }));
  const loaded = await f.store.read(made.sessionId);
  assert.equal(loaded.draftSelection, null);
  assert.equal(loaded.draftSelectionRevision, 0);
});

test('部分或空草稿选项完全替换后输出五个字段，可直接交给界面恢复', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '部分选项', draftSelection: { modelName: 'chosen-model' } });
  assert.deepEqual(made.draftSelection, { adapterId: 'pi', modelName: 'chosen-model', modelLabel: '', reasoningEffort: '', thinkingLevel: '' });
  const cleared = await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 1 });
  assert.equal(cleared.ok, true, cleared.reason);
  assert.deepEqual(cleared.draftSelection, { adapterId: 'pi', modelName: '', modelLabel: '', reasoningEffort: '', thinkingLevel: '' });
  assert.deepEqual((await f.module.create(f.dependencies).read(made.sessionId)).draftSelection, cleared.draftSelection);
  const explicitDefault = await f.store.saveDraftSelection(made.sessionId, { selection: { adapterId: ' ' }, revision: 2 });
  assert.deepEqual(explicitDefault.draftSelection, cleared.draftSelection);
});

test('草稿选择与卡片使用同一会话串行写入，旧 revision 不能覆盖且允许清空模型', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '并发草稿' });
  const [savedCard, selected] = await Promise.all([f.store.save(made.sessionId, card()),
    f.store.saveDraftSelection(made.sessionId, { selection: draftSelection(), revision: 0 })]);
  assert.equal(savedCard.ok, true, savedCard.reason); assert.equal(selected.ok, true, selected.reason);
  const [first, stale] = await Promise.all([
    f.store.saveDraftSelection(made.sessionId, { selection: draftSelection({ modelName: '', modelLabel: '' }), revision: 1 }),
    f.store.saveDraftSelection(made.sessionId, { selection: draftSelection({ modelName: 'stale' }), revision: 1 }),
  ]);
  assert.equal(first.ok, true, first.reason); assert.equal(first.draftSelectionRevision, 2);
  assert.equal(stale.ok, false); assert.equal(stale.code, 'STALE_DRAFT_SELECTION');
  const loaded = await f.store.read(made.sessionId);
  assert.deepEqual(loaded.cards, [savedCard.card]);
  assert.equal(loaded.draftSelection.modelName, '');
  assert.equal(loaded.draftSelectionRevision, 2);
});

test('draft selection only accepts versioned model and access requests without grants or plugins', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '选项白名单' });
  for (const selection of [null, [], { ...draftSelection(), accessMode: 'full' }, { ...draftSelection(), accessConsentId: 'consent' },
    { ...draftSelection(), requestedAccessMode: 'admin' }, { ...draftSelection(), requestedAccessMode: 1 },
    { ...draftSelection(), plugins: ['plugin'] }, { ...draftSelection(), token: 'secret' }, { adapterId: {} },
    { modelName: 'm'.repeat(301) }, { modelLabel: 'l'.repeat(301) }, { reasoningEffort: 'x'.repeat(41) }, { thinkingLevel: 2 }]) {
    assert.equal((await f.store.saveDraftSelection(made.sessionId, { selection, revision: 0 })).ok, false);
  }
  for (const value of [{ selection: draftSelection() }, { selection: draftSelection(), revision: -1 },
    { selection: draftSelection(), revision: 0, accessMode: 'full' }]) {
    assert.equal((await f.store.saveDraftSelection(made.sessionId, value)).ok, false);
  }
  assert.equal((await f.store.reserve({ title: '禁止权限写入', draftSelection: { accessMode: 'full' } })).ok, false);
  assert.equal((await f.store.read(made.sessionId)).draftSelection, null);
});

test('草稿选择跨账号拒绝，已初始化或已有 live runtime 不再读写旧选择', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '原会话', draftSelection: draftSelection() });
  f.changeIdentity(identity('account-b'));
  assert.equal((await f.store.read(made.sessionId)).ok, false);
  assert.equal((await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 1 })).ok, false);
  f.changeIdentity(identity());
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  f.native.SessionManager.open(entry.path).appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
  const loaded = await f.store.read(made.sessionId);
  assert.equal(loaded.workOnly, false); assert.equal(loaded.draftSelection, null); assert.equal(loaded.draftSelectionRevision, 0);
  const rejected = await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 1 });
  assert.equal(rejected.ok, false); assert.equal(rejected.code, 'WORK_CONVERSATION_STARTED');
  const live = await f.store.reserve({ title: 'live 零消息', draftSelection: draftSelection() });
  f.live.set(live.sessionId, { historyRow: () => ({ id: live.sessionId, workOnly: true, count: 0 }) });
  assert.equal((await f.store.read(live.sessionId)).draftSelection, null);
  assert.equal((await f.store.saveDraftSelection(live.sessionId, { selection: {}, revision: 1 })).code, 'WORK_CONVERSATION_STARTED');
});

test('草稿选择落盘前已开始运行时拒绝，保留原选择', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '迟到草稿选择', draftSelection: draftSelection() });
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  let finds = 0;
  const racing = f.module.create({ ...f.dependencies, session: { ...f.dependencies.session,
    archivedConversation: async (_app, id) => {
      if (++finds === 2) f.native.SessionManager.open(entry.path).appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
      return (await sessions.historyEntry(f.app, id)).entry || null;
    } } });
  const rejected = await racing.saveDraftSelection(made.sessionId, { selection: { modelName: 'late' }, revision: 1 });
  assert.equal(rejected.ok, false); assert.equal(rejected.code, 'WORK_CONVERSATION_STARTED');
  const raw = JSON.parse(await fsp.readFile(f.module.location(f.app, made.sessionId), 'utf8'));
  assert.equal(raw.draftSelection.modelName, 'chosen-model');
  assert.equal(raw.draftSelectionRevision, 1);
});

test('读取选项期间已初始化的会话不能返回旧草稿选择', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '读取中开始', draftSelection: draftSelection() });
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  let identities = 0;
  const racing = f.module.create({ ...f.dependencies, identityOf: async () => {
    if (++identities === 4) f.native.SessionManager.open(entry.path).appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
    return f.current();
  } });
  const read = await racing.read(made.sessionId);
  assert.equal(read.workOnly, false); assert.equal(read.draftSelection, null); assert.equal(read.draftSelectionRevision, 0);
});

test('draft and workspace updates stay atomic on volumes rejecting cross-extension renames', async t => {
  const touched = new Set();
  function sameExtension(rename) {
    return (from, to) => {
      const dir = path.basename(path.dirname(to));
      if (dir === 'conversation-work-cards' || dir === 'conversation-workspaces') {
        touched.add(dir);
        if (path.extname(from) !== path.extname(to))
          throw Object.assign(Error('cross-extension rename'), { code: 'EXDEV' });
      }
      return rename(from, to);
    };
  }
  t.mock.method(fsp, 'rename', sameExtension(fsp.rename));
  t.mock.method(fs, 'renameSync', sameExtension(fs.renameSync));
  const f = await fixture(t);
  const made = await f.store.reserve({ title: 'Draft', draftSelection: draftSelection() });
  assert.equal(made.ok, true, made.reason);
  const selection = draftSelection({ modelName: 'second-choice' });
  const saved = await f.store.saveDraftSelection(made.sessionId, { selection, revision: 1 });
  assert.equal(saved.ok, true, saved.reason);
  assert.deepEqual((await f.module.create(f.dependencies).read(made.sessionId)).draftSelection, selection);
  assert.deepEqual([...touched].sort(), ['conversation-work-cards', 'conversation-workspaces']);
  for (const dir of touched) {
    const files = await fsp.readdir(path.join(f.root, dir));
    assert.equal(files.length, 1);
    assert.match(files[0], /^[a-f0-9]{64}\.json$/);
  }
});

test('草稿选择写盘失败与切账号均不覆盖，恢复后可用同 revision 重试', async t => {
  let fail = false;
  const f = await fixture(t, { replace: async (...args) => {
    if (fail) throw Object.assign(Error('isolated write failure'), { code: 'EACCES' });
    return fsp.rename(...args);
  } });
  const made = await f.store.reserve({ title: '选择保存失败', draftSelection: draftSelection() });
  fail = true;
  assert.equal((await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 1 })).ok, false);
  assert.deepEqual((await f.store.read(made.sessionId)).draftSelection, draftSelection());
  fail = false;
  let identities = 0;
  const guarded = f.module.create({ ...f.dependencies, identityOf: async () => {
    if (++identities === 3) f.changeIdentity(identity('account-b'));
    return f.current();
  } });
  assert.equal((await guarded.saveDraftSelection(made.sessionId, { selection: {}, revision: 1 })).ok, false);
  f.changeIdentity(identity());
  const saved = await f.store.saveDraftSelection(made.sessionId, { selection: {}, revision: 1 });
  assert.equal(saved.ok, true, saved.reason); assert.equal(saved.draftSelectionRevision, 2);
});

test('创建草稿选择落盘后切账号，仅清理本次未启动的空存档和选项', async t => {
  let f;
  f = await fixture(t, { replace: async (...args) => {
    await fsp.rename(...args); f.changeIdentity(identity('account-b'));
  } });
  const made = await f.store.reserve({ title: '取消迟到创建', draftSelection: draftSelection() });
  assert.equal(made.ok, false);
  f.changeIdentity(identity());
  assert.deepEqual((await sessions.history(f.app)).chats, []);
  const selectionDir = path.join(f.root, 'conversation-work-cards');
  assert.deepEqual(fs.existsSync(selectionDir) ? fs.readdirSync(selectionDir) : [], []);
});

test('普通消息出现后不再作为仅表单会话恢复', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '后续继续聊天' });
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  const manager = f.native.SessionManager.open(entry.path);
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '开始普通聊天' }], timestamp: Date.now() });
  assert.equal((await f.store.read(made.sessionId)).workOnly, false);
});

test('已初始化但零消息的工作会话保留标题、历史和卡片，恢复时接回运行态', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '首条消息前关闭的会话' });
  await f.store.save(made.sessionId, card());
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  f.native.SessionManager.open(entry.path).appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
  const loaded = await f.store.read(made.sessionId);
  assert.equal(loaded.workOnly, false);
  assert.equal(loaded.cards.length, 1);
  const row = (await sessions.history(f.app, 50)).chats.find(item => item.id === made.sessionId);
  assert.ok(row, '初始化不能让零消息会话从历史消失');
  assert.equal(row.title, '首条消息前关闭的会话');
  assert.equal(row.count, 0);
  // A requirement form remains protected after its native runtime initializes.
  assert.deepEqual(f.module.visibleHistory(f.app, [row], identity('other')), []);
  assert.deepEqual(f.module.visibleHistory(f.app, [row], f.current()).map(item => item.id), [made.sessionId]);
  f.changeIdentity(identity('other'));
  const denied = await f.store.read(made.sessionId);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /当前账号|另一个账号/);
  f.changeIdentity(identity());
  await sessions.archiveHistory(f.app, made.sessionId);
  const archived = (await sessions.archivedHistory(f.app, 50)).chats.find(item => item.id === made.sessionId);
  assert.equal(archived.title, row.title);
  assert.equal(archived.workOnly, false);
});

test('首次 Pi 初始化写入权限不被自身校验误判，已有实际消息仍拒绝首次接入', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '初始化前后校验' });
  const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  const work = require('../main/conversation/work-conversation-opening').prepare(f.app,
    { chatId: made.sessionId, adapterId: 'pi', accessMode: 'readonly' }, row, f.current(), true, sessions);
  const other = require('../main/conversation/work-conversation-opening').prepare(f.app,
    { chatId: made.sessionId, adapterId: 'qwen', accessMode: 'readonly' }, row, f.current(), true, sessions);
  const identityOf = async () => f.current();
  await work.validate({ identityOf });
  const manager = f.native.SessionManager.open(row.path);
  manager.appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
  assert.equal((await f.store.read(made.sessionId)).workOnly, false);
  await work.validate({ identityOf });
  await assert.rejects(other.validate({ identityOf }), /已删除或发生变化/);
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '另一窗口已开始' }], timestamp: Date.now() });
  await assert.rejects(work.validate({ identityOf }), /已删除或发生变化/);
});

test('真实空存档首次执行在异步前后校验账号、窗口和原存档，切底座清单不干扰核验', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '稍后发送' });
  const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  const opening = require('../main/conversation/work-conversation-opening');
  const work = opening.prepare(f.app, { chatId: made.sessionId, adapterId: 'qwen', accessMode: 'readonly' }, row, f.current(), true, sessions);
  assert.equal(work.first, true);
  const identityOf = async () => f.current();
  await work.validate({ identityOf });
  // After runtime switching, validate ownership through the original Pi archive without mistaking the active segment for deletion.
  await require('../main/conversation/runtime-segments').save(f.app, { version: 1, id: made.sessionId,
    owner: scope(f.current()), active: { adapterId: 'qwen', sessionId: 'new-native', path: 'new-native' }, segments: [] });
  await work.validate({ identityOf });
  f.changeIdentity(identity('other'));
  await assert.rejects(work.validate({ identityOf }), /账号或服务已切换/);
  f.changeIdentity(identity());
  const sender = { mainFrame: {}, isDestroyed: () => true, getURL: () => pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  await assert.rejects(work.validate({ identityOf, event: { sender, senderFrame: sender.mainFrame } }), /窗口已经关闭/);
  await fsp.unlink(row.path);
  await assert.rejects(work.validate({ identityOf }), /已删除或发生变化/);
});

test('已写入权限但还未发消息的表单会话恢复原权限，不用新默认覆盖', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '已选权限' });
  const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  f.native.SessionManager.open(row.path).appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
  const opening = require('../main/conversation/work-conversation-opening');
  const work = opening.prepare(f.app, { chatId: made.sessionId, accessMode: 'full' }, row, f.current(), true, sessions);
  assert.equal(work.first, false);
  assert.throws(() => opening.prepare(f.app, { chatId: made.sessionId, adapterId: 'qwen' }, row, f.current(), true, sessions), /先接回会话/);
});

async function createdRequirement(t) {
  const f = await fixture(t), made = await f.store.reserve({ title: '搭建美食网站' });
  const saved = await f.store.save(made.sessionId, card({ state: { phase: 'succeeded', receipt: { id: 'created-task' } } }));
  assert.equal(saved.ok, true, saved.reason);
  const row = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  const prepare = (patch = {}) => require('../main/conversation/work-conversation-opening').prepare(f.app,
    { chatId: made.sessionId, adapterId: 'pi', taskRef: 'created-task', requireTaskBinding: true, ...patch }, row, f.current(), true, sessions);
  const task = { id: 'created-task', status: 'todo', ownerClientId: f.current().clientId };
  return { ...f, made, row, saved, prepare, task, identityOf: async () => f.current() };
}

test('创建成功的三条记录草稿只为本需求授予首次绑定，保留原有运行时拒绝条件', async t => {
  const f = await createdRequirement(t);
  const entries = f.native.SessionManager.open(f.row.path).getEntries();
  assert.deepEqual(entries.map(row => row.type === 'custom' ? row.customType : row.type), ['session_info', 'soduwork.work-entry']);
  assert.equal(fs.readFileSync(f.row.path, 'utf8').trim().split('\n').length, 3);
  // Reproduce the original rejection using the actual runtime and storage SDK;
  // no model loader is needed because the binding guard rejects before it.
  const native = require('../main/pi-session/session-open').create({
    loadSdk: async () => ({ ok: true, sdk: f.native }), _openTiming() {},
    _taskBindingFromEntries: sessions._taskBindingFromEntries,
    goalContract: require('../main/conversation/goal-contract'),
  });
  const rejected = await native.open({ app: f.app, resumePath: f.row.path, taskRef: 'created-task', requireTaskBinding: true });
  assert.deepEqual(rejected, { ok: false, code: 'TASK_BINDING_MISMATCH', reason: '这条会话不是该需求的协作会话' });
  const work = f.prepare(), routes = [];
  assert.equal(work.bindCreatedTask, true);
  await work.validate({ identityOf: f.identityOf, request: async route => { routes.push(route); return f.task; } });
  assert.deepEqual(routes, ['/tasks/created-task']);
  f.native.SessionManager.open(f.row.path).appendCustomEntry('soduwork.access.policy', { mode: 'standard' });
  await work.validate({ identityOf: f.identityOf, request: async () => f.task });
  assert.equal(f.prepare().first, false, 'an initialized archive cannot receive another initial binding');
});

test('其他需求、未保存成功回执、已转交及其他账号卡片都不能授予首次绑定', async t => {
  const f = await createdRequirement(t);
  await assert.rejects(f.prepare({ taskRef: 'other-task' }).validate({ identityOf: f.identityOf,
    request: async () => { throw Error('receipt mismatch must reject before Hub lookup'); } }), /没有该需求的创建回执/);
  for (const state of [{ phase: 'submitting' }, { phase: 'succeeded', receipt: { id: f.task.id, gone: true } }]) {
    const saved = await f.store.save(f.made.sessionId, { ...f.saved.card, state });
    assert.equal(saved.ok, true, saved.reason); f.saved = saved;
    await assert.rejects(f.prepare().validate({ identityOf: f.identityOf, request: async () => f.task }), /没有该需求的创建回执/);
  }
  const file = f.module.location(f.app, f.made.sessionId), stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.owner = scope(identity('someone-else'));
  fs.writeFileSync(file, JSON.stringify(stored));
  await assert.rejects(f.prepare().validate({ identityOf: f.identityOf, request: async () => f.task }), /另一个账号/);
});

test('最新 Hub 归属与待执行状态是首次绑定的必要条件', async t => {
  const f = await createdRequirement(t);
  for (const patch of [{ id: 'other-task' }, { ownerClientId: 'other-device' }, { ownerClientId: '' },
    { readOnly: true }, { canViewExecution: false }, { status: 'doing' }, { archivedAt: 1 },
    { requirementStage: 'reviewing' }, { triageStage: 'intake' }, { triageStage: 'clarifying' },
    { ai: { state: 'running' } }, { ai: { executionState: 'queued' } },
    { workRouting: { conversationTurn: { state: 'queued' } } }]) {
    await assert.rejects(f.prepare().validate({ identityOf: f.identityOf,
      request: async () => ({ ...f.task, ...patch }) }), /无权|状态已变化/, JSON.stringify(patch));
  }
  await assert.rejects(f.prepare().validate({ identityOf: f.identityOf }), /无法确认需求归属/);
});

test('首次绑定的 Hub 查询期间切账号、删除或初始化原存档均拒绝', async t => {
  const f = await createdRequirement(t), original = f.current();
  await assert.rejects(f.prepare().validate({ identityOf: f.identityOf, request: async () => {
    f.changeIdentity(identity('other')); return f.task;
  } }), /账号或服务已切换/);
  f.changeIdentity(original);
  const contents = fs.readFileSync(f.row.path);
  await assert.rejects(f.prepare().validate({ identityOf: f.identityOf, request: async () => {
    fs.unlinkSync(f.row.path); return f.task;
  } }), /已删除或发生变化/);
  fs.writeFileSync(f.row.path, contents);
  await assert.rejects(f.prepare().validate({ identityOf: f.identityOf, request: async () => {
    f.native.SessionManager.open(f.row.path).appendCustomEntry('soduwork.access.policy', { mode: 'standard' }); return f.task;
  } }), /已删除或发生变化/);
});

test('已有任务绑定的草稿和普通存档不获首次绑定例外', async t => {
  const f = await createdRequirement(t);
  f.native.SessionManager.open(f.row.path).appendCustomEntry('soduwork.task.binding', { taskId: 'other-task' });
  assert.equal(f.prepare().bindCreatedTask, false);
  const opening = require('../main/conversation/work-conversation-opening').prepare(f.app,
    { taskRef: f.task.id, requireTaskBinding: true }, { ...f.row, workOnly: false }, f.current(), true, sessions);
  assert.equal(opening.first, false); assert.equal(opening.bindCreatedTask, undefined);
});

test('另一需求已初始化的会话返回类型化拒绝且不改写已有绑定或权限', async t => {
  const f = await createdRequirement(t), manager = f.native.SessionManager.open(f.row.path);
  manager.appendCustomEntry('soduwork.access.policy', { mode: 'readonly' });
  manager.appendCustomEntry('soduwork.task.binding', { schemaVersion: 2,
    tasks: [{ taskId: 'previous-task', taskTitle: '旧需求' }], activeTaskId: 'previous-task' });
  assert.equal(f.prepare().first, false);
  const before = fs.readFileSync(f.row.path, 'utf8');
  const native = require('../main/pi-session/session-open').create({
    loadSdk: async () => ({ ok: true, sdk: f.native }), _openTiming() {},
    _taskBindingFromEntries: sessions._taskBindingFromEntries,
    goalContract: require('../main/conversation/goal-contract'),
  });
  const result = await native.open({ app: f.app, resumePath: f.row.path,
    taskRef: 'created-task', requireTaskBinding: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TASK_BINDING_MISMATCH');
  assert.equal(fs.readFileSync(f.row.path, 'utf8'), before);
});

test('跨账号读取与保存拒绝，原账号仍能取回', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '私人草稿' });
  await f.store.save(made.sessionId, card());
  f.changeIdentity(identity('account-b'));
  assert.equal((await f.store.read(made.sessionId)).ok, false);
  assert.equal((await f.store.save(made.sessionId, card({ prompt: '覆盖' }))).ok, false);
  f.changeIdentity(identity());
  assert.equal((await f.store.read(made.sessionId)).cards[0].prompt, '记录完整需求');
});

test('会话删除后迟到保存不能复活历史或卡片', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '将被删除' });
  await f.store.save(made.sessionId, card());
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  await fsp.unlink(entry.path);
  assert.equal((await f.store.save(made.sessionId, card())).ok, false);
  assert.equal((await f.store.read(made.sessionId)).ok, false);
  assert.equal((await sessions.historyEntry(f.app, made.sessionId)).notFound, true);
});

test('旧窗口卡片 revision 不能覆盖较新修改', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '多窗口' });
  const first = (await f.store.save(made.sessionId, card())).card;
  assert.equal((await f.store.save(made.sessionId, { ...first, prompt: '最新修改' })).ok, true);
  const stale = await f.store.save(made.sessionId, { ...first, prompt: '旧窗口' });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /已.*更新|版本/);
  assert.equal((await f.store.read(made.sessionId)).cards[0].prompt, '最新修改');
});

test('已有 Runner 与云端会话也能持久化卡片，不初始化对应底座', async t => {
  const f = await fixture(t);
  for (const adapterId of ['codex', 'cloud']) {
    const id = 'existing-' + adapterId;
    memories.bind(f.app, id, f.current(), [], true);
    f.live.set(id, { sessionId: id, adapterId, usageIdentity: { hub: f.current().hub, clientId: f.current().clientId },
      historyRow: () => ({ id, adapterId, count: 2 }) });
    assert.equal((await f.store.save(id, card())).ok, true);
    const got = await f.store.read(id);
    assert.equal(got.cards.length, 1);
    assert.equal(got.workOnly, false);
  }
  assert.equal(f.imported(), 0);
});

test('没有卡片的既有会话返回空列表，不伪报丢失', async t => {
  const f = await fixture(t);
  memories.bind(f.app, 'legacy', f.current(), [], true);
  f.live.set('legacy', { sessionId: 'legacy', usageIdentity: { hub: f.current().hub, clientId: f.current().clientId },
    historyRow: () => ({ id: 'legacy', count: 3 }) });
  assert.deepEqual((await f.store.read('legacy')).cards, []);
});

test('导入存储 SDK 期间切账号不建立旧账号会话', async t => {
  let loaded;
  const wait = new Promise(resolve => { loaded = resolve; });
  const f = await fixture(t, { loadStorageSdk: () => wait });
  const pending = f.store.reserve({ title: '迟到创建' });
  await new Promise(resolve => setImmediate(resolve));
  f.changeIdentity(identity('account-b')); loaded(f.native);
  assert.equal((await pending).ok, false);
  assert.deepEqual((await sessions.history(f.app)).chats, []);
});

for (const [label, invalid] of [
  ['未知动作', () => card({ actionId: 'shell.execute' })],
  ['无效标识', () => card({ id: '../../escape' })],
  ['函数状态', () => card({ state: { callback() {} } })],
  ['过多附件', () => card({ files: Array.from({ length: 33 }, () => card().files[0]) })],
  ['损坏 Base64', () => card({ files: [{ ...card().files[0], data: 'not-base64!' }] })],
  ['路径注入', () => card({ files: [{ ...card().files[0], path: 'C:/secret' }] })],
]) test(label + '显式拒绝，不能静默裁剪或保存半份', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: label });
  const result = await f.store.save(made.sessionId, invalid());
  assert.equal(result.ok, false);
  assert.ok(result.reason);
  assert.deepEqual((await f.store.read(made.sessionId)).cards, []);
});

test('写盘失败显式报告并保留上次完整卡片，下一次可重试', async t => {
  let fail = false;
  const f = await fixture(t, { replace: async (...args) => {
    if (fail) throw Object.assign(Error('isolated disk failure'), { code: 'EACCES' });
    return fsp.rename(...args);
  } });
  const made = await f.store.reserve({ title: '写盘恢复' });
  const first = await f.store.save(made.sessionId, card());
  fail = true;
  const rejected = await f.store.save(made.sessionId, { ...first.card, prompt: '不可丢掉的旧卡片' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /isolated disk failure/);
  assert.deepEqual((await f.store.read(made.sessionId)).cards, [first.card]);
  fail = false;
  assert.equal((await f.store.save(made.sessionId, { ...first.card, prompt: '重试成功' })).ok, true);
});

test('保存进入等待后切账号，拒绝旧请求且原账号卡片不变', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '身份竞态' });
  const first = await f.store.save(made.sessionId, card());
  let calls = 0;
  const guarded = f.module.create({ ...f.dependencies, identityOf: async () => {
    calls++;
    if (calls === 3) f.changeIdentity(identity('account-b'));
    return f.current();
  } });
  assert.equal((await guarded.save(made.sessionId, { ...first.card, prompt: '迟到覆盖' })).ok, false);
  f.changeIdentity(identity());
  assert.deepEqual((await f.store.read(made.sessionId)).cards, [first.card]);
});

test('落盘前原会话已删除时拒绝保存，不靠旧索引恢复档案', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '删除竞态' });
  const entry = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  let finds = 0;
  const guarded = f.module.create({ ...f.dependencies, session: { ...f.dependencies.session,
    archivedConversation: async (_app, id) => {
      if (++finds === 2) await fsp.unlink(entry.path);
      return (await sessions.historyEntry(f.app, id)).entry || null;
    } } });
  assert.equal((await guarded.save(made.sessionId, card())).ok, false);
  assert.equal(fs.existsSync(f.module.location(f.app, made.sessionId)), false);
});

test('损坏存档显式报错，不能用新卡片覆盖损坏数据', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '损坏数据' });
  await f.store.save(made.sessionId, card());
  const file = f.module.location(f.app, made.sessionId);
  await fsp.writeFile(file, '{broken');
  assert.equal((await f.store.read(made.sessionId)).ok, false);
  assert.equal((await f.store.save(made.sessionId, card())).ok, false);
  assert.equal(await fsp.readFile(file, 'utf8'), '{broken');
});

test('local form, ordinary history and cloud projections stay account isolated', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '账号专属历史' });
  require('../main/conversation/session-memory').bind(f.app, 'ordinary', identity('account-b'), [], true);
  const rows = (await sessions.history(f.app, 50)).chats.concat({ id: 'ordinary', count: 1, creator: { account: 'account-b', hub: identity('account-b').hub } });
  assert.deepEqual(new Set(f.module.visibleHistory(f.app, rows, identity('account-b')).map(item => item.id)), new Set(['ordinary']));
  const cloud = { id: 'cloud-private', cloud: true, remoteProjection: true,
    owner: scope(f.current()), count: 1 };
  assert.deepEqual(f.module.visibleHistory(f.app, [cloud], identity('account-b')), []);
  const own = f.module.visibleHistory(f.app, rows, f.current());
  assert.ok(own.some(item => item.id === made.sessionId));
  assert.ok(own.every(item => !Object.hasOwn(item, 'workOwner')));
});

test('较大附件及长正文保留完整字节，不受正则回溯或隐式截断影响', async t => {
  const f = await fixture(t), made = await f.store.reserve({ title: '长材料' });
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x57);
  const note = '完整原文。'.repeat(600) + '最后约束';
  const result = await f.store.save(made.sessionId, card({ state: { note },
    files: [{ name: 'binary.dat', type: 'application/octet-stream', lastModified: 1, data: bytes.toString('base64') }] }));
  assert.equal(result.ok, true, result.reason);
  const got = (await f.store.read(made.sessionId)).cards[0];
  assert.equal(got.state.note, note);
  assert.deepEqual(Buffer.from(got.files[0].data, 'base64'), bytes);
});

test('真实 IPC 只接受桌面主帧，创建后广播真实会话 presence', async t => {
  const f = await fixture(t), routes = new Map(), sent = [];
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', f.current);
  f.module.install({ ...f.dependencies, ipcMain: { handle: (name, handler) => routes.set(name, handler) },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } }] } });
  const frame = {}, sender = { mainFrame: frame, isDestroyed: () => false,
    getURL: () => pathToFileURL(path.resolve(__dirname, '../index.html')).href };
  const event = { sender, senderFrame: frame };
  const reserve = routes.get('pi-session-reserve-work');
  assert.equal((await reserve({ sender, senderFrame: {} }, { title: '不受信任来源' })).ok, false);
  assert.equal(f.imported(), 0);
  const made = await reserve(event, { title: '真实 IPC 存储' });
  assert.equal(made.ok, true, made.reason);
  assert.equal(sent[0][0], 'pi-session-event');
  assert.equal(sent[0][1].presence.id, made.sessionId);
  assert.equal(sent[0][1].kind, 'work-conversation-created');
  assert.equal((await routes.get('pi-session-save-work-card')(event, made.sessionId, card())).ok, true);
  const untrusted = await routes.get('pi-session-edit-work-card')({ sender, senderFrame: {} }, made.sessionId, 'draft-1', 1);
  assert.equal(untrusted.ok, false);
  assert.equal(untrusted.card, undefined);
  const read = await routes.get('pi-session-work-cards')(event, made.sessionId);
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.cards.length, 1);
  const writeSelection = routes.get('pi-session-save-work-draft-selection');
  assert.equal((await writeSelection({ sender, senderFrame: {} }, made.sessionId,
    { selection: draftSelection(), revision: 0 })).ok, false);
  assert.equal((await writeSelection(event, made.sessionId, { selection: draftSelection(), revision: 0 })).ok, true);
  assert.deepEqual((await routes.get('pi-session-work-cards')(event, made.sessionId)).draftSelection, draftSelection());
});

test('真实 preload 分别转发草稿选择与显式编辑到专用受信任 IPC', async () => {
  const exposed = {}, calls = [];
  require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld: (key, value) => { exposed[key] = value; } },
        ipcRenderer: Object.assign(new (require('node:events').EventEmitter)(), {
          invoke: async (...args) => { calls.push(args); return { ok: true }; },
        }) };
    },
  });
  const request = { selection: draftSelection(), revision: 2 };
  await exposed.soduWorkAPI.conversationSession.saveWorkDraftSelection('session-a', request);
  await exposed.soduWorkAPI.conversationSession.editWorkCard('session-a', 'form', 2);
  assert.deepEqual(calls, [['pi-session-save-work-draft-selection', 'session-a', request],
    ['pi-session-edit-work-card', 'session-a', 'form', 2]]);
});

async function workerStorageFixture(t, hooks = {}) {
  const f = await fixture(t), storage = require('../main/agent-runtime/process-storage');
  const calls = { plan: 0, commit: 0, abandon: 0 };
  let planned;
  const worker = { ...f.dependencies.session,
    async reserveArchive(app, cwd, title, owner) {
      calls.plan++; planned = await storage.plan(app, cwd, title, owner);
      await hooks.afterPlan?.(f, planned); return planned;
    },
    async commitArchive(app, reservation) {
      calls.commit++; const result = await storage.commit(app, reservation);
      await hooks.afterCommit?.(f, reservation); return result;
    },
    async abandonArchive(app, reservation) {
      calls.abandon++; await hooks.beforeAbandon?.(f, reservation);
      return storage.abandon(app, reservation);
    },
  };
  const store = f.module.create({ ...f.dependencies, loadStorageSdk: undefined, session: worker });
  return { ...f, store, calls, planned: () => planned };
}

test('生产默认创建通过运行时存储 RPC，不在主进程加载存储 SDK', async t => {
  const f = await workerStorageFixture(t);
  const made = await f.store.reserve({ title: '运行时存储的真实草稿' });
  assert.equal(made.ok, true, made.reason);
  assert.equal(f.imported(), 0);
  assert.deepEqual(f.calls, { plan: 1, commit: 1, abandon: 0 });
  const found = (await sessions.historyEntry(f.app, made.sessionId)).entry;
  assert.equal(found.workOnly, true);
  assert.equal(found.title, '运行时存储的真实草稿');
});

for (const boundary of ['afterPlan', 'afterCommit']) {
  test('运行时' + boundary + '期间换账号会清理本次草稿和记忆绑定', async t => {
    const f = await workerStorageFixture(t, { [boundary]: fixture => fixture.changeIdentity(identity('account-b')) });
    const made = await f.store.reserve({ title: '迟到跨账号草稿' });
    assert.equal(made.ok, false);
    assert.match(made.reason, /账号或服务已切换/);
    assert.equal(fs.existsSync(f.planned().file), false);
    assert.equal((await sessions.history(f.app)).chats.length, 0);
    const bindings = path.join(f.root, 'session-memory-bindings');
    assert.deepEqual(fs.existsSync(bindings) ? fs.readdirSync(bindings) : [], []);
    assert.equal(f.calls.abandon, 1);
  });
}

test('存储提交已落盘但回执丢失仍只清理本次独占创建的草稿', async t => {
  const f = await workerStorageFixture(t, { afterCommit() { throw Error('isolated lost commit receipt'); } });
  const made = await f.store.reserve({ title: '丢失存储回执' });
  assert.equal(made.ok, false);
  assert.match(made.reason, /lost commit receipt/);
  assert.equal(fs.existsSync(f.planned().file), false);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'session-memory-bindings')), []);
});

test('提交后切账号且运行时不可达，主进程仅回收自身独占草稿', async t => {
  const f = await workerStorageFixture(t, {
    afterCommit(fixture) { fixture.changeIdentity(identity('account-b')); },
    beforeAbandon() { throw Error('isolated worker unavailable'); },
  });
  assert.equal((await f.store.reserve({ title: '宿主安全回收' })).ok, false);
  assert.equal(fs.existsSync(f.planned().file), false);
});

test('迟到失败不会删除被其他会话替换或已经出现消息的存档', async t => {
  for (const replacement of ['replace', 'started']) {
    const f = await workerStorageFixture(t, {
      afterCommit(fixture, reservation) {
        if (replacement === 'replace') {
          fs.renameSync(reservation.file, reservation.file + '.original');
          fs.writeFileSync(reservation.file, 'other writer\n');
        } else fixture.native.SessionManager.open(reservation.file).appendMessage({
          role: 'user', content: 'Started elsewhere', timestamp: Date.now(),
        });
        fixture.changeIdentity(identity('account-b'));
      },
    });
    assert.equal((await f.store.reserve({ title: '不可删除另一个写入者' })).ok, false);
    assert.equal(fs.existsSync(f.planned().file), true);
  }
});

test('云端交接会话恢复为只读结果，本地未知会话仍报缺失错误', async t => {
  const remoteId = 'cloud-sync-' + 'a'.repeat(40);
  const f = await fixture(t, { cloudHistory: { isRemoteKnown: async id => id === remoteId } });
  const restored = await f.store.read(remoteId);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.sessionId, remoteId);
  assert.deepEqual(restored.cards, []);
  assert.equal(restored.workOnly, false);
  assert.equal(restored.draftSelection, null);
  assert.equal(restored.draftSelectionRevision, 0);
  // A local id without a handoff record still reports the ordinary
  // missing-conversation error, so the renderer keeps its blocked banner.
  assert.equal((await f.store.read('chat-missing')).ok, false);
});

test('Hub-side branch conversations pass through the cloud directory as readonly results', async t => {
  const branchId = 'cloud-9ecef1a8-8ac2-4694-9f5c-dcd2af560fcf';
  const f = await fixture(t, { cloudHistory: { isRemoteKnown: async id => id === branchId } });
  const restored = await f.store.read(branchId);
  assert.equal(restored.ok, true, restored.reason);
  assert.equal(restored.sessionId, branchId);
  assert.deepEqual(restored.cards, []);
  assert.equal(restored.workOnly, false);
});
