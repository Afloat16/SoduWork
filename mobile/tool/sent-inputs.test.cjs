'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {IDBFactory} = require('fake-indexeddb');
const {createHarness} = require('./native-composer-harness.cjs');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5WqR8AAAAASUVORK5CYII=';
const files = [{name:'photo.png',type:'image/png',data:png}, {name:'note.txt',type:'text/plain',data:'YQ=='}];
function sentInputs(overrides = {}) {
  const context = vm.createContext({window:{}, ...overrides});
  const dir = process.env.SODUWORK_TEST_SHARED_DIR || path.resolve(__dirname,'../shared-conversation');
  vm.runInContext(readFileSync(path.join(dir,'sent-inputs.js'),'utf8'),context);
  return context.window.SoduWorkSentInputs;
}
test('remote attachment contracts survive enrichment and equal names stay in their receipt slots', () => {
  const api = sentInputs();
  const rows = [
    {name:'same.png',size:2,type:'image/png',image:'data:image/png;base64,AQ=='},
    {name:'same.png',size:3,type:'image/png',image:'data:image/png;base64,Ag=='},
    {name:'notes.txt',size:10,type:'text/plain',image:''},
  ];
  const original = {filename:'same.png',size:2,contentType:'image/png',id:'file-1',path:'sample/1',previewRef:'remote:1'};
  const second = {name:'same.png',size:3,id:'file-2',contentType:'image/png',ref:'opaque:two'};
  const document = {filename:'notes.txt',size:10,contentType:'text/plain',previewRef:'remote:open',id:'file-3'};
  const event = {seq:7,kind:'user',admissionKey:'receipt',attachments:[original,second,document]};
  const handle = {events:new Map([[7,event]]),sentInputs:new Map([['receipt',{inputs:rows}]])};
  const projected = api.project(handle,event);
  assert.equal(projected[0],original);
  assert.equal(projected[2],document);
  for (const key of Object.keys(second)) assert.equal(projected[1][key],second[key]);
  assert.equal(api.image(handle,projected[1].previewRef).data,'Ag==');
  assert.equal(api.image(handle,'mobile-sent:7:0'),null);
  event.attachments = [second,original,document];
  assert.equal(api.project(handle,event),event.attachments);
  event.attachments = [];
  assert.equal(api.image(handle,api.project(handle,event)[0].previewRef).data,'AQ==');
});
test('an oversized or unsupported raster remains a file label without storing original bytes', async () => {
  const widths = [];
  class Image { naturalWidth=800; naturalHeight=500; async decode() {} }
  const api = sentInputs({Image,Blob,URL:{createObjectURL:()=> 'blob:test',revokeObjectURL(){}},
    document:{createElement(){return {getContext:()=>({drawImage(){}}),toDataURL(){
      widths.push(this.width);return 'data:image/png;base64,'+'A'.repeat(165000);
    }};}}});
  const data = new Uint8Array([1,2,3]);
  const inputs = await api.prepare([{name:'big.png',type:'image/png',data},{name:'raw.tiff',type:'image/tiff',data}]);
  assert.deepEqual(widths,[640,384,256]);
  for (const item of inputs) {
    assert.equal(item.image,'');assert.equal(item.size,3);
    assert.deepEqual(Object.keys(item).sort(),['image','name','size','type']);
  }
});
function pixels(w) {
  w.Image = class { naturalWidth = 1; naturalHeight = 1; async decode() {} };
  w.HTMLCanvasElement.prototype.getContext = () => ({drawImage() {}});
  w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,' + png;
}
test('a streaming correction refreshes only its user attachment cards', async t => {
  let attachments = [{name:'first.txt',previewRef:'file:1'}];
  const f = await createHarness(t, {respond(method) {
    if (method === 'ready') return {scope:'owner',identity:'owner:device',taskId:'task',nativeComposer:true,locale:'zh-CN'};
    if (method === 'workflowPoll') return {ok:true,workflow:false,taskId:'task'};
    if (method === 'poll') return {ok:true,status:'running',last:2,items:[
      {seq:1,kind:'user',text:'Same message',attachments:[{name:'keep.txt',previewRef:'file:keep'}]},
      {seq:2,kind:'user',text:'Same message',attachments},
    ]};
  }});
  const rows = () => f.doc.querySelectorAll('.nmsg.user');
  const card = index => rows()[index]?.querySelector('[data-catt-message-file]');
  await f.until(() => card(1)?.dataset.cattMessageFile === 'file:1');
  const unchanged = card(0), currentRow = rows()[1];
  attachments = [{name:'first.txt',previewRef:'file:corrected'}];
  f.w.SoduWorkMobileSession.refreshHistory();
  await f.until(() => card(1)?.dataset.cattMessageFile === 'file:corrected');
  assert.equal(rows()[1],currentRow);
  assert.equal(card(0),unchanged);
  attachments = [];
  f.w.SoduWorkMobileSession.refreshHistory();
  await f.until(() => !rows()[1]?.querySelector('.nuser-atts'));
  assert.equal(rows()[1],currentRow);
  assert.equal(card(0),unchanged);
});
test('native picker sends text, photo and file; stop and a fresh view retain only the owning turn', async t => {
  const task = 'media-task', db = new IDBFactory();
  const items = [], text = 'Same message';
  let status = 'idle';
  async function start(owner, existing) {
    const f = await createHarness(t, {indexedDB:db, respond(method, args) {
      if (method === 'ready') return {scope:owner,identity:owner + ':device',taskId:existing ? task : '',nativeComposer:true,locale:'zh-CN'};
      if (method === 'workflowPoll') return {ok:true,workflow:false,taskId:task};
      if (method === 'send' || method === 'say') {
        const seq = items.length+1, key = seq === 1 ? 'dispatch:original' : 'comment:second';
        assert.deepEqual(args.files.map(row => row.name), seq === 1 ? ['photo.png','note.txt'] : ['separate.txt']);
        items.push({seq,kind:'user',text:args.text,round:seq,admissionKey:key});
        status = 'running';
        return {ok:true,taskId:task,...(seq === 1 ? {} : {admissionKey:key})};
      }
      if (method === 'stop') {status = 'stopped'; return {ok:true};}
      if (method === 'poll') return {ok:true,items:items.filter(row => row.seq > (args.since||0)),status,
        canStop:true,canSend:true,last:items.length,seq:items.length,engine:'pi',runnerId:'fixture-pc'};
    }});
    pixels(f.w);
    return f;
  }
  const list = f => [...f.doc.querySelectorAll('.nmsg.user')].map(node =>
    [...node.querySelectorAll('.nuser-atts b')].map(file => file.textContent));
  const send = async (f,batch) => {
    await f.command({action:'files',files:batch});
    await f.until(() => f.latest().chips.length === batch.length);
    await f.command({action:'edit',edit:Date.now(),text,start:text.length,end:text.length});
    await f.command({action:'click',id:f.latest().toolbar.find(row => row.slot === 'send').id});
  };
  const live = await start('owner-a',false);
  await send(live,files);
  try {
    await live.until(() => live.doc.querySelector('.nuser-att-thumb img:not([hidden])'));
  } catch (error) {
    const ref = live.w.NativeChat.sessionInfo().ref;
    const {snapshot} = await live.w.soduWorkAPI.conversationSession.snapshot(ref);
    throw new Error('Inline thumbnail missing: ' + JSON.stringify({
      messages: snapshot.messages.map(row => row.attachments),
      rendered: list(live),
      state: live.doc.querySelector('[data-catt-message-image]')?.dataset.cattThumbState,
    }), {cause:error});
  }
  assert.deepEqual(list(live),[['photo.png','note.txt']]);
  const api = live.w.soduWorkAPI.conversationSession, ref = live.w.NativeChat.sessionInfo().ref;
  await api.cancel(ref);
  await live.until(() => live.doc.documentElement.dataset.remoteStatus === 'stopped');
  assert.deepEqual(list(live),[['photo.png','note.txt']]);
  await send(live,[{...files[1],name:'separate.txt'}]);
  await live.until(() => items.length === 2 && live.doc.documentElement.dataset.remoteStatus === 'running');
  await live.until(() => list(live)[1]?.length === 1);
  await live.close();
  status = 'stopped';
  const reopened = await start('owner-a',true);
  await reopened.until(() => list(reopened).length === 2);
  await reopened.until(() => reopened.doc.querySelector('.nuser-att-thumb img:not([hidden])'));
  assert.deepEqual(list(reopened),[['photo.png','note.txt'],['separate.txt']]);
  reopened.doc.querySelector('[data-catt-message-image]').click();
  await reopened.until(() => reopened.doc.querySelector('.catt-preview-body img'));
  assert.equal(reopened.doc.querySelector('.catt-preview-body img').src,'data:image/png;base64,'+png);
  await reopened.close();
  const other = await start('owner-b',true);
  assert.deepEqual(list(other),[[],[]]);
});
