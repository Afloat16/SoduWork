'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function fixture(extra = {}) {
  const window = {addEventListener() {}, ...extra};
  const sandbox = {window, globalThis: window, console};
  vm.createContext(sandbox);
  for (const file of ['../../client/components/panels/chat-dom-patch.js', '../../client/components/panels/panels-chat-tools.js', '../shared-conversation/tool-viewer.js']) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, file), 'utf8'), sandbox);
  }
  return {window, viewer: window.SoduWorkMobileToolViewer};
}

test('shared PC tool identification opens read, write and edit receipts, not command summaries', () => {
  const {viewer, window} = fixture();
  assert.equal(window.ChatTools.openSide, viewer.openTool);
  assert.equal(viewer.payload({id:'a',name:'read',state:'done',args:{path:'notes.txt'},result:'原始读取内容'}).sections[0].text, '原始读取内容');
  const write = viewer.payload({id:'b',name:'write',state:'done',args:{path:'app.js',content:'<script>unsafe()</script>'},result:'written'});
  assert.equal(write.sections[0].text, '<script>unsafe()</script>');
  assert.equal(write.receipt, 'written');
  assert.equal(viewer.payload({name:'bash',args:{command:'node x.js'},state:'done',result:'out'}), null);
});

test('path-only write remains a receipt and cannot invent source; empty written source is retained', () => {
  const {viewer} = fixture();
  const sparse = viewer.payload({name:'write',args:{path:'report.js'},state:'done',result:'Successfully wrote 123 bytes'});
  assert.equal(sparse.sections.length, 0);
  assert.equal(sparse.receipt, 'Successfully wrote 123 bytes');
  const empty = viewer.payload({name:'write',args:{path:'empty.txt',content:''},state:'done'});
  assert.equal(empty.sections.length, 1); assert.equal(empty.sections[0].text, '');
});

test('multiple edit operations retain distinct snippets and bounded long receipts', () => {
  const {viewer} = fixture();
  const edit = viewer.payload({name:'edit',args:{path:'a.js',edits:[{oldText:'a',newText:'b'},{oldText:'c',newText:'d'}]},state:'done'});
  assert.equal(edit.sections.length, 2);
  assert.equal(edit.sections[0].before, 'a'); assert.equal(edit.sections[1].after, 'd');
  const read = viewer.payload({name:'read',args:{path:'a.txt'},state:'running',partial:'x'.repeat(250000),result:'stale'});
  assert.equal(read.sections[0].text.length, 240000);
  assert.equal(read.sections[0].truncated, true); assert.equal(read.running, true);
});

test('process file resolution requires one exact path within this task, without basename fallback', () => {
  const {viewer} = fixture();
  const rows = [{taskId:'task-a',artifactId:'1',relative:'images/a.png'}, {taskId:'task-b',artifactId:'2',relative:'a.png'}];
  assert.equal(viewer.matchFile('a.png', rows, 'task-a'), null);
  assert.equal(viewer.matchFile('./images/a.png', rows, 'task-a').artifactId, '1');
  assert.equal(viewer.matchFile('images\\a.png', rows, 'task-a').artifactId, '1');
  assert.equal(viewer.matchFile('images/a.png', [...rows, {...rows[0],artifactId:'3'}], 'task-a'), null);
  assert.equal(viewer.matchFile('images/a.png', rows, ''), null);
  for (const value of ['../images/a.png','images/../a.png','https://x/a.png','file:///a.png','%2e%2e/a.png','//server/a.png','a.png?x']) {
    assert.equal(viewer.normalizePath(value), '');
  }
});

test('image payloads exclude SVG, URLs, corrupt base64 and oversized data', () => {
  const {viewer} = fixture();
  assert.equal(viewer.imageSource({ok:true,mimeType:'image/png',data:'AQID'}), 'data:image/png;base64,AQID');
  for (const result of [{mimeType:'image/svg+xml',data:'AQID'}, {mimeType:'image/png',data:'https://x'},
    {mimeType:'image/png',data:'a==='}, {ok:false,mimeType:'image/png',data:'AQID'},
    {mimeType:'image/png',data:'A'.repeat(24 * 1024 * 1024)}]) assert.throws(() => viewer.imageSource(result), /图片/);
});

class Element {
  constructor(tag) {this.tagName=tag;this.children=[];this.handlers={};this.attributes={};this.style={};this.isConnected=true;this.textContent='';}
  append(...items) {this.children.push(...items);}
  replaceChildren(...items) {this.children=items;}
  setAttribute(name,value) {this.attributes[name]=value;}
  removeAttribute(name) {delete this.attributes[name];}
  addEventListener(name,handler) {this.handlers[name]=handler;}
  showModal() {this.modal=true;}
  close() {this.modal=false;}
  remove() {this.isConnected=false;}
  focus() {this.focused=true;}
  find(className) {return this.className===className?this:this.children.map(child=>child.find?.(className)).find(Boolean);}
}

test('closing the sheet while attachment read is pending discards the late response', async () => {
  const body=new Element('body'), prior=new Element('button'); let resolveFiles, reads=0, unsubscribed=0;
  const session={snapshot:async()=>({snapshot:{cloudHandoff:{taskId:'task'}}}),processFiles:()=>new Promise(resolve=>{resolveFiles=resolve;}),artifactAction:async()=>{reads++;return {};},onEvent:()=>()=>unsubscribed++};
  const {viewer}=fixture({document:{body,activeElement:prior,createElement:tag=>new Element(tag)},
    NativeChat:{sessionInfo:()=>({ref:'view',sessionId:'task'})},soduWorkAPI:{conversationSession:session}});
  assert.equal(viewer.openTool({id:'tool',name:'read',args:{path:'image.png'},state:'done',result:'Read image file'}),true);
  const root=body.children[0]; assert.equal(root.modal,true);
  root.find('mtv-file-button').handlers.click();
  await new Promise(resolve=>setImmediate(resolve));
  viewer.close();
  resolveFiles([{taskId:'task',artifactId:'image',relative:'image.png'}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,0); assert.equal(root.isConnected,false); assert.equal(prior.focused,true); assert.equal(unsubscribed,1);
});


test('a new view uses the authoritative task binding and bounds current file text', async () => {
  const body=new Element('body'); let requested;
  const session={snapshot:async()=>({snapshot:{cloudHandoff:{taskId:'accepted-task'}}}),
    processFiles:async()=>[{taskId:'accepted-task',artifactId:'doc',relative:'report.txt'}],
    artifactAction:async(ref,id,action)=>{requested={ref,id,action};return {ok:true,text:'x'.repeat(250000)};},onEvent:()=>()=>{}};
  const {viewer}=fixture({document:{body,activeElement:new Element('button'),createElement:tag=>new Element(tag)},
    NativeChat:{sessionInfo:()=>({ref:'mobile-view:new',sessionId:'mobile-view:new'})},soduWorkAPI:{conversationSession:session}});
  viewer.openTool({id:'tool',name:'write',args:{path:'report.txt'},state:'done',result:'wrote'});
  const root=body.children[0];root.find('mtv-file-button').handlers.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(requested,{ref:'mobile-view:new',id:'doc',action:'read'});
  assert.equal(root.find('mtv-file-body').find('mtv-code').textContent.length,240000);
  viewer.close();
});

test('a sparse completed receipt automatically reads its exact synchronized file without another click', async () => {
  const body=new Element('body'); let reads=0;
  const session={snapshot:async()=>({snapshot:{cloudHandoff:{taskId:'task'}}}),
    processFiles:async()=>[{taskId:'task',artifactId:'file',relative:'index.html'}],
    artifactAction:async(ref,id,action)=>{assert.equal(id,'file');assert.equal(action,'read');reads++;return {ok:true,text:'<h1>Saved result</h1>'};},onEvent:()=>()=>{}};
  const {viewer}=fixture({document:{body,activeElement:new Element('button'),createElement:tag=>new Element(tag)},
    NativeChat:{sessionInfo:()=>({ref:'view'})},soduWorkAPI:{conversationSession:session}});
  viewer.openTool({id:'tool',name:'write',args:{path:'index.html'},state:'done',result:'Successfully wrote 23 bytes'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);
  assert.equal(body.children[0].find('mtv-file-body').find('mtv-code').textContent,'<h1>Saved result</h1>');
  assert.equal(body.children[0].find('mtv-receipt').open,undefined,'original receipt stays collapsed');
  viewer.close();
});
