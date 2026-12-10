'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHarness}=require('./native-composer-harness.cjs');
const flatten=rows=>(rows||[]).flatMap(row=>[row,...flatten(row.children)]);
const choices=f=>flatten(f.latest().panels.at(-1)?.nodes);
const clickSlot=(f,slot)=>f.command({action:'click',id:f.latest().toolbar.find(x=>x.slot===slot).id});

test('real model search, selected model and unavailable thinking keep distinct native semantics',async t=>{
  const f=await createHarness(t);
  await clickSlot(f,'model');
  await f.until(()=>choices(f).some(x=>x.title==='测试模型乙'));
  assert.equal(f.latest().panels.at(-1).label,'选择模型');
  assert.equal(choices(f).find(x=>x.title==='测试模型甲').selected,true);
  assert.equal(choices(f).find(x=>x.title==='测试模型乙').icon,'model');
  const thinking=choices(f).find(x=>x.kind==='switch');
  assert.equal(thinking.title,'思考模式');assert.equal(thinking.disabled,true);
  assert.ok(thinking.subtitle && thinking.hint);
  const search=choices(f).find(x=>x.search);
  await f.command({action:'value',id:search.id,value:'没有此模型'});
  assert.ok(JSON.stringify(choices(f)).includes('没有匹配'));
  await f.command({action:'value',id:search.id,value:'乙'});
  assert.equal(choices(f).filter(x=>x.icon==='model').length,1);
  await f.command({action:'click',id:choices(f).find(x=>x.title==='测试模型乙').id});
  await f.until(()=>f.latest().toolbar.some(x=>x.slot==='model'&&x.label.includes('乙')));
  assert.equal(f.latest().toolbar.find(x=>x.slot==='model').displayLabel,'测试模型乙');
  assert.equal(f.latest().panels.length,0);
  assert.deepEqual(f.errors,[]);
});

test('runtime rows keep real branding, account modes and accurate selected checks',async t=>{
  const f=await createHarness(t);
  await clickSlot(f,'runtime');
  await f.until(()=>choices(f).some(x=>x.brand==='codex'));
  const pi=choices(f).find(x=>x.brand==='pi'),codex=choices(f).find(x=>x.brand==='codex');
  assert.equal(pi.title,'Pi');assert.equal(pi.subtitle,'企业模型');assert.equal(pi.selected,true);
  assert.equal(codex.title,'Codex');assert.equal(codex.subtitle,'个人账号');assert.equal(codex.selected,false);
  assert.ok(!codex.title.includes('✓'));
  await f.command({action:'click',id:codex.id});
  await f.until(()=>f.latest().toolbar.find(x=>x.slot==='runtime').brand==='codex');
  await clickSlot(f,'runtime');
  await f.until(()=>choices(f).some(x=>x.brand==='codex'&&x.selected));
  assert.ok(!f.calls.some(x=>['send','say'].includes(x.method)));
});

test('more keeps action titles and disabled reasons and routes phone photos, camera and files',async t=>{
  const f=await createHarness(t,{respond(method){if(method==='composerFiles')return {files:[]};}});
  for(const [icon,source] of [['photo','gallery'],['camera','camera'],['file','files']]){
    await clickSlot(f,'more');
    await f.until(()=>choices(f).some(x=>x.icon===icon));
    assert.ok(!JSON.stringify(choices(f)).includes('截图'));
    const handoff=choices(f).find(x=>x.icon==='requirement');
    assert.equal(handoff.title,'新建需求');
    assert.equal(handoff.disabled,false);
    assert.ok(!choices(f).some(x=>['goal','capability'].includes(x.icon)));
    await f.command({action:'click',id:choices(f).find(x=>x.icon===icon).id});
    await f.until(()=>f.calls.some(x=>x.method==='composerFiles'&&x.args.source===source));
    assert.equal(f.latest().panels.length,0);
  }
  assert.ok(!f.calls.some(x=>['send','say','handoff'].includes(x.method)));
});

test('location icon follows the selected runner and draft survives all menus',async t=>{
  const f=await createHarness(t);
  await f.command({action:'edit',edit:1,text:'尚未发送的中文草稿',start:9,end:9});
  await clickSlot(f,'location');
  await f.until(()=>choices(f).some(x=>x.icon==='cloud'));
  await f.command({action:'click',id:choices(f).find(x=>x.icon==='cloud').id});
  await f.until(()=>f.latest().toolbar.find(x=>x.slot==='location').icon==='cloud');
  for(const slot of ['more','model','runtime']){
    await clickSlot(f,slot);await f.until(()=>f.latest().panels.length>0);
    await f.command({action:'close'});
    assert.equal(f.latest().text,'尚未发送的中文草稿');
  }
  assert.equal(f.latest().panels.length,0);
});


test('plus entries in an existing conversation select the real removable action chip without opening a modal', async t => {
  const f = await createHarness(t);
  // Exercise the existing-task branch with the real packaged menu and picker.
  f.w.SoduWorkMobileSession.taskId = () => 'existing-task';
  await f.command({action:'edit',edit:1,text:'先聊过，再整理这次工作',start:11,end:11});
  for (const [icon, label] of [['requirement','新建需求'], ['automation','创建自动化']]) {
    await clickSlot(f,'more');
    await f.until(() => choices(f).some(row => row.icon === icon));
    const entry = choices(f).find(row => row.icon === icon);
    assert.equal(entry.title, label);
    await f.command({action:'click',id:entry.id});
    await f.until(() => f.doc.querySelector('.nplugin-chip.is-action'));
    assert.ok(f.doc.querySelector('.nplugin-chip.is-action').textContent.includes(label));
    assert.equal(f.latest().text, '先聊过，再整理这次工作');
    assert.equal(f.latest().panels.length, 0);
    f.doc.querySelector('.nplugin-chip.is-action button').click();
    await f.until(() => !f.doc.querySelector('.nplugin-chip.is-action'));
  }
  assert.equal(f.calls.some(row => ['handoff','workAction','send','say','workForm'].includes(row.method)), false);
  assert.deepEqual(f.errors, []);
});
