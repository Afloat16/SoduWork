'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHarness}=require('./native-composer-harness.cjs');
function flatten(rows){return (rows||[]).flatMap(row=>[row,...flatten(row.children)]);}
test('historical hydration has a visible progress surface even when the renderer owns an empty list',async t=>{
  let finish;
  const f=await createHarness(t,{respond:async(method,args)=>{
    if(method==='ready')return {scope:'fixture:owner',identity:'fixture:owner:device',taskId:'long-history',nativeComposer:true,locale:'zh-CN',executionMode:'cloud'};
    if(method==='workflowPoll')return {ok:true,workflow:false,taskId:args.taskId};
    if(method==='poll'){
      if(!args.since)return {ok:true,status:'done',seq:2000,last:1000,hasMore:true,items:[{seq:1000,kind:'user',text:'历史'}]};
      return new Promise(resolve=>{finish=resolve;});
    }
  }});
  await f.until(()=>finish && f.doc.querySelector('#mobileHistoryRecovery'));
  const notice=f.doc.querySelector('#mobileHistoryRecovery');
  assert.equal(notice.getAttribute('role'),'status');assert.match(notice.textContent,/恢复历史记录.*50%/);
  assert.ok(!notice.closest('#nchatList'),'renderer must not remove the loading surface');
  finish({ok:true,status:'done',seq:2000,last:2000,hasMore:false,items:[{seq:2000,kind:'say',text:'完整回复'}]});
  await f.until(()=>!f.doc.querySelector('#mobileHistoryRecovery'));
  assert.ok(!f.calls.some(x=>['send','say','stop'].includes(x.method)));
});
test('real PC controller boots in the mobile adapter and exposes all primary input controls',async t=>{
  const f=await createHarness(t);
  assert.deepEqual(f.latest().toolbar.map(x=>x.slot),['more','location','model','runtime','send']);
  await f.command({action:'edit',edit:1,text:'测试原生输入',start:6,end:6,composing:false});
  assert.equal(f.doc.querySelector('#nchatInput').value,'测试原生输入');
  assert.ok(f.calls.some(x=>x.method==='draft'&&x.args.text==='测试原生输入'));
  assert.ok(!f.calls.some(x=>['send','say','stop'].includes(x.method)));
});
test('real model, runner and more menus remain reachable through native action tokens',async t=>{
  const f=await createHarness(t);
  for(const slot of ['model','runtime','location','more']){
    await f.command({action:'click',id:f.latest().toolbar.find(row=>row.slot===slot).id});
    await f.until(()=>f.latest().panels.length>0);
    assert.ok(flatten(f.latest().panels.at(-1).nodes).some(row=>row.kind==='button'),slot+' must expose real actionable choices');
    await f.command({action:'close'});
  }
  assert.deepEqual(f.errors, [], 'closing native menus must not throw in shared document key handlers');
  assert.ok(!f.calls.some(x=>['send','say','stop'].includes(x.method)));
});
test('slash and colleague menus remain available and a hash stays ordinary input',async t=>{
  const f=await createHarness(t);
  // jsdom has no layout. The native projection keeps a measured composer
  // off-screen; the desktop teammate picker closes on a zero-width anchor.
  const host = f.doc.querySelector('.nbox.work-composer');
  const width = Number.parseFloat(f.w.getComputedStyle(host).width);
  assert.ok(width > 0);
  host.getBoundingClientRect = () => new f.w.DOMRect(-10000, 0, width, 60);
  for(const [edit,text] of [[1,'/'],[2,'@']]){
    await f.command({action:'edit',edit,text,start:1,end:1,composing:false});
    await f.until(()=>f.latest().panels.length>0);
    assert.ok(f.latest().panels.at(-1).nodes.length>0,text+' palette must remain visible');
    await f.command({action:'close'});
  }
  await f.command({action:'edit',edit:3,text:'#',start:1,end:1,composing:false});
  assert.equal(f.doc.querySelector('#nchatInput').value,'#');
  assert.equal(f.latest().panels.length,0);
  assert.ok(!f.calls.some(call => call.method === 'skills'));
});

test('real send/continue/stop preserves chosen runner and model, attachments and receipt identity',async t=>{
  let status='running',round=0;const events=[];
  const f=await createHarness(t,{respond(method,args){
    if(method==='send'||method==='say'){round++;events.push({kind:'user',seq:round,text:args.text,at:new Date().toISOString()});return {ok:true,taskId:'fixture-task',messageId:args.messageId};}
    if(method==='poll')return {ok:true,items:events,seq:round,last:round,canSend:true,status,round,...(status==='stopped'?{finishedAt:new Date().toISOString()}:{})};
    if(method==='stop'){status='stopped';return {ok:true};}
  }});
  const clickSlot=async slot=>f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot===slot).id});
  await clickSlot('location');
  await f.until(()=>flatten(f.latest().panels.at(-1)?.nodes).some(x=>x.label?.includes('fixture-cloud')));
  const cloud=flatten(f.latest().panels.at(-1).nodes).find(x=>x.kind==='button'&&x.label?.includes('fixture-cloud'));
  await f.command({action:'click',id:cloud.id});
  await clickSlot('model');
  await f.until(()=>flatten(f.latest().panels.at(-1)?.nodes).some(x=>x.label?.includes('测试模型乙')));
  await f.command({action:'click',id:flatten(f.latest().panels.at(-1).nodes).find(x=>x.kind==='button'&&x.label?.includes('测试模型乙')).id});
  await f.command({action:'files',files:[{name:'验收.txt',type:'text/plain',data:Buffer.from('附件内容').toString('base64')}]});
  await f.until(()=>f.latest().chips.length>0);
  const chips=flatten(f.latest().chips);
  assert.ok(chips.some(x=>x.kind==='button'&&/移除|删除/.test(x.label)),'attachment can be removed');
  await f.command({action:'edit',edit:1,text:'发送验收',start:4,end:4,composing:false});
  await clickSlot('send');
  await f.until(()=>f.calls.some(x=>x.method==='send'));
  const request=f.calls.find(x=>x.method==='send').args;
  assert.equal(request.text,'发送验收');assert.equal(request.model,'model-b');
  assert.equal(request.targetRunnerId,'fixture-cloud');assert.equal(request.targetRunnerKind,'cloud');
  assert.equal(request.files[0].name,'验收.txt');assert.equal(Buffer.from(request.files[0].data,'base64').toString(),'附件内容');
  assert.ok(request.messageId);
  await f.until(()=>f.latest().toolbar.find(x=>x.slot==='send').stop);
  await clickSlot('send');
  await f.until(()=>f.calls.some(x=>x.method==='stop'));
  try {await f.until(()=>!f.latest().toolbar.find(x=>x.slot==='send').stop);}
  catch(error){error.message+='; '+JSON.stringify({toolbar:f.latest().toolbar,button:f.doc.querySelector('#nchatSend').outerHTML,calls:f.calls.slice(-6),notice:f.doc.querySelector('#conversationNotice').textContent});throw error;}
  await f.command({action:'edit',edit:2,text:'继续验收',start:4,end:4,composing:false});
  await clickSlot('send');
  await f.until(()=>f.calls.some(x=>x.method==='say'));
  const continuation=f.calls.find(x=>x.method==='say').args;
  assert.equal(continuation.taskId,'fixture-task');assert.equal(continuation.text,'继续验收');
  assert.notEqual(continuation.messageId,request.messageId);
  assert.deepEqual(f.errors,[]);
});

test('rejected send restores the original text and allows an explicit retry',async t=>{
  let accept=false;
  const f=await createHarness(t,{respond(method){if(method==='send')return accept?{ok:true,taskId:'fixture-task'}:{ok:false,delivery:'rejected',reason:'测试服务暂不可用'};}});
  await f.command({action:'edit',edit:1,text:'失败保留草稿',start:6,end:6,composing:false});
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='send').id});
  await f.until(()=>f.calls.some(x=>x.method==='send'));
  await f.until(()=>f.latest().text==='失败保留草稿');
  assert.equal(f.doc.querySelector('#nchatInput').value,'失败保留草稿');
  accept=true;
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='send').id});
  await f.until(()=>f.calls.filter(x=>x.method==='send').length===2);
  assert.equal(f.calls.filter(x=>x.method==='send')[1].args.text,'失败保留草稿');
});

test('native work action selection remains visible and removable without dispatching work',async t=>{
  const f=await createHarness(t);
  await f.command({action:'edit',edit:1,text:'/',start:1,end:1,composing:false});
  await f.until(()=>flatten(f.latest().panels.at(-1)?.nodes).some(x=>x.kind==='button'&&x.label?.includes('新建需求')));
  const choice=flatten(f.latest().panels.at(-1).nodes).find(x=>x.kind==='button'&&x.label?.includes('新建需求'));
  await f.command({action:'click',id:choice.id});
  await f.until(()=>f.latest().chips.length>0);
  assert.ok(JSON.stringify(f.latest().chips).includes('新建需求'));
  assert.equal(f.latest().chips[0].kind,'chip');
  assert.equal(f.latest().chips[0].title,'新建需求');
  const remove=flatten(f.latest().chips).find(x=>x.kind==='button'&&x.label==='退出新建需求');
  assert.ok(remove,'selected work mode must be removable');
  await f.command({action:'click',id:remove.id});
  await f.until(()=>f.latest().chips.length===0);
  assert.ok(!f.calls.some(x=>['send','say','workForm','workAction'].includes(x.method)));
});

test('moving the native caret does not invalidate a visible slash choice',async t=>{
  const f=await createHarness(t);
  await f.command({action:'edit',edit:1,text:'/',start:1,end:1,composing:false});
  await f.until(()=>flatten(f.latest().panels.at(-1)?.nodes).some(x=>x.kind==='button'&&x.label?.includes('创建自动化')));
  const choice=flatten(f.latest().panels.at(-1).nodes).find(x=>x.kind==='button'&&x.label?.includes('创建自动化'));
  // Native focus/selection updates are flushed before the pending click.
  await f.command({action:'edit',edit:2,text:'/',start:0,end:0,composing:false});
  await f.command({action:'click',id:choice.id});
  await f.until(()=>f.latest().chips.some(x=>x.kind==='chip'&&x.title==='创建自动化'));
  const remove=flatten(f.latest().chips).find(x=>x.label==='退出创建自动化');
  assert.ok(remove);
  await f.command({action:'click',id:remove.id});
  await f.until(()=>f.latest().chips.length===0);
  assert.ok(!f.calls.some(x=>['send','say','workForm','workAction'].includes(x.method)));
  assert.deepEqual(f.errors,[]);
});

test('plus-menu plugin selection is a removable chip and preserves the draft',async t=>{
  const f=await createHarness(t,{respond(method){
    if(method==='plugins')return {ok:true,items:[{pluginId:'desktop:fixture-pc:v1:local:one',name:'测试插件',personal:true,installed:true,enabled:true}]};
  }});
  await f.command({action:'edit',edit:1,text:'保留这段草稿',start:6,end:6,composing:false});
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='more').id});
  await f.until(()=>flatten(f.latest().panels.at(-1)?.nodes).some(x=>x.kind==='button'&&x.title==='测试插件'));
  const choice=flatten(f.latest().panels.at(-1).nodes).find(x=>x.kind==='button'&&x.title==='测试插件');
  assert.equal(choice.disabled,false);
  await f.command({action:'click',id:choice.id});
  await f.until(()=>f.latest().chips.some(x=>x.kind==='chip'&&x.title==='测试插件'));
  assert.equal(f.latest().text,'保留这段草稿');
  const chip=f.latest().chips.find(x=>x.kind==='chip');
  await f.command({action:'click',id:chip.children[0].id});
  await f.until(()=>f.latest().chips.length===0);
  assert.equal(f.latest().text,'保留这段草稿');
  assert.ok(!f.calls.some(x=>['send','say','desktopPluginSend','workflowStart'].includes(x.method)));
  assert.deepEqual(f.errors,[]);
});

test('all plugins opens the catalog, direct work creation is enabled and unavailable placeholders are omitted',async t=>{
  const f=await createHarness(t);
  await f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot==='more').id});
  await f.until(()=>f.latest().panels.length>0);
  const rows=flatten(f.latest().panels.at(-1).nodes);
  const creation=rows.find(x=>x.title==='创建自动化');
  assert.equal(creation.disabled,false);
  assert.ok(!rows.some(x=>x.title==='设定目标'||x.icon==='capability'));
  assert.ok(rows.indexOf(creation)<rows.findIndex(x=>x.label==='查看全部'));
  const all=rows.find(x=>x.kind==='button'&&x.label==='查看全部');
  assert.ok(all);
  await f.command({action:'click',id:all.id});
  await f.until(()=>f.calls.some(x=>x.method==='resource'&&x.args.key==='plugins'));
  await f.until(()=>f.latest().panels.length===0);
  assert.ok(!f.calls.some(x=>['send','say','workForm','workAction'].includes(x.method)));
  assert.deepEqual(f.errors,[]);
});

test('personal relay explains the configuration boundary in native composer',async t=>{
  const f=await createHarness(t);
  f.w.SoduWorkMobilePersonalConversation={id:'pc-session'};
  await f.command({action:'edit',edit:1,text:'接着聊',start:3,end:3});
  await f.until(()=>f.latest().notice.includes('原电脑调整'));
  assert.equal(f.latest().text,'接着聊');
  assert.ok(!f.calls.some(x=>x.method==='send'));
});
