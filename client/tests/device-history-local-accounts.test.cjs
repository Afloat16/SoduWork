'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {identity, sessions} = require('./helpers/platform-session-fixture.cjs');
const {scope} = require('../main/platform-connections/runtime.cjs');
async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'soduwork-device-accounts-')),app={getPath:()=>root};
  const a=identity(),b=identity('two');let current=a,store,history;
  const rows=new Map(),session={findBySessionId:()=>null,archivedConversation:async()=>null,
    history:async()=>({ok:true,chats:[...rows.values()]}),archivedHistory:async()=>({ok:true,chats:[]}),
    historyEntry:async(_app,id)=>{
      const row=rows.get(id);
      return row&&fs.existsSync(row.path)?{ok:true,entry:row}:{ok:false,notFound:true};
    }};
  function open() {
    store=require('../main/conversation/replica-store.cjs').createWorker(path.join(root,'history.sqlite'));
    history=require('../main/conversation/shared-history.cjs').create({app,session,store,identityOf:()=>current});
  }
  open();t.after(async()=>{await history.close();fs.rmSync(root,{recursive:true,force:true});});
  async function native(id,backfill=true) {
    const file=path.join(root,'pi-agent','sessions','fixture',id+'.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,[{type:'session',id},{type:'message',message:{role:'user',content:'Synthetic '+id}},
      {type:'message',message:{role:'assistant',content:'Retained answer'}}].map(value=>JSON.stringify(value)).join('\n'));
    const row={id,adapterId:'pi',path:file,count:2,at:1,creator:{account:'one',hub:a.hub},workOwner:scope(a)};
    rows.set(id,row);
    if(backfill){await history.projectRows([row]);await history.backfill(id);}else await history.register([row]);
    return row;
  }
  return {app,root,a,b,native,session,get store(){return store;},get history(){return history;},
    set current(value){current=value;},async restart(){await history.close();open();}};
}
test('real SQLite retains ordinary local bodies and archives across account switches and offline restart',async t=>{
  const f=await fixture(t),ordinary=await f.native('ordinary'),archived=await f.native('archived');
  await f.history.lifecycle('archived','archive');
  const first=await f.history.page(),before=await f.store.catalog();
  f.current=f.b;
  const page=await f.history.page();
  assert.deepEqual(page.chats.map(row=>row.id),['ordinary']);
  assert.deepEqual(page.localCatalog.items.map(row=>row.id),['archived','ordinary']);
  assert.notEqual(page.localCatalog.workspace,first.localCatalog.workspace,'Account-private views keep distinct cache epochs');
  assert.deepEqual((await f.history.list({archived:true})).items.map(row=>row.id),['archived']);
  assert.equal((await f.history.read('ordinary')).items[0].text,'Synthetic ordinary');
  assert.equal((await f.history.read('archived')).items[0].text,'Synthetic archived');
  await assert.rejects(f.history.exportPortable('ordinary'),/账号/,'Device readability grants no cross-account transfer');
  fs.unlinkSync(ordinary.path);fs.unlinkSync(archived.path);await f.restart();
  const recovery=await f.history.prepareContinuation('ordinary');
  assert.equal(recovery.prefix.messages[0].text,'Synthetic ordinary');
  assert.equal(recovery.historyRecovery.nativeArchiveMissing,true);
  const auth=require('../main/device-auth');t.mock.method(auth,'localOwner',()=>scope(f.b));
  f.current={...f.b,session:sessions().expired};
  assert.equal((await f.history.read('ordinary')).items[1].text,'Retained answer');
  assert.deepEqual((await f.history.list({archived:true})).items.map(row=>row.id),['archived']);
  f.current=f.a;
  assert.equal((await f.history.read('ordinary')).items[0].text,'Synthetic ordinary');
  assert.equal((await f.store.get('ordinary')).creator.account,'one','Sharing never rewrites original provenance');
  assert.deepEqual((await f.store.catalog()).items,before.items,'Switching and offline reads never erase local membership');
});
test('verified native history opens after logout and on another Hub; account operations keep their owner', async t => {
  const f = await fixture(t); await f.native('device');
  for (const identity of [null, { ...f.b, hub: 'https://other.example' }]) {
    f.current = identity;
    assert.deepEqual((await f.history.page()).chats.map(row => row.id), ['device']);
    const view = await f.history.open('device', { historyPreview: true, allowContinuation: true });
    assert.equal(view.snapshot().messages[0].text, 'Synthetic device');
    if (!identity) assert.equal(view.snapshot().execution.canContinueOnDevice, false);
    await assert.rejects(f.history.read('device', { accountOnly: true }));
    await assert.rejects(f.history.exportPortable('device'));
    f.current = f.a;
    assert.throws(() => view.snapshot());
    await view.close();
  }
});
function appendTask(row) {
  fs.appendFileSync(row.path,'\n'+JSON.stringify({type:'custom',customType:'soduwork.task.binding',
    data:{taskId:'private-task',taskTitle:'Private task'}})+'\n'+
    JSON.stringify({type:'message',message:{role:'user',content:'Private newly appended request'}})+'\n');
}
test('fresh Pi task bindings keep warm and cold bodies local without granting remote access',async t=>{
  for(const mode of ['cold','first-page','cached-page','background']) await t.test(mode,async t=>{
    const f=await fixture(t),row=await f.native('ordinary',mode!=='cold');
    f.session.historyEntry=require('../main/pi-session/session').historyEntry;
    appendTask(row);
    assert.equal((await f.store.get(row.id)).historyProtection,undefined);
    assert.equal(fs.existsSync(path.join(f.root,'requirement-session-context')),false);
    f.current=f.b;
    const operation=mode==='background'?f.history.backfill(row.id):f.history.read(row.id,{after:mode==='cached-page'?1:0});
    await operation;
    assert.ok((await f.history.read(row.id)).items.some(item=>item.text==='Private newly appended request'));
    assert.equal((await f.store.deviceHistory(row.id)).historyProtection,'account');
    await assert.rejects(f.history.read(row.id,{accountOnly:true}),/账号/);
  });
});
test('private protection is committed with cached body even if a stale index update loses its revision race',async t=>{
  const f=await fixture(t),row=await f.native('ordinary');
  f.session.historyEntry=require('../main/pi-session/session').historyEntry;appendTask(row);
  const register=f.store.register;
  f.store.register=async(rows,options)=>options?.expectedRevision!==undefined&&rows.some(row=>row.historyProtection==='account')
    ? Promise.all(rows.map(row=>f.store.get(row.id))) : register(rows,options);
  await f.history.backfill(row.id);
  assert.equal((await f.store.get(row.id)).historyProtection,undefined);
  const saved=await f.store.deviceHistory(row.id);
  assert.equal(saved.historyProtection,'account');
  assert.ok(saved.snapshot.messages.some(message=>message.text==='Private newly appended request'));
  fs.unlinkSync(row.path);f.current=f.b;
  assert.ok((await f.history.read(row.id,{after:1})).items.some(item=>item.text==='Private newly appended request'));
  await assert.rejects(f.history.read(row.id,{accountOnly:true}),/账号/);
});
test('task binding appended after the native summary is checked in the actual replayed bytes',async t=>{
  const f=await fixture(t),row=await f.native('ordinary');let calls=0;
  const entry=require('../main/pi-session/session').historyEntry;
  f.session.historyEntry=async(...args)=>{
    const found=await entry(...args);
    if(++calls===2) appendTask(row);
    return found;
  };
  f.current=f.b;
  assert.ok((await f.history.read(row.id)).items.some(item=>item.text==='Private newly appended request'));
  assert.equal(calls,2,'The task appears after the fresh directory summary and before the transcript read');
  assert.equal((await f.store.deviceHistory(row.id)).historyProtection,'account');
});
test('fresh protection on a native segment also protects its canonical conversation without task sidecars',async t=>{
  const f=await fixture(t),row=await f.native('segment');appendTask(row);
  f.session.historyEntry=require('../main/pi-session/session').historyEntry;
  await f.history.register([{id:'logical',adapterId:'pi',creator:row.creator,workOwner:scope(f.a),count:2}]);
  await require('../main/conversation/runtime-segments').save(f.app,{version:1,id:'logical',owner:scope(f.a),
    cwd:f.root,prefix:{messages:[],tools:[]},segments:[],active:{sessionId:row.id,adapterId:'pi',path:row.path}});
  f.current=f.b;
  assert.ok((await f.history.read('logical')).items.some(item=>item.text==='Private newly appended request'));
  assert.equal((await f.store.deviceHistory('logical')).historyProtection,'account');
  await assert.rejects(f.history.read('logical',{accountOnly:true}),/账号/);
});
test('device sharing includes local tasks and transfers but excludes remote sources and unverified imports',async t=>{
  const f=await fixture(t);await f.native('ordinary');
  const variants=[{taskId:'private-task'},{deviceTransferId:'transfer'},
    {importedHistory:true},{importDigest:'import-digest'},{sourceSessionId:'foreign-session'},
    {sourceClientId:'foreign-device'},{sourceLocalId:'foreign-original'},
    {location:'cloud'},{locationMode:'remote'},{adapterId:'account-sync'},
    {cached:true},{source:{id:'private-source',account:'one',hub:f.a.hub}},{cloud:true}];
  await f.history.register(variants.map((extra,index)=>({id:'private-'+index,adapterId:'pi',count:2,
    creator:{account:'one',hub:f.a.hub},workOwner:scope(f.a),...extra})));
  f.current=f.b;
  const page=await f.history.page();
  const expected=['ordinary','private-0','private-1'];
  assert.deepEqual(page.chats.map(row=>row.id).sort(),expected);
  assert.deepEqual(page.localCatalog.items.map(row=>row.id).sort(),expected);
  assert.deepEqual((await f.history.indexedRows(false,100)).map(row=>row.id).sort(),expected);
  assert.deepEqual((await f.history.directory(0,100)).items,[],
    'The remote directory keeps account ownership even when the desktop can read ordinary local rows');
  await assert.rejects(f.history.read('ordinary',{accountOnly:true}),/账号/);
  for(let index=2;index<variants.length;index++) {
    assert.equal(await f.history.indexedRow('private-'+index),null);
    await assert.rejects(f.history.read('private-'+index),/不存在/);
  }
  assert.equal((await f.store.catalog()).items.length,variants.length+1);
});
test('strict account reads reject native ownership drift independently of desktop background backfill',async t=>{
  const f=await fixture(t),row=await f.native('ordinary');
  assert.equal((await f.history.read(row.id,{accountOnly:true})).items[0].text,'Synthetic ordinary');
  const entry=f.session.historyEntry;let release,entered,calls=0;
  const started=new Promise(resolve=>{entered=resolve;});
  f.session.historyEntry=async(...args)=>{
    if(++calls===1) {entered();await new Promise(resolve=>{release=resolve;});}
    return entry(...args);
  };
  row.workOwner=scope(f.b);
  const background=f.history.backfill(row.id);await started;
  const strict=assert.rejects(f.history.read(row.id,{accountOnly:true}),/另一个账号/);
  try {
    for(let i=0;i<20&&calls<2;i++) await new Promise(resolve=>setImmediate(resolve));
  } finally {release();}
  await Promise.all([background,strict]);
  assert.equal(calls,2,'Account reads cannot borrow the desktop-only pending backfill');
  row.workOwner=scope(f.a);
  assert.equal((await f.history.read(row.id)).items[0].text,'Synthetic ordinary');
});

test('older ordinary pages reuse verified SQLite content while strictly checking Pi ownership on every shared read', async t => {
  for (const signIn of ['other-account', 'signed-out']) await t.test(signIn, async t => {
    const f = await fixture(t), row = await f.native('paged', false);
    const messages = Array.from({ length: 440 }, (_, i) => JSON.stringify({ type: 'message', id: String(i),
      message: { role: i % 2 ? 'assistant' : 'user', content: 'long-history-' + i + ' ' + 'x'.repeat(1700) } }));
    fs.appendFileSync(row.path, '\n' + messages.join('\n') + '\n');
    await f.history.backfill(row.id);
    f.current = signIn === 'signed-out' ? null : f.b;
    const native = require('../main/conversation/device-history-native.cjs');
    const hydrations = t.mock.method(f.store, 'deviceHistory');
    const replays = t.mock.method(native, 'read');
    const filename = await fs.promises.realpath(row.path), originalOpen = fs.promises.open;
    let digestBytes = 0, largestBuffer = 0;
    t.mock.method(fs.promises, 'open', async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== filename) return handle;
      const read = handle.read.bind(handle);
      handle.read = async (buffer, ...rest) => {
        const result = await read(buffer, ...rest);
        digestBytes += result.bytesRead; largestBuffer = Math.max(largestBuffer, buffer.length);
        return result;
      };
      return handle;
    });
    f.session.historyEntry = require('../main/pi-session/session').historyEntry;
    const strict = t.mock.method(f.session, 'historyEntry');
    const view = await f.history.open(row.id, { historyPreview: true });
    const initial = [hydrations.mock.callCount(), replays.mock.callCount()], startingBytes = digestBytes;
    assert.ok(view.snapshot().messages.length <= 100);
    for (const end of [320, 220, 120]) {
      const before = strict.mock.callCount();
      const page = await view.loadHistory({ messageLimit: 80, messageEnd: end });
      assert.equal(page.history.messageEnd, end);
      assert.ok(page.messages.at(-1).text.includes('long-history-' + (end - 3)));
      assert.ok(strict.mock.calls.slice(before).some(call => call.arguments[2]?.strict === true));
    }
    const after = [hydrations.mock.callCount() - initial[0], replays.mock.callCount() - initial[1]];
    assert.deepEqual(initial, [1, 1], 'one validated SQLite snapshot and one full native replay to open');
    assert.deepEqual(after, [0, 0], 'three prior pages use the existing validated snapshot');
    assert.equal(digestBytes - startingBytes, 3 * fs.statSync(row.path).size, 'shared reads hash each native file to verify fresh ownership');
    assert.ok(largestBuffer <= 64 * 1024, 'ownership checking never hydrates the native archive into memory');
    appendTask(row);
    await assert.rejects(view.loadHistory({messageLimit: 80, messageEnd: 100}), /账号|归属|登录/);
    await view.close();
  });
});


test('a newer private SQLite body invalidates older-page reuse even when the directory and Pi metadata still look ordinary', async t => {
  const f = await fixture(t), row = await f.native('changed-body');
  f.current = f.b;
  const view = await f.history.open(row.id, { historyPreview: true });
  const saved = await f.store.deviceHistory(row.id), indexed = await f.store.get(row.id);
  const { digest, savedAt, ...body } = saved;
  const changed = await f.store.saveDeviceHistory(row.id, { ...body, historyProtection: 'account',
    snapshot: { messages: [{ role: 'user', text: 'private newer body' }], tools: [] } },
  { expectedRevision: indexed.replicaRevision, expectedHistoryDigest: digest });
  assert.ok(changed.ok);
  await assert.rejects(view.loadHistory({ messageLimit: 80, messageEnd: 1 }), /账号|归属/);
  await view.close();
});

test('a late native ownership reply cannot return a cached page after the open account changes', async t => {
  const f = await fixture(t), row = await f.native('late-native-scope');
  f.current = f.b;
  const view = await f.history.open(row.id, { historyPreview: true });
  let entered, release;
  const checking = new Promise(resolve => { entered = resolve; });
  f.session.historyEntry = () => { entered(); return new Promise(resolve => { release = resolve; }); };
  const page = view.loadHistory({ messageLimit: 80, messageEnd: 1 });
  await checking;
  f.current = f.a;
  release({ ok: true, entry: row });
  await assert.rejects(page, /切换/);
  await view.close();
});


test('a stale native directory summary cannot certify same-length private edits during shared pagination', async t => {
  const f = await fixture(t), row = await f.native('same-length', false);
  const padding = JSON.stringify({ type: 'custom', customType: 'ordinary-padding', data: 'x'.repeat(512) });
  fs.appendFileSync(row.path, '\n' + padding + '\n');
  await f.history.backfill(row.id);
  f.current = f.b;
  const view = await f.history.open(row.id, { historyPreview: true });
  const original = fs.readFileSync(row.path, 'utf8');
  const privateBinding = JSON.stringify({ type: 'custom', customType: 'soduwork.task.binding',
    data: { taskId: 'private-id', taskTitle: 'Private task' } }).padEnd(padding.length, ' ');
  const changed = original.replace(padding, privateBinding);
  assert.equal(changed.length, original.length);
  fs.writeFileSync(row.path, changed);
  // The fixture intentionally keeps returning the same original directory row.
  // Authorization must still observe the changed native file bytes.
  await assert.rejects(view.loadHistory({ messageLimit: 80, messageEnd: 1 }), /账号|归属/);
  await view.close();
});


test('a new ordinary Pi turn refreshes a shared older page once when its verified bytes change', async t => {
  const f = await fixture(t), row = await f.native('new-ordinary-turn');
  f.current = f.b;
  const view = await f.history.open(row.id, { historyPreview: true });
  fs.appendFileSync(row.path, '\n' + JSON.stringify({ type: 'message', message: { role: 'user', content: 'third message' } }) + '\n');
  const replays = t.mock.method(require('../main/conversation/device-history-native.cjs'), 'read');
  const page = await view.loadHistory({ messageLimit: 80, messageEnd: 1 });
  assert.equal(page.history.totalMessages, 3);
  assert.equal(page.messages[0].text, 'Synthetic new-ordinary-turn');
  assert.equal(replays.mock.callCount(), 1);
  await view.close();
});
