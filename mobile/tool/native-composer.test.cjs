'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const {JSDOM} = require('jsdom');
const source = fs.readFileSync(path.join(__dirname,'../shared-conversation/native-composer.js'),'utf8');
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
async function fixture(t) {
  const dom = new JSDOM(`<main class="nchat"><section class="nchat-footin"><button class="mobile-library-button">资料库</button>
    <div class="nbox work-composer"><div id="nchatAtts"></div><textarea id="nchatInput" placeholder="接着说…"></textarea>
    <button id="nchatMore">添加</button><div id="nchatMorePop" hidden><button id="nchatFilePick">文件和图片</button></div>
    <button class="mobile-execution-location-button">工作电脑</button><div class="mobile-execution-menu" hidden></div>
    <div id="nchatModel"><button>模型</button><div class="nmodel-pop" hidden></div></div><button id="nchatRuntime">Pi</button>
    <button id="nchatSend" title="发送">发送</button><input type="file" id="nchatFile" hidden multiple></div></section><div id="messages"></div></main>`,
    {runScripts:'outside-only',pretendToBeVisual:true,url:'https://fixture.invalid'});
  const w = dom.window, calls = [], states = [], commands = new Set(), notices = [];
  let block, fail = false;
  w.petSay = value => notices.push(value);
  w.SoduWorkMobileBridge = {listen(fn){commands.add(fn);return()=>commands.delete(fn);},async call(method,args){
    calls.push({method,args});
    if(method === 'composerView') {states.push(JSON.parse(JSON.stringify(args)));if(fail)throw Error('offline');if(block)await block;}
    return {ok:true};
  }};
  w.eval(source);w.SoduWorkNativeComposer.start();
  t.after(()=>{w.dispatchEvent(new w.Event('pagehide'));w.close();});
  const command = async args => {for(const fn of commands)await fn({event:'composer-command',...args});await pause(35);};
  await pause(40);
  return {w,calls,states,notices,command,latest:()=>states.at(-1),block(value){block=value;},fail(value){fail=value;}};
}
test('native runtime artwork follows the desktop registry across versions',async t=>{
  const f = await fixture(t);
  const button = f.w.document.querySelector('#nchatRuntime');
  const runtime = () => f.latest().toolbar.find(row => row.slot === 'runtime');
  for (const [brand, file] of [['codex','chatgpt.svg'], ['codex','codex.svg'], ['kimi','kimi.svg'], ['harness2','']]) {
    f.w.AgentBrand = {canonical: value => value, ICONS: file ? {[brand]: 'assets/agent-brands/' + file} : {}};
    button.dataset.agentBrand = brand;
    button.textContent = brand + file;
    await f.command({action:'refresh'});
    assert.equal(runtime().brand, brand);
    assert.equal(runtime().brandFile, file);
  }
});
test('native editor carries Chinese composition and selection through existing input events',async t=>{
  const f=await fixture(t),input=f.w.document.querySelector('textarea'),events=[];
  for(const kind of ['compositionstart','input','compositionend']) input.addEventListener(kind,e=>events.push([kind,e.isComposing]));
  await f.command({action:'edit',edit:1,text:'你好',start:2,end:2,composing:true});
  assert.equal(input.value,'你好');assert.equal(input.selectionStart,2);
  await f.command({action:'edit',edit:2,text:'你好世界',start:4,end:4,composing:false});
  assert.deepEqual(events.map(v=>v[0]),['compositionstart','input','input','compositionend']);
  assert.equal(f.latest().text,'你好世界');assert.equal(f.latest().edit,2);
  await f.command({action:'edit',edit:1,text:'旧响应',start:0,end:0});
  assert.equal(input.value,'你好世界');
});
test('restoration and send clearing use the original textarea without replacing its element',async t=>{
  const f=await fixture(t),input=f.w.document.querySelector('textarea');
  input.value='恢复草稿';await pause(35);assert.equal(f.latest().text,'恢复草稿');
  let sent='';f.w.document.querySelector('#nchatSend').onclick=()=>{sent=input.value;input.value='';};
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='send').id});
  assert.equal(sent,'恢复草稿');assert.equal(f.latest().text,'');assert.equal(f.w.document.querySelector('textarea'),input);
});
test('disabled, removed and unregistered controls cannot be activated',async t=>{
  const f=await fixture(t);let count=0;
  const send=f.w.document.querySelector('#nchatSend');send.onclick=()=>count++;
  const id=f.latest().toolbar.find(x=>x.slot==='send').id;
  send.disabled=true;await f.command({action:'click',id});
  send.remove();await f.command({action:'click',id});await f.command({action:'click',id:'99999'});
  assert.equal(count,0);assert.equal(f.notices.length,3);
});

test('only an idle send blocked by its model catalog projects its localized reason', async t => {
  const f = await fixture(t);
  const chat = f.w.document.querySelector('.nchat');
  const send = chat.querySelector('#nchatSend');
  const reason = '暂无可用模型，请检查模型配置后重试；输入已保留。';
  const localized = 'No models are available. Check the model settings and retry. Your draft has been kept.';
  send.disabled = true;
  send.setAttribute('aria-label', localized);
  chat.dataset.modelCatalogBlocked = 'true';
  chat.dataset.modelCatalogReason = reason;
  await pause(35);
  assert.equal(f.latest().modelBlockReason, localized);
  for (const [attribute, value] of [['aria-busy', 'true'], ['data-mobile-send-blocked', ''], ['class', 'stop']]) {
    send.setAttribute(attribute, value);
    await pause(35);
    assert.equal(f.latest().modelBlockReason, '');
    send.removeAttribute(attribute);
    await pause(35);
    assert.equal(f.latest().modelBlockReason, localized);
  }
  chat.dataset.modelCatalogBlocked = 'false';
  await pause(35);
  assert.equal(f.latest().modelBlockReason, '');
  chat.dataset.modelCatalogBlocked = 'true';
  send.disabled = false;
  await pause(35);
  assert.equal(f.latest().modelBlockReason, '');
});

test('one projection reads ancestor styles once and clicks recheck changed visibility',async t=>{
  const f=await fixture(t),reads=new Map(),original=f.w.getComputedStyle.bind(f.w);
  f.w.getComputedStyle=node=>{reads.set(node,(reads.get(node)||0)+1);return original(node);};
  f.w.document.querySelector('textarea').value='refresh';
  await pause(35);
  assert.ok(reads.size>0);
  assert.ok([...reads.values()].every(count=>count===1));
  const send=f.w.document.querySelector('#nchatSend'),id=f.latest().toolbar.find(row=>row.slot==='send').id;
  let clicks=0;send.onclick=()=>clicks++;
  send.parentElement.style.display='none';
  await f.command({action:'click',id});
  assert.equal(clicks,0);
  assert.ok(f.notices.some(value=>value.includes('操作已变化')));
});
test('model menus preserve disabled choices, thinking switch, selection and search',async t=>{
  const f=await fixture(t),pop=f.w.document.querySelector('.nmodel-pop');
  pop.innerHTML='<input aria-label="搜索模型"><button aria-selected="true">模型甲</button><button disabled>不可用</button><input type="checkbox" aria-label="思考模式">';pop.hidden=false;
  await pause(35);
  const rows=f.latest().panels[0].nodes;
  assert.equal(rows[1].selected,true);assert.equal(rows[2].disabled,true);
  await f.command({action:'value',id:rows[0].id,value:'甲'});assert.equal(pop.querySelector('input').value,'甲');
  await f.command({action:'click',id:rows[3].id});assert.equal(pop.querySelector('[type=checkbox]').checked,true);
});
test('coalesces updates and does not observe streamed messages or send unchanged state',async t=>{
  const f=await fixture(t),before=f.states.length;let release;
  f.block(new Promise(resolve=>release=resolve));
  const input=f.w.document.querySelector('textarea');input.value='first';await pause(35);
  for(let i=0;i<500;i++)input.value=String(i);
  await pause(35);assert.equal(f.states.length,before+1);
  f.block(null);release();await pause(35);assert.equal(f.states.length,before+2);assert.equal(f.latest().text,'499');
  f.w.document.querySelector('#messages').textContent='streamed token';await pause(35);assert.equal(f.states.length,before+2);
});
test('attachment and plugin controls retain their original handlers',async t=>{
  const f=await fixture(t),tray=f.w.document.querySelector('#nchatAtts');
  tray.innerHTML='<div>材料.pdf<button data-catt-remove="0" title="移除材料.pdf">×</button></div>';
  let removed=0;tray.querySelector('button').onclick=()=>{removed++;tray.replaceChildren();};await pause(35);
  const id=f.latest().chips[0].children.find(x=>x.kind==='button').id;
  await f.command({action:'click',id});assert.equal(removed,1);assert.deepEqual(f.latest().chips,[]);
});
test('streaming stop remains available and composition cannot accidentally submit',async t=>{
  const f=await fixture(t),button=f.w.document.querySelector('#nchatSend');let clicks=0;button.onclick=()=>clicks++;
  await f.command({action:'edit',edit:1,text:'拼',start:1,end:1,composing:true});
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='send').id});assert.equal(clicks,0);
  await f.command({action:'edit',edit:2,text:'拼音',start:2,end:2,composing:false});
  button.title='停止生成';button.classList.add('stop');await pause(35);
  assert.equal(f.latest().toolbar.find(x=>x.slot==='send').stop,true);
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='send').id});assert.equal(clicks,1);
});

test('parameterised plugin chip exposes both edit and remove, with exact command receipts',async t=>{
  const f=await fixture(t),root=f.w.document.querySelector('.nbox');
  root.insertAdjacentHTML('afterbegin','<div class="nplugin-strip"><span role="button" title="调整参数">插件<button title="移除插件">×</button></span></div>');
  let edited=0,removed=0;
  root.querySelector('[role=button]').onclick=()=>edited++;
  root.querySelector('[title=移除插件]').onclick=e=>{e.stopPropagation();removed++;};
  await pause(35);
  const choices=f.latest().chips;
  assert.equal(choices.length,2);
  await f.command({action:'click',id:choices.find(x=>x.label==='调整参数').id,commandId:'edit-plugin'});
  await f.command({action:'click',id:choices.find(x=>x.label==='移除插件').id,commandId:'remove-plugin'});
  assert.equal(edited,1);assert.equal(removed,1);
  assert.deepEqual(f.calls.filter(x=>x.method==='composerAck').map(x=>x.args.commandId),['edit-plugin','remove-plugin']);
  await f.command({action:'click',id:'removed',commandId:'stale'});
  assert.match(f.calls.filter(x=>x.method==='composerAck').at(-1).args.error,/操作已变化/);
});
