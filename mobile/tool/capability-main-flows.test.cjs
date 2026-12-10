'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHarness}=require('./native-composer-harness.cjs');
const flatten=rows=>(rows||[]).flatMap(row=>[row,...flatten(row.children)]);

test('a generated PC plugin exposes installation instead of a generic ZIP preview',async t=>{
  const f=await createHarness(t,{respond(method,args){
    if(method==='ready')return {scope:'fixture:owner',identity:'fixture:owner:device',taskId:'plugin-task',nativeComposer:true,locale:'zh-CN',executionMode:'cloud'};
    if(method==='workflowPoll')return {ok:true,workflow:false,taskId:args.taskId};
    if(method==='poll')return {ok:true,status:'done',runnerId:'fixture-pc',seq:2,last:2,items:[
      {seq:1,kind:'user',text:'制作摘要插件',at:'2026-11-06T00:00:00Z'},
      {seq:2,kind:'say',text:'插件草稿已生成，请确认安装。',at:'2026-11-06T00:00:02Z'},
    ]};
    if(method==='artifacts')return [{id:'draft-1',filename:'soduwork-plugin-draft.json',role:'output',contentType:'application/json',size:100}];
    if(method==='delivery')return {state:'synced',delivery:{id:'bundle',kind:'bundle',filename:'plugin.zip',files:[{path:'soduwork-plugin-draft.json',size:100},{path:'.soduwork/delivery.json',size:10}]}};
    if(method==='pluginDraft')return {cancelled:true};
  }});
  const action = '[data-install-plugin-draft],[data-mobile-review-plugin-draft]';
  await f.until(()=>f.doc.querySelector(action));
  const button = f.doc.querySelector(action);
  const legacy = button.hasAttribute('data-install-plugin-draft');
  await f.until(()=>button.textContent === (legacy ? '检查并安装' : '检查插件草稿'));
  assert.equal(f.doc.querySelectorAll(action).length,1);
  assert.ok(!f.doc.querySelector('[data-mobile-delivery-preview]'));
  button.click();
  await f.until(()=>f.calls.some(x=>x.method==='pluginDraft'));
  assert.deepEqual(f.calls.find(x=>x.method==='pluginDraft').args,{taskId:'plugin-task',attachmentId:'draft-1'});
  assert.ok(!f.calls.some(x=>['openDelivery','workAction','send','say'].includes(x.method)));
  assert.deepEqual(f.errors,[]);
});

const formCases = ['requirement','automation'].flatMap(kind =>
  ['menu','catalog'].map(entry => ({kind,entry})));
for (const {kind,entry} of formCases) test(`native ${entry} ${kind} selection opens the real PC form and creates exactly once`,async t=>{
  const f=await createHarness(t,{respond(method,args){
    if(method!=='workForm')return;
    if(args.operation.startsWith('parse'))return {title:'主流程测试',note:'整理本周进展',checklist:['包含三个要点']};
    if(args.operation==='executionOptions')return {substrates:[{key:'runner:fixture-pc:pi',name:'测试电脑 Pi',cli:'pi',available:true}],repos:[],methods:[]};
    if(args.operation==='preflightAutomation')return {state:'ready',message:'执行条件已就绪'};
    if(args.operation==='createRequirement')return {...args.body,id:args.body.id||args.body.taskId};
    if(args.operation==='createAutomation')return {...args.body,id:'schedule-main-flow'};
    return {ok:true,items:[],mates:[]};
  }});
  await f.command({action:'edit',edit:1,text:kind==='automation'?'每天上午9点整理本周进展':'整理本周进展',start:0,end:0});
  if(entry==='catalog'){
    const shortcut=f.latest().quickActions.find(x=>x.group===kind && x.slot==='list');
    await f.command({action:'quick',id:shortcut.id});
  } else await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='more').id});
  await f.until(()=>f.latest().panels.length>0);
  const options=flatten(f.latest().panels.at(-1).nodes);
  const choice=entry==='catalog'?options.find(x=>x.slot==='create'):options.find(x=>x.title===(kind==='automation'?'创建自动化':'新建需求'));
  assert.ok(choice);
  await f.command({action:'click',id:choice.id});
  await f.until(()=>f.w.SoduWorkMobileComposerActions.selected()==='work.'+kind+'.create');
  assert.ok(!f.calls.some(x=>['workAction','send','workForm'].includes(x.method)));
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='send').id});
  const selector=kind==='automation'?'[data-waz-save]':'#cpCreate';
  const operation=kind==='automation'?'createAutomation':'createRequirement';
  await f.until(()=>f.doc.querySelector(selector)&&f.calls.some(x=>x.args.operation===(kind==='automation'?'parseAutomation':'parseRequirement')));
  assert.ok(!f.calls.some(x=>x.args.operation===operation));
  assert.ok(!f.doc.querySelector('[data-mobile-delivery-status]'));
  if(kind==='automation'){
    const enabled=f.doc.querySelector('input[name="enabled"]');
    assert.equal(enabled.disabled,false);enabled.checked=true;
    enabled.dispatchEvent(new f.w.Event('change',{bubbles:true}));
    assert.ok(f.doc.querySelector('select[name="assigneeId"]'));
  } else assert.ok(f.doc.querySelector('#cpTitle'));
  f.doc.querySelector(selector).click();
  await f.until(()=>f.calls.some(x=>x.args.operation===operation));
  await f.until(()=>f.doc.body.textContent.includes(kind==='automation'?'自动化已创建':'需求已创建'));
  const writes=f.calls.filter(x=>x.args.operation===operation);
  assert.equal(writes.length,1);
  if(kind==='automation')assert.equal(writes[0].args.body.enabled,true);
  assert.ok(!f.calls.some(x=>['send','say','workAction'].includes(x.method)));
  assert.deepEqual(f.errors,[]);
});
