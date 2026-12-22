'use strict';
// Real Electron renderer and mouse/keyboard events. APIs are explicit fixtures;
// this proves layout/interaction only, not Hub/Runner or model delivery.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const output=process.argv[2];
if(!output||!path.isAbsolute(output))throw Error('Absolute evidence directory required');
fs.mkdirSync(output,{recursive:true});app.setPath('userData',path.join(output,'profile'));
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Sample actual sRGB values in Chromium, including color-mix() and inherited CSS variables.
function sampleColors(selectors) {
 const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
 const token=document.createElement('span');
 document.querySelector('#historyBoard').append(token);
 try {
  return Object.fromEntries(Object.entries(selectors).map(([name,selector])=>{
   const [query,property='color']=selector.split('|');
   const isToken=query.startsWith('--');
   if(isToken) token.style.color='var('+query+')';
   const node=isToken?token:document.querySelector(query);
   if(!node||(!isToken&&!node.getClientRects().length)) throw Error('No visible color target: '+query);
   ctx.clearRect(0,0,1,1);
   ctx.fillStyle=getComputedStyle(node)[property];
   ctx.fillRect(0,0,1,1);
   return [name,Array.from(ctx.getImageData(0,0,1,1).data)];
  }));
 } finally { token.remove(); }
}

function contrast(a,b) {
 const light=rgba=>rgba.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
  .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
 const x=light(a),y=light(b);
 return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);
}

async function checkBotActivity({js, click, key, switchMode}) {
 const footer='.rbot-feedback';
 const details=footer+' [data-rbot-details]';
 // Keep the real queue, retry timer, status projections and task drawer. Only
 // the Hub response and clock are fixtures: failed preflight, then a live run.
 await js(`window.botIssue={...tasks.find(t=>t.id==='ready-1'),id:'fixture-run',ownerClientId:'fixture',
   origin:'github_issue',assigneeUserId:'alice',claimedByMe:true,hasExecutionHistory:false,
   repoId:'repo',repositoryIssue:{catalogId:'catalog'},requirementStage:'ready'};
   tasks.push(botIssue);
   SoduWorkAPI.dispatchClaimedIssue=async (task,agent,options)=>{
    fixtureCalls.push(['bot-issue',task.id,agent,options.requireClaim]);
    return fixtureCalls.filter(c=>c[0]==='bot-issue').length===1
      ?{state:'pending',reason:'DEVICE_UNAVAILABLE',preflightCode:'DEVICE_STARTING',retryable:true}
      :{state:'started'};
   };RequirementBots.schedule()`);
 for(let i=0;i<50&&!await js("RequirementBots.activity('execute').state==='waiting'");i++)await wait(50);
 assert.match(await js("document.querySelector('.rbot-state').innerText"),/等待恢复.*下次尝试.*\d+:\d+/s);
 assert.equal(await js("Date.parse(document.querySelector('.rbot-state time').dateTime)===RequirementBots.activity('execute').retryAt"),true);
 assert.equal(await js(`document.querySelector('${details}').dataset.taskId`),'fixture-run');
 await switchMode('review');
 assert.equal(await js("document.querySelector('.rbot-recheck').hidden"),true);
 await switchMode('execute');
 await click(footer+' .rbot-recheck');
 for(let i=0;i<50&&!await js("RequirementBots.read().jobs.some(j=>j.id==='fixture-run'&&j.status==='started')");i++)await wait(50);
 const dispatched=['bot-issue','fixture-run','codex-harness',true];
 assert.deepEqual(await js("fixtureCalls.filter(c=>c[0]==='bot-issue')"),[dispatched,dispatched]);
 assert.equal(await js("document.querySelector('.rbot-state strong').textContent"),'运行中');
 await js(`Object.assign(botIssue,{status:'doing',claimedByMe:false,requirementStage:'delivering',ai:{state:'running'}});
   const now=Date.now;
   try{Date.now=()=>now()+31*60000;RequirementBotPanel.sync()}finally{Date.now=now}`);
 assert.match(await js("document.querySelector('.rbot-feedback').innerText"),/需处理.*30 分钟/s);
 assert.equal(await js("document.querySelector('.rbot-recheck').hidden"),true);
 await js(`botIssue.ai.state='failed';botIssue.projectId='project-a';RequirementBotPanel.sync()`);
 assert.equal(await js(`document.querySelector('${details}').hidden`),true,'other project stays private');
 await js(`botIssue.projectId='project-b';RequirementBotPanel.sync();document.querySelector('${details}').focus()`);
 assert.equal(await js("document.querySelector('.rbot-state strong').textContent"),'执行失败');
 await key('Return');
 assert.equal(await js("document.querySelector('.rq-detail-content').dataset.taskId"),'fixture-run');
 await click('[data-rq-dismiss]');
 assert.equal(await js("document.activeElement.matches('[data-rq-bot]')"),true,'closing the issue returns focus to its robot');
 await js("tasks.splice(tasks.indexOf(botIssue),1);delete SoduWorkAPI.dispatchClaimedIssue;delete window.botIssue;RequirementsBoard.render(true)");
 await key('Return');
 report.checks.push('robot activity shows timed recovery, retries, progress timeout and keyboard access to the matching issue');
}

async function checkAutomationPlan({js, click, key, switchMode}) {
 const full='[data-rbot-plan=full]', semi='[data-rbot-plan=semi]', apply='[data-rbot-apply]';
 const picker=label=>'.rbot-editor select[aria-label="'+label+'"] + .fwd-select button';
 const select=async(label,value)=>{
  await click(picker(label));
  await click('.rq-bot-pop [role=option][data-value="'+value+'"]');
 };
 const snapshot=()=>js('RequirementBots.read()');
 const before=await snapshot();
 await js(`soduWorkAPI.conversationSession.probe=async id=>
   (await soduWorkAPI.conversationSession.runtimes()).availableRuntimes.find(r=>r.id===id)?.availability;
  SoduWorkAPI.claimNextRequirement=async plan=>{fixtureCalls.push(['pickup',plan]);return {ok:true,state:'empty'}};void 0`);
 assert.equal(before.plan,null);
 await click(full);
 assert.deepEqual(await js("[...document.querySelectorAll('.rbot-editor select')].map(n=>n.value)"),['','mine']);
 assert.equal(await js("document.querySelector('[data-rbot-rework]').checked"),false,'automatic revision is opt-in');
 assert.equal(await js("document.querySelector('[data-rbot-apply]').disabled"),true,'a project must be selected');
 assert.match(await js("document.querySelector('.rbot-summary').textContent"),/Codex Harness标准权限.*OpenCode完全访问/);
 await select('项目','project-b');
 assert.deepEqual(await snapshot(),before,'preview only, no changes before explicit consent');
 assert.equal(await js("fixtureCalls.some(row=>row[0]==='pickup')"),false);
 await click('[data-rbot-cancel]');
 assert.deepEqual(await snapshot(),before);
 await click(full);await select('项目','project-b');await click(apply);
 const active=await snapshot();
 assert.deepEqual(active.plan,{projectId:'project-b',includePool:false});
 for(let i=0;i<30&&!await js("RequirementBots.planStatus()");i++)await wait(50);
 assert.deepEqual(await js("fixtureCalls.filter(row=>row[0]==='pickup')"),
   [['pickup',{...active.plan,agentId:active.execute.agentId,accessMode:active.execute.accessMode}]]);
 assert.equal(await js("document.querySelector('.rbot-feedback [role=status]').textContent"),'等待项目需求');
 for(const stage of ['execute','review'])assert.deepEqual(active[stage],{...before[stage],enabled:true});
 assert.equal(await js("document.querySelector('.rbot-top [role=switch]').disabled"),true);
 await switchMode('review');
 assert.match(await js("document.querySelector('.rbot-feedback [role=status]').textContent"),/暂无分配给我的验收单/,
   'an incomplete review from a different project does not affect this plan');
 await click('.rbot-access [role=switch]');
 assert.equal((await snapshot()).review.accessMode,'standard');
 await click('.rbot-access [role=switch]');
 await click('[data-rbot-edit]');
 assert.equal(await js("document.querySelector('[data-rbot-apply]').disabled"),true,'same scope cannot reset the queue');
 assert.equal(await js("document.activeElement.matches('.rbot-editor .fwd-select-trigger')"),true);
 await select('接单范围','pool');
 await click('[data-rbot-rework]');
 assert.equal((await snapshot()).plan.includePool,false);
 assert.equal((await snapshot()).plan.rework,undefined);
 assert.match(await js("document.querySelector('.rbot-editor').innerText"),/无人负责.*只验收.*人工审批/);
 for(const id of ['soduwork-logo','bear-vivid','diamond-ice','bear-ruby','jade-orb','soduwork-signature','box-biz','soduwork-logo']){
  const rect=await js(`(async()=>{const skin=SkinRegistry.getSkin(${JSON.stringify(id)});
   Object.assign(document.documentElement.dataset,{theme:skin.palette,skin:skin.material,character:skin.character,tube:skin.tube});
   await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
   const panel=document.querySelector('.rq-bot-pop'), b=panel.getBoundingClientRect();
   if(b.left<0||b.top<0||b.right>innerWidth||b.bottom>innerHeight||panel.scrollWidth>panel.clientWidth)return null;
   return {x:Math.floor(b.x)-8,y:0,width:Math.ceil(b.width)+16,height:Math.ceil(b.bottom)+8}})()`);
  assert.ok(rect,'the plan preview fits the narrow viewport on '+id);
  if(['soduwork-logo','box-biz'].includes(id))
   fs.writeFileSync(path.join(output,'robot-plan-'+id+'.png'),(await win.webContents.capturePage(rect)).toPNG());
 }
 await click(apply);
 assert.deepEqual((await snapshot()).plan,{projectId:'project-b',includePool:true,rework:true});
 await key('Escape');
 await click('.hb-head-actions [data-rq-bot=automation]');
 assert.match(await js("document.querySelector('.rbot-active').innerText"),/产品迭代.*公共池/s);
 await click('[data-rbot-edit]');
 assert.equal(await js("document.querySelector('[data-rbot-rework]').checked"),true,'the original choice survives editing');
 await click('[data-rbot-cancel]');
 await checkBotActivity({js,click,key,switchMode});
 await click(semi);
 assert.match(await js("document.querySelector('.rbot-editor').innerText"),/关闭自动接单和自动验收/);
 assert.equal((await snapshot()).execute.enabled,true);
 await click(apply);
 const stopped=await snapshot();
 assert.deepEqual(stopped.jobs.map(j=>[j.id,j.status]),[['fixture-run','started']],'stopping never replays or erases an accepted run');
 assert.deepEqual({...stopped,jobs:[]},before,'switching back closes both stages but keeps their separate preferences');
 assert.equal(await js("document.querySelector('.rbot-state strong').textContent"),'已暂停');
 assert.equal(await js('document.activeElement.matches("[data-rbot-plan=semi]")'),true);
 await key('Escape');
 await js('document.documentElement.dataset.theme="vivid";for(const key of ["skin","character","tube"])delete document.documentElement.dataset[key]');
 report.checks.push('full auto requires scope confirmation, preserves separate runtime settings and can switch back to semi-auto');
}

async function checkSkins({js,click,key,filter}) {
 const sample=selectors=>js(`(${sampleColors})(${JSON.stringify(selectors)})`);
 const capture=async name=>fs.writeFileSync(path.join(output,'skin-'+name+'.png'),(await win.webContents.capturePage()).toPNG());
 const skins=report.skins={};
 await filter('priority','normal');
 for(const id of ['soduwork-logo','bear-ruby','jade-orb','bear-vivid']) {
  // Match applyTheme's root attributes without connecting the mock store to a user profile.
  await js(`(()=>{const s=SkinRegistry.getSkin(${JSON.stringify(id)});
   Object.assign(document.documentElement.dataset,{theme:s.palette,skin:s.material,character:s.character,tube:s.tube})})()`);
  // Clear the previous drawer's return focus before comparing idle controls.
  await click('#hbTitleText');
  assert.deepEqual(await js("[...new Set([...document.querySelectorAll('.rq-card-title')].map(n=>getComputedStyle(n).fontWeight))]"),
    ['400'],id+' keeps card titles at regular weight');
  const palette=skins[id]=await sample({
   accent:'--accent',primary:'#hbAdd|backgroundColor',text:'#hbAdd',split:'#hbAddMenuToggle|backgroundColor',
   scope:'.rq-scopes button.on',filter:'#rqFilterToggle.on',view:'.rq-view-switch button.on',
   requirement:'.rq-kind[data-kind=requirement]',bug:'.rq-kind[data-kind=bug]',
   todoToken:'--s-todo',doingToken:'--s-doing',doneToken:'--s-done',
   ready:'.is-ready .rq-lane-title>svg',reviewing:'.is-reviewing .rq-lane-title>svg',
   doing:'.is-delivering .rq-lane-title>svg',done:'.is-delivered .rq-lane-title>svg'
  });
  await capture(id);
  await click('[data-rq-view=list]');
  assert.equal(await js("document.querySelectorAll('[data-rq-bot]').length"),1,'one automation entry in list view');
  Object.assign(palette,await sample({list:'[data-rq-view=list].on'}));
  await click('[data-rq-view=kanban]');
  await click('#hbAddMenuToggle');
  Object.assign(palette,await sample({
   menu:'#rqCreateMenu button:focus|backgroundColor',menuIcon:'#rqCreateMenu button:focus svg|stroke',
   expanded:'#hbAddMenuToggle|backgroundColor'
  }));
  await capture(id+'-menu');
  await key('Escape');
  await click('[data-rq-open="ready-0"]');
  Object.assign(palette,await sample({drawer:'.rq-detail-footer [data-rq-assign]|backgroundColor'}));
  await capture(id+'-drawer');
  await js('void RequirementConfirm.delivery({title:"官网内容验收",requirementVersion:1,items:[{id:"fixture",category:"primary",name:"index.html"}]})');
  Object.assign(palette,await sample({confirm:'.rq-action-confirm .rq-action-submit|backgroundColor'}));
  await capture(id+'-confirm');
  await key('Escape');
  await click('[data-rq-dismiss]');
 }
 await js('document.documentElement.dataset.theme="vivid";for(const key of ["skin","character","tube"])delete document.documentElement.dataset[key]');
 await click('[data-rq-remove-filter="priority"]');
 for(const [id,p] of Object.entries(skins)) {
  if(['soduwork-logo','bear-ruby'].includes(id))assert.deepEqual(p.primary,p.accent,id+' primary uses the module accent');
  p.primaryTextContrast=contrast(p.primary,p.text);
  assert.ok(p.primaryTextContrast>=4.5,id+' primary action text contrast: '+p.primaryTextContrast);
  assert.deepEqual(p.split,p.primary,id+' split action matches primary');
  assert.deepEqual(p.menuIcon,p.accent,id+' focused creation menu icon follows the accent');
  assert.notDeepEqual(p.expanded,p.split,id+' expanded split action is visible');
  assert.deepEqual(p.drawer,p.primary,id+' drawer uses the same primary action');
  assert.deepEqual(p.confirm,p.primary,id+' delivery confirmation matches board action');
  assert.deepEqual(p.scope,p.filter,id+' active filter matches scope');
  assert.deepEqual(p.scope,p.view,id+' active view matches scope');
  assert.deepEqual(p.scope,p.list,id+' active list matches scope');
  assert.notDeepEqual(p.requirement,p.bug,id+' requirement and bug labels stay distinct');
  assert.deepEqual(p.ready,p.todoToken,id+' ready keeps its status color');
  assert.deepEqual(p.reviewing,p.todoToken,id+' review keeps its status color');
  assert.deepEqual(p.doing,p.doingToken,id+' work in progress keeps its status color');
  assert.deepEqual(p.done,p.doneToken,id+' done keeps its status color');
 }
 for(const part of ['primary','scope','menu','expanded'])assert.notDeepEqual(skins['bear-ruby'][part],skins['jade-orb'][part],part+' updates when switching skins');
 report.checks.push('live built-in skin changes update split actions, filters, views, menu and drawer while retaining lane status colors');
}
let win;const report={ok:false,scope:'isolated renderer with fixture APIs',layouts:[],checks:[]};
app.whenReady().then(async()=>{
 try{
  win=new BrowserWindow({width:1400,height:1000,show:false,webPreferences:{offscreen:true,contextIsolation:true,sandbox:true}});
  const js=source=>win.webContents.executeJavaScript(source,true);
  const click=async selector=>{
   let pos;
   for(let attempt=0;attempt<30;attempt++){
    pos=await js(`(async()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.getClientRects().length&&!n.disabled);if(!n)return null;n.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});const a=n.getBoundingClientRect();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const b=n.getBoundingClientRect();const x=Math.round(b.x+b.width/2),y=Math.round(b.y+b.height/2);return n.isConnected&&Math.abs(a.x-b.x)<1&&Math.abs(a.y-b.y)<1&&n.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
    if(pos)break;await wait(50);
   }
   if(!pos)throw Error('No stable visible pointer target: '+selector);
   win.webContents.sendInputEvent({type:'mouseMove',...pos});
   win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...pos});
   win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...pos});await wait(120);
  };
  const drag=async(id,stage)=>{
   if(!win.webContents.debugger.isAttached())win.webContents.debugger.attach('1.3');
   const cdp=(method,params)=>win.webContents.debugger.sendCommand(method,params);
   await cdp('Input.setInterceptDrags',{enabled:true});
   const geometry=await js(`(()=>{const n=document.querySelector('[data-hbid="'+${JSON.stringify(id)}+'"]');n.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});const a=n.getBoundingClientRect(),b=document.querySelector('[data-rq-lane="'+${JSON.stringify(stage)}+'"] .rq-lane-head').getBoundingClientRect();return{from:{x:a.left+5,y:a.top+20},to:{x:b.left+b.width/2,y:b.bottom+30}}})()`);
   let capture;
   const received=new Promise(resolve=>{capture=(_event,method,params)=>{if(method==='Input.dragIntercepted')resolve(params.data)};win.webContents.debugger.on('message',capture)});
   let timer;
   try{
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,clickCount:1,...geometry.from});
    for(let i=1;i<=6;i++)await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:geometry.from.x+12*i,y:geometry.from.y+2*i});
    const data=await Promise.race([received,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Native browser drag did not start')),3000)})]);
    for(const type of ['dragEnter','dragOver','drop'])await cdp('Input.dispatchDragEvent',{type,data,...geometry.to});
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',buttons:0,clickCount:1,...geometry.to});await wait(150);
   }finally{clearTimeout(timer);win.webContents.debugger.off('message',capture);await cdp('Input.setInterceptDrags',{enabled:false});}
  };
  const key=async keyCode=>{keyCode=({ArrowDown:'Down',ArrowUp:'Up'})[keyCode]||keyCode;win.webContents.sendInputEvent({type:'keyDown',keyCode});if(keyCode==='Return')win.webContents.sendInputEvent({type:'char',keyCode:'\r'});win.webContents.sendInputEvent({type:'keyUp',keyCode});await wait(80);};
  const choose=async(selector,value)=>{
   const index=await js(`Array.from(document.querySelector(${JSON.stringify(selector)}).options).findIndex(n=>n.value===${JSON.stringify(value)})`);
   assert.ok(index>=0,'known option '+selector+': '+value);await click(selector);await key('Home');
   for(let i=0;i<index;i++)await key('ArrowDown');await key('Return');
   assert.equal(await js(`document.querySelector(${JSON.stringify(selector)}).value`),value);
  };
  const setting=async(keyName,value)=>{
   if(!await js('document.querySelector("#rqMenu").matches(":popover-open")'))await click('.rq-menu-toggle');
   await choose('#rq'+keyName,value);
   if(await js('document.querySelector("#rqMenu").matches(":popover-open")'))await key('Escape');
  };
  const filter=async(keyName,value)=>{await click('#rqFilterToggle');await choose('#rqFilters [data-rq-filter="'+keyName+'"]',value);await key('Escape');};
  const ids=()=>js('[...document.querySelectorAll(".hb-body [data-hbid]")].map(n=>n.dataset.hbid)');
  const clear=async()=>{await click('.rq-menu-toggle');await click('#rqMenu [data-rq-clear]');};
  const reload=async()=>{assert.deepEqual(await js('fixtureErrors'),[]);await new Promise((resolve,reject)=>{const loaded=()=>{win.webContents.off('did-fail-load',failed);resolve()};const failed=(_event,code,message)=>{win.webContents.off('did-finish-load',loaded);reject(Error(code+': '+message))};win.webContents.once('did-finish-load',loaded);win.webContents.once('did-fail-load',failed);win.reload();});};
  const archive=async value=>{if(await js('document.querySelector("#rqArchive").value')!==value)await click('#rqArchiveEntry');assert.equal(await js('document.querySelector("#rqArchive").value'),value);};
  await win.loadFile(path.join(__dirname,'fixtures/requirements-board.html'));await wait(150);
  await js('for(const key of Object.keys(localStorage))if(key.startsWith("fixture:"))localStorage.removeItem(key)');await reload();await wait(180);
  await js(`Object.assign(tasks.find(t=>t.id==='ready-2'), {ownerClientId:'fixture',projectId:'project-a',origin:'local',requirementStage:'ready'});
    SoduWorkAPI.clientId='fixture';SoduWorkAPI.clientAuthSnapshot=()=>({user:{id:'alice'},clientId:'fixture',online:true,requestsAllowed:true});
    window.soduWorkAPI={conversationSession:{runtimes:async()=>({ok:true,availableRuntimes:[
      ['pi','Pi'],['codex-harness','Codex Harness'],['opencode','OpenCode'],['qwen','Qwen Code'],
      ['freehand','FreeHand'],['codex','Codex'],['kimi','Kimi Code']
    ].map(([id,displayName])=>({id,displayName,availability:{ok:true,authStatus:id==='codex'?'unauthed':'authed',
      accessControl:{supported:true,modes:id==='freehand'?['full']:id==='kimi'?['standard']:['standard','full']}}}))})}};
    SoduWorkAPI.pluginCatalog=async()=>({items:[
      {pluginId:'docs',name:'文档助手',installed:true},
      {pluginId:'check',name:'交付检查',personal:true},
      {pluginId:'flow',name:'项目工作流',installed:true,template:'workflow'},
      {pluginId:'form',name:'表单',installed:true,inputs:[{key:'name',required:true}]},
      {pluginId:'hidden',name:'停用插件',personal:true,enabled:false}
    ]});
    void 0`);
  const robot='.hb-head-actions [data-rq-bot=automation]',pop='.rq-bot-pop';
  const switchMode=mode=>click(pop+' [data-rbot-mode="'+mode+'"]');
  const openRobot=async mode=>{
   await click(robot);
   if(mode==='review')await switchMode(mode);
  };
  assert.equal(await js("document.querySelectorAll('[data-rq-bot]').length"),1,'one shared automation entry on the board');
  assert.equal(await js(`document.querySelector('${robot}').getAttribute('aria-label')`),'研发自动化');
  assert.ok(await js(`document.querySelector('${robot} img').naturalWidth >= 68`),'high-density mascot loaded');
  await js(`document.querySelector('${robot}').focus()`);
  await key('Return');
  assert.equal(await js(`document.querySelector('${robot}').getAttribute('aria-expanded')`),'true');
  assert.equal(await js("document.querySelector('.rq-bot-pop select').getAttribute('aria-label')"),'执行底座');
  await key('Right');
  assert.equal(await js("document.activeElement.matches('[data-rbot-mode=review][aria-selected=true]')"),true);
  await key('Left');
  assert.equal(await js("document.activeElement.matches('[data-rbot-mode=execute][aria-selected=true]')"),true);
  await key('Escape');
  assert.equal(await js(`document.activeElement.matches('${robot}[aria-expanded=false]')`),true,'Escape returns focus to automation');
  for(const mode of ['execute','review']){
   const agentId=mode==='execute'?'codex-harness':'opencode';
   await openRobot(mode);
   const result=await js(`(()=>{const n=document.querySelector('.rq-bot-pop:popover-open');
     const r=n.getBoundingClientRect();return {visible:r.x>=0&&r.y>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,
       off:n.querySelector('.rbot-top [role=switch]').getAttribute('aria-checked'),label:n.getAttribute('aria-label'),
       runtime:n.querySelector('select').getAttribute('aria-label'),plugin:n.querySelector('select[aria-label=插件]').selectedOptions[0].text}})()`);
   assert.deepEqual(result,{visible:true,off:'false',label:'研发自动化',runtime:mode==='review'?'验收底座':'执行底座',plugin:'不使用插件'});
   assert.equal(await js("document.querySelectorAll('.rq-bot-pop :is(select, [role=switch])').length"),4);
   assert.equal(await js("document.querySelector('.rbot-access [role=switch]').getAttribute('aria-checked')"),'true');
   const pluginId=mode==='execute'?'docs':'check',accessMode=mode==='execute'?'standard':'full';
   const pluginPicker=pop+' select[aria-label="插件"] + .fwd-select button';
   await click(pop+' .fwd-select-trigger');
   assert.equal(await js(`Math.abs(document.querySelector('.rq-bot-pop .fwd-select-trigger').offsetWidth -
      document.querySelector('.rq-bot-pop .fwd-select-popup').offsetWidth) <= 1`),true);
   assert.deepEqual(await js("[...document.querySelectorAll('.rq-bot-pop [role=option]')].map(n=>n.dataset.value)"),
     ['pi','codex-harness','opencode','qwen']);
   if(mode==='execute')fs.writeFileSync(path.join(output,'robot-options.png'),(await win.webContents.capturePage()).toPNG());
   await click(pop+' [role=option][data-value="'+agentId+'"]');
   if(mode==='execute'){
    await click(pop+' .rbot-access [role=switch]');
    assert.equal(await js("document.querySelector('.rq-bot-pop select option[value=kimi]')!==null"),true);
   }
   await click(pluginPicker);
   assert.deepEqual(await js("[...document.querySelectorAll('.rq-bot-pop [role=option]')].map(n=>n.dataset.value)"),
     ['','docs','check']);
   await click(pop+' [role=option][data-value="'+pluginId+'"]');
   assert.equal(await js("document.querySelector('.rq-bot-pop .rbot-note').hidden"),mode!=='execute');
   await click(pop+' .rbot-top [role=switch]');
   assert.deepEqual(await js("RequirementBots.read()."+mode),{enabled:true,agentId,pluginId,accessMode});
   assert.equal(await js("RequirementBots.read().jobs.length"),0);
   // This device has no claimed tasks. Its review has no fixed request or artifact identity.
   assert.match(await js("document.querySelector('.rq-bot-pop [role=status]:not([hidden])').textContent"),
     mode==='review'?/验收单信息不完整/:/暂无.*认领/);
   fs.writeFileSync(path.join(output,'robot-'+mode+'.png'),(await win.webContents.capturePage()).toPNG());
   if(mode==='execute'){
    await switchMode('review');
    assert.equal(await js("document.querySelector('.rbot-top [role=switch]').getAttribute('aria-checked')"),'false');
    assert.equal(await js("document.querySelector('.rq-bot-pop select[aria-label=插件]').value"),'');
    assert.equal(await js("document.querySelector('.rbot-access [role=switch]').getAttribute('aria-checked')"),'true');
    await switchMode('execute');
    assert.equal(await js("document.querySelector('.rbot-top [role=switch]').getAttribute('aria-checked')"),'true');
    assert.equal(await js("document.querySelector('.rq-bot-pop select[aria-label=插件]').value"),pluginId);
    assert.equal(await js("document.querySelector('.rbot-access [role=switch]').getAttribute('aria-checked')"),'false');
   }
   if(mode==='review'){
    // Override only this fixture's theme tokens to exercise a dark panel and its nested menu.
    await js(`document.querySelector('.rq-bot-pop').style.cssText +=
      ';--bg-0:#202124;--bg-1:#25262a;--bg-2:#33343a;--ink:#fff;--ink-2:#f0f0f0;--ink-3:#bbb;--ink-4:#aaa;--ink-5:#666;--line:#444;--line-2:#555'`);
    await click(pluginPicker);
    fs.writeFileSync(path.join(output,'robot-dark.png'),(await win.webContents.capturePage()).toPNG());
    await key('Escape');
    assert.equal(await js("!!document.querySelector('.rq-bot-pop:popover-open')"),true);
    assert.equal(await js("!!document.querySelector('.rq-bot-pop .fwd-select-popup')"),false);
   }
   await click(pop+' .rbot-top [role=switch]');
   assert.equal(await js("document.querySelector('.rq-bot-pop [role=status]').hidden"),true);
   await key('Escape');
   assert.equal(await js("!!document.querySelector('.rq-bot-pop:popover-open')"),false);
   assert.deepEqual(await js("RequirementBots.read()."+mode),{enabled:false,agentId,pluginId,accessMode});
   if(mode==='review'){
    win.setContentSize(420,560);await wait(100);
    await js('SoduWorkAPI.pluginCatalog=async()=>({items:[]});void 0');
   }
   await openRobot(mode);
   assert.equal(await js("document.querySelector('.rq-bot-pop select').value"),agentId);
   assert.equal(await js("document.querySelector('.rq-bot-pop select[aria-label=插件]').value"),pluginId);
   assert.equal(await js("document.querySelector('.rbot-access [role=switch]').getAttribute('aria-checked')"),String(accessMode==='full'));
   if(mode==='review'){
    assert.equal(await js("document.querySelector('.rq-bot-pop .rbot-top [role=switch]').disabled"),true);
    assert.match(await js("document.querySelector('.rq-bot-pop [role=status]').textContent"),/插件不可用/);
   }
   await click(pluginPicker);
   if(mode==='review'){
    assert.equal(await js(`[...document.querySelectorAll('.rq-bot-pop,.rq-bot-pop .fwd-select-popup')].every(n=>{
      const r=n.getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;
    })`),true);
   }
   await click(pop+' [role=option][data-value=""]');
   assert.deepEqual(await js("RequirementBots.read()."+mode),{enabled:false,agentId,pluginId:'',accessMode});
   assert.equal(await js("document.querySelector('.rq-bot-pop .rbot-top [role=switch]').disabled"),false);
   await click(pop+' .rbot-top [role=switch]');
   assert.deepEqual(await js("RequirementBots.read()."+mode),{enabled:true,agentId,pluginId:'',accessMode});
   await click(pop+' .rbot-top [role=switch]');
   await key('Escape');
  }
  await openRobot('execute');
  await checkAutomationPlan({js,click,key,switchMode});
  win.setContentSize(1400,1000);await wait(100);
  assert.equal(await js("RequirementBots.read().execute.agentId"),'codex-harness');
  await js('SoduWorkAPI.pluginCatalog=async()=>{throw Error("offline")};void 0');
  await openRobot('execute');
  assert.equal(await js("document.querySelector('.rq-bot-pop select[aria-label=插件]').selectedOptions[0].text"),'不使用插件');
  assert.equal(await js("document.querySelector('.rbot-top [role=switch]').disabled"),false,'plugin lookup failure cannot prevent a plugin-free run');
  await key('Escape');
  await js('SoduWorkAPI.pluginCatalog=async()=>({items:[]});void 0');
  await click('[data-rq-actions="ready-2"]');
  assert.match(await js("document.querySelector('[data-rq-bot-task=\"ready-2\"]').textContent"),/仅交成果.*Codex Harness/);
  await js(`RequirementBotExecute.run=async (task,opt)=>{
    fixtureCalls.push(['file',task.id,opt.adapterId,opt.artifactOnly]);return {ok:true};
  };void 0`);
  await click('[data-rq-bot-task="ready-2"]');
  for(let i=0;i<30&&!await js("fixtureCalls.some(c=>c[0]==='file')");i++)await wait(50);
  assert.deepEqual(await js("fixtureCalls.filter(c=>c[0]==='file')"),[['file','ready-2','codex-harness',true]]);
  await js("soduWorkAPI.conversationSession.runtimes=async()=>({ok:true,availableRuntimes:[]});void 0");
  await openRobot('execute');
  assert.equal(await js("document.querySelector('.rq-bot-pop .rbot-top [role=switch]').disabled"),true);
  assert.equal(await js("document.querySelector('.rq-bot-pop select').value"),'codex-harness');
  await key('Escape');
  report.checks.push('one keyboard-accessible robot keeps independent agent, access and optional plugin choices for execution and review');
  await js(`(()=>{
    const source=tasks.find(t=>t.id==='github-claim');
    for(const id of ['first','conflict','changed','excluded','assigned','private']){
      tasks.push({...source,id,title:'Batch <b>'+id+'</b>',canClaim:id!=='private',
        assigneeUserId:id==='assigned'?'another-user':null,projectId:id==='conflict'?'project-b':'project-a'});
    }
    const claim=SoduWorkAPI.claimInboxTask;
    SoduWorkAPI.claimInboxTask=async id=>{
      if(id==='conflict'){fixtureCalls.push(['claim',id]);throw new Error('HTTP 409');}
      return {ok:true,task:await claim(id)};
    };
    const search=document.querySelector('#hbSearch');
    search.value='Batch';search.dispatchEvent(new Event('input',{bubbles:true}));
    Store.taskState='stale';RequirementsBoard.render();
  })()`);
  const batch='.hb-head [data-rq-batch]', confirmClaim='dialog [data-rq-action-confirm]';
  assert.equal(await js("document.querySelector('.hb-head [data-rq-batch]').disabled"),true);
  await js("Store.taskState='ready'; RequirementsBoard.render()");
  assert.equal(await js("document.querySelector('.hb-head [data-rq-batch] b').textContent"),'4');
  await click(batch);
  assert.equal(await js("document.querySelectorAll('.rq-claim-option input:checked,.rq-claim-option b').length"),0);
  assert.equal(await js("document.querySelector('dialog [data-rq-action-confirm]').disabled"),true);
  await click('.rq-claim-option input');
  assert.equal(await js("document.querySelector('.rq-claim-all input').indeterminate"),true);
  await click(confirmClaim);
  assert.match(await js("document.querySelector('dialog').textContent"),/确认认领 1 条需求？.*待开始/);
  await key('Escape');
  assert.equal(await js("fixtureCalls.some(c=>c[0]==='claim')"),false);
  assert.equal(await js("RequirementBots.configure('execute',{enabled:true,accessMode:'full'})"),true);
  await click(batch);await click('.rq-claim-all input');await click(confirmClaim);
  assert.match(await js("document.querySelector('dialog').textContent"),/确认认领 4 条需求？.*自动执行.*完全访问/);
  await js("RequirementBots.configure('execute',{accessMode:'standard'})");
  await click(confirmClaim);
  assert.equal(await js("fixtureCalls.some(c=>c[0]==='claim')"),false,'permission changes invalidate the confirmation');
  await click(batch);await click('.rq-claim-all input');
  await js(`[...document.querySelectorAll('.rq-claim-option')].find(n=>n.textContent.includes('excluded')).click()`);
  assert.match(await js("document.querySelector('.rq-claim-all').textContent"),/已选 3 \/ 4/);
  fs.writeFileSync(path.join(output,'batch-claim.png'),(await win.webContents.capturePage()).toPNG());
  await click(confirmClaim);
  assert.match(await js("document.querySelector('dialog').textContent"),/确认认领 3 条需求？.*标准权限/);
  await js(`tasks.find(t=>t.id==='changed').requirementVersion++;
    tasks.push({...tasks.find(t=>t.id==='github-claim'),id:'late',title:'Batch late'});fixtureCalls.length=0`);
  await click(confirmClaim);
  assert.deepEqual(await js("fixtureCalls.filter(c=>c[0]==='claim').map(c=>c[1]).sort()"),['conflict','first']);
  assert.equal(await js("fixtureCalls.some(c=>c[0]==='refresh')"),true);
  assert.equal(await js("fixtureCalls.some(c=>c[0]==='notice'&&c[1]==='已认领 1 条，2 条未认领')"),true);
  await js("RequirementBots.configure('execute',{enabled:false})");
  win.setContentSize(520,620);await wait(120);
  assert.equal(await js("document.querySelector('.hb-head [data-rq-batch]').getClientRects().length"),0);
  await click('.rq-menu-toggle');await click('#rqMenu [data-rq-batch]');
  await click('.rq-claim-all input');await click(confirmClaim);
  await js(`fixtureCalls.length=0;
    SoduWorkAPI.getTask=async id=>{fixtureCalls.push(['read',id]);fixtureIdentity='fixture:bob:tasks';return tasks.find(t=>t.id===id)};
    void 0`);
  await click(confirmClaim);
  assert.deepEqual(await js("fixtureCalls.filter(c=>['read','claim'].includes(c[0])).map(c=>c[0])"),['read'],
    'stop before writing when the account changes in flight');
  win.setContentSize(1400,1000);
  report.checks.push('filtered batch claim requires explicit selection and confirmation, guards permission changes and refreshes on partial conflict');
  await reload();await wait(180);
  await js(`(()=>{
    const task={...tasks[0],id:'issue-gate',origin:'github_issue',triageStage:'ready',requirementStage:'delivering',
      title:'Issue review gate',ai:{state:'done'},issueDeliveryBlock:'review_access',
      workRouting:{issueDelivery:{state:'started',runId:'issue-run'}}};
    tasks.push(task);
    SoduWorkAPI.taskTrace=async id=>{
      const gate={id:'failed-gate',key:'review',type:'human_review',kind:'human_review',state:'failed',
        diagnosis:{kind:'authorization',retryable:true,actionKey:'retry-gate'}};
      return {card:{taskId:id,runId:'issue-run',stage:gate,canRetry:!!task.issueDeliveryBlock},
        summary:{currentStageId:gate.id},stages:[gate],runs:[{id:'issue-run',state:'failed',nodes:[gate]}]};
    };
    SoduWorkAPI.retryTaskPluginGate=async (run,key)=>{
      fixtureCalls.push(['retry',run,key]);delete task.issueDeliveryBlock;task.status='doing';return {ok:true};
    };
    RequirementsBoard.render(true);
  })()`);
  assert.equal(await js("document.querySelector('[data-hbid=issue-gate] .rq-flag').textContent"),'PR 授权受阻');
  await click('[data-rq-open=issue-gate]');
  assert.equal(await js("document.querySelector('[data-rq-execution]').open"),true);
  assert.match(await js("document.querySelector('.rq-detail-next').textContent"),/代码已提交.*重试当前关口/);
  await click('[data-tfd-action=retry-gate]');
  assert.deepEqual(await js("fixtureCalls.filter(c=>c[0]==='retry')"),[['retry','issue-run','review']]);
  assert.equal(await js("document.querySelector('.rq-delivery-state').textContent.includes('授权受阻')"),false);
  await click('[data-rq-dismiss]');
  await js(`Object.assign(tasks.find(t=>t.id==='issue-gate'),{readOnly:true,issueDeliveryBlock:'merge_access',myRoles:['assignee']});
    RequirementsBoard.render(true)`);
  await click('[data-rq-open=issue-gate]');
  assert.equal(await js("document.querySelector('.rq-delivery-state').textContent"),'合并权限受阻');
  assert.equal(await js("!!document.querySelector('[data-tfd-action=retry-gate]')"),false);
  await click('[data-rq-dismiss]');
  report.checks.push('failed Issue gates reveal the existing trace retry for the owner and stay read-only for other viewers');
  await reload();await wait(180);
  await drag('ready-2','intake');
  assert.equal(await js('tasks.find(t=>t.id==="ready-2").triageStage'),'intake');
  await drag('ready-2','ready');
  assert.equal(await js('tasks.find(t=>t.id==="ready-2").triageStage'),'ready');
  const sameColumnPatches=await js('fixtureCalls.filter(c=>c[0]==="patch").length');
  await drag('clarifying-0','intake');
  assert.equal(await js('tasks.find(t=>t.id==="clarifying-0").triageStage'),'clarifying');
  assert.equal(await js('fixtureCalls.filter(c=>c[0]==="patch").length'),sameColumnPatches,'dropping within collection must not clear clarification');
  report.checks.push('browser-generated drag starts on a real card and drops across preparation columns in both directions');
  assert.equal(await js('document.querySelector("[data-rq-scope=actionable]").getAttribute("aria-pressed")'),'true','需要我处理 is the default scope');
  await click('[data-rq-scope="related"]');
  await checkSkins({js,click,key,filter});
  assert.equal(await js('document.querySelector("[data-hbid=clarifying-0]").closest(".rq-lane").dataset.rqLane'),'intake','clarification belongs to the collection inbox');
  assert.equal(await js('document.querySelector("[data-hbid=approval-only]").closest(".rq-lane").dataset.rqLane'),'reviewing','review stage comes from Hub projection');
  assert.equal(await js('document.querySelector("[data-hbid=ai-returned]").closest(".rq-lane").dataset.rqLane'),'delivering','AI done is not human acceptance');
  assert.equal(await js('document.querySelector("[data-hbid=paused-work]").closest(".rq-lane").dataset.rqLane'),'delivering','paused work retains stage with independent flag');
  assert.ok(await js('document.querySelector("[data-hbid=paused-work] .rq-flag").textContent.includes("暂停")'));
  assert.equal(await js('document.querySelector("#rqLane-delivered").hidden'),false,'completed work is visible in the last active column');
  assert.equal(await js('!!document.querySelector("#rqLane-closed")'),false,'archived work does not occupy an active column');
  assert.equal(await js('!!document.querySelector("[data-rq-open=shared-only]")'),false,'team-only work is not personal work');
  assert.equal(await js('document.querySelector("[data-rq-open=delivering-0] .rq-owner").textContent'),'Pi');
  assert.equal(await js('document.querySelector("[data-rq-open=ready-2] .rq-owner").textContent'),'待安排');
  assert.equal(await js('document.querySelectorAll(".rq-card-tags .is-normal").length'),0);
  await click('[data-rq-scope="actionable"]');
  assert.equal(await js('!!document.querySelector("[data-rq-open=delivering-0]")'),false);
  await js('Object.assign(tasks.find(t=>t.id==="approval-only"),{canReview:false,myRoles:["requester"]});RequirementsBoard.render(true)');
  assert.equal(await js('!!document.querySelector("[data-rq-open=approval-only]")'),false,'a requester without Hub review permission must not receive an acceptance action');
  await js('Object.assign(tasks.find(t=>t.id==="approval-only"),{canReview:true,myRoles:["creator"]});RequirementsBoard.render(true)');
  assert.equal(await js('!!document.querySelector("[data-rq-open=approval-only]")'),true);
  await click('[data-rq-open="approval-only"]');
  assert.deepEqual(await js('fixtureCalls.find(call=>call[0]==="approval-detail")'),['approval-detail','review-1']);
  assert.equal(await js('document.querySelector("[data-rq-approval-card] [data-tfd-approval-id]").dataset.tfdApprovalId'),'review-1');
  assert.equal(await js('document.querySelector("[data-tfd-approval-action=approve]").disabled'),false);
  await click('[data-tfd-open="inline-approval-evidence"] summary');
  assert.equal(await js('document.querySelector("[data-tfd-open=inline-approval-evidence]").open'),true);
  // Exercise the shared acceptance entry without forcing a second conversation.
  assert.equal(await js('document.querySelector("[data-tfd-acceptance-mode]:checked").value'),'manual');
  assert.equal(await js('document.querySelector("[data-tfd-acceptance-session=auto]").getClientRects().length'),0);
  fs.writeFileSync(path.join(output,'acceptance-manual.png'),(await win.webContents.capturePage()).toPNG());
  await click('[data-tfd-acceptance-mode][value=auto]');
  assert.equal(await js('document.querySelector("[data-tfd-approval-action=approve]").getClientRects().length'),0);
  assert.ok(await js('document.querySelector("[data-tfd-acceptance-session=auto]").getClientRects().length'));
  await js('RequirementsDetail.open("approval-only")');
  assert.equal(await js('document.querySelector("[data-tfd-acceptance-mode]:checked").value'),'auto','刷新保留同一验收版本选择');
  fs.writeFileSync(path.join(output,'acceptance-auto.png'),(await win.webContents.capturePage()).toPNG());
  // Auto acceptance validates the frozen review version before attempting navigation.
  await js(`SoduWorkAPI.getAcceptanceContext=async id=>{
    fixtureCalls.push(['acceptance-context',id]);
    return id==='approval-only'?{approvalId:'review-1',artifactVersionId:'artifact-1',criteria:['文件可打开']}:null;
  };
  window.fixtureOriginalOpenTaskConversation=window.openTaskConversation;window.openTaskConversation=async()=>false;true`);
  await click('[data-tfd-acceptance-session=auto]');
  assert.deepEqual(await js('fixtureCalls.find(c=>c[0]==="acceptance-context")'),['acceptance-context','approval-only']);
  assert.ok(await js('!!document.querySelector(".rq-detail")'));
  assert.ok(await js('document.querySelector("[data-tfd-approval-error]").textContent.includes("未能打开")'));
  await js('window.openTaskConversation=async(id,title,options)=>{fixtureCalls.push(["acceptance-chat",id,options]);return true};true');
  await click('[data-tfd-acceptance-session=auto]');
  assert.equal(await js('!!document.querySelector(".rq-detail")'),false);
  assert.deepEqual(await js('fixtureCalls.find(c=>c[0]==="acceptance-chat")[2]'),{
    source:'acceptance',forceNew:false,acceptanceSession:true,acceptanceMode:'auto',
    approvalId:'review-1',acceptanceArtifactVersionId:'artifact-1',acceptanceInstruction:''});
  // Board and detail share one acceptance entry: reopen the requirement, then
  // choose the mode inside its acceptance card instead of creating a second
  // direct SoduWork button/session from the board.
  await click('[data-rq-open="approval-only"]');
  assert.equal(await js('!!document.querySelector(".rq-detail [data-tfd-acceptance-mode]")'),true);
  assert.equal(await js('!!document.querySelector("[data-rq-acceptance]")'),false);
  assert.equal(await js('tasks.find(t=>t.id==="approval-only").requirementStage'),'reviewing');
  report.checks.push('manual/automatic acceptance preserves selection, retries failures, carries the approval ticket and permits authorized conversation reuse');
  await js('window.openTaskConversation=window.fixtureOriginalOpenTaskConversation;true');
  await click('[data-rq-dismiss]');
  await click('[data-rq-scope="related"]');
  report.checks.push('personal default, five visible active stages and true human attention; exact pending approval loads in the production inline decision card');
  await js('tasks.find(t=>t.id==="delivering-0").readOnly=true');
  await click('[data-rq-open="delivering-0"]');
  assert.equal(await js('document.querySelectorAll(".rq-detail [data-rq-edit],#rqEditForm").length'),0,
    'executing work cannot offer metadata editing');
  assert.equal(await js('document.querySelector("[data-rq-chat]").textContent'),'打开执行会话（仅本机）');
  await click('[data-rq-dismiss]');
  await js('tasks.find(t=>t.id==="delivering-0").readOnly=false');
  report.checks.push('collaborators can inspect active work without being offered forbidden metadata edits');
  await js('RequirementsBoard.render(true)');
  assert.equal(await js('document.querySelector("#rqLane-delivered").hidden'),false,'live refresh keeps completed work visible');
  await click('#hbSearch');await win.webContents.insertText('官网内容');
  assert.equal(await js('document.querySelectorAll(".rq-card").length'),1);
  assert.equal(await js('document.querySelectorAll(".rq-lane").length'),5);
  assert.equal(await js('document.querySelector("[data-rq-open=delivered-0]").closest(".rq-lane").dataset.rqLane'),'delivered');
  await clear();
  assert.equal(await js('document.querySelector("[data-rq-scope=related]").getAttribute("aria-pressed")'),'true');
  report.checks.push('search keeps five columns, reveals completed matches and clearing retains personal scope');
  const boardIds=(await ids()).sort();
  await click('[data-rq-view="list"]');
  assert.deepEqual((await ids()).sort(),boardIds,'list and board show the same authoritative records');
  assert.equal(await js('document.querySelector("[data-hbid=approval-only] .rq-stage").textContent'),'待验收');
  assert.equal(await js('document.querySelector("[data-hbid=ai-returned] .rq-stage").textContent'),'进行中');
  await setting('Sort','updated');assert.equal((await ids())[0],'ready-0');
  await setting('Sort','created');assert.equal((await ids())[0],'ready-1');
  await setting('Sort','due');assert.equal((await ids())[0],'ready-2');
  await setting('Sort','priority');assert.equal((await ids())[0],'approval-only');
  await click('[data-rq-actions="ready-0"]');
  assert.equal(await js('document.activeElement.textContent'),'打开详情');
  await key('ArrowDown');assert.equal(await js('document.activeElement.textContent'),'安排执行');
  await key('Escape');assert.equal(await js('document.activeElement.dataset.rqActions'),'ready-0');
  await click('[data-rq-actions="ready-0"]');await key('Return');
  assert.ok(await js('!!document.querySelector(".rq-detail")'));await click('[data-rq-dismiss]');
  for(const width of [1366,800,420]){
   win.setContentSize(width,900);await wait(80);
   const metrics=await js('(()=>{const body=document.querySelector(".hb-body"),wrap=body.querySelector(".rq-table-wrap"),controls=document.querySelector(".rq-controls");return{bodyOverflow:body.scrollWidth-body.clientWidth,controlsOverflow:controls.scrollWidth-controls.clientWidth,tableOverflow:wrap.scrollWidth-wrap.clientWidth}})()');
   report.layouts.push({view:'list',width,...metrics});
   assert.ok(metrics.bodyOverflow<2&&metrics.controlsOverflow<2,'list must not widen its container '+width);
   if(width<900)assert.ok(metrics.tableOverflow>0,'wide columns use their own horizontal scroll '+width);
   fs.writeFileSync(path.join(output,'list-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
   if(width===420){
    await click('.rq-menu-toggle');await choose('#rqArchiveMore','archived');await key('Escape');assert.deepEqual(await ids(),['closed-0']);
    await click('.rq-menu-toggle');await choose('#rqArchiveMore','active');await key('Escape');assert.deepEqual((await ids()).sort(),boardIds);
   }
  }
  win.setContentSize(1400,1000);await wait(80);await click('[data-rq-view="kanban"]');
  await setting('Group','project');assert.deepEqual((await ids()).sort(),boardIds);
  assert.deepEqual((await js('[...document.querySelectorAll(".rq-lane")].map(n=>n.dataset.rqLane)')).sort(),['__none','project-a','project-b']);
  assert.equal(await js('document.querySelector("[data-hbid=ready-1]").closest(".rq-lane").dataset.rqLane'),'project-b');
  assert.equal(await js('document.querySelectorAll(".rq-card[draggable=true]").length'),0,'grouping does not imply permission to reassign by dragging');
  await setting('Group','owner');assert.deepEqual((await ids()).sort(),boardIds);
  assert.deepEqual((await js('[...document.querySelectorAll(".rq-lane")].map(n=>n.dataset.rqLane)')).sort(),['__none','user-a','user-b']);
  assert.equal(await js('document.querySelector("[data-hbid=ready-2]").closest(".rq-lane").dataset.rqLane'),'__none');
  await setting('Group','stage');
  report.checks.push('board/list share exact records; four sorts, project/owner grouping and keyboard card actions; list remains contained at three widths');
  for(const [name,value] of [['phase','ready'],['kind','bug'],['priority','high'],['project','__none'],['owner','__none'],['due','overdue']])await filter(name,value);
  assert.deepEqual(await ids(),['ready-2']);
  assert.equal(await js('document.querySelectorAll("#rqChips [data-rq-remove-filter]").length'),6);
  await click('[data-rq-view="list"]');assert.deepEqual(await ids(),['ready-2']);
  await click('[data-rq-remove-filter="kind"]');assert.equal(await js('document.querySelectorAll("#rqChips [data-rq-remove-filter]").length'),5);
  await clear();assert.deepEqual((await ids()).sort(),boardIds);
  assert.equal(await js('document.querySelector("#rqChips").hidden'),true);
  await filter('attention','blocked');assert.deepEqual(await ids(),['paused-work']);await clear();
  await filter('attention','clarifying');assert.deepEqual(await ids(),['clarifying-0']);await clear();
  await filter('attention','approval');assert.deepEqual(await ids(),['approval-only']);await clear();
  await filter('due','none');assert.deepEqual(await ids(),['ready-3']);await clear();
  await click('[data-rq-view="kanban"]');
  report.checks.push('seven filter types combine correctly, chips remove one condition, clear preserves scope, and blocked/clarification/approval are independent');
  const assignmentPatches=await js('fixtureCalls.filter(c=>c[0]==="patch").length');
  await click('.rq-card [data-rq-actions="ready-0"]');
  await click('#rqCardActions [data-rq-assign="ready-0"]');assert.deepEqual(await js('fixtureCalls.at(-1)'),['assign','ready-0']);
  await drag('ready-2','delivering');assert.deepEqual(await js('fixtureCalls.at(-1)'),['assign','ready-2']);
  assert.equal(await js('tasks.find(t=>t.id==="ready-2").status'),'todo','dragging to execution only opens assignment confirmation');
  assert.equal(await js('fixtureCalls.filter(c=>c[0]==="patch").length'),assignmentPatches);
  for(const id of ['intake-0','clarifying-0','approval-only','delivering-0','ai-returned','paused-work','delivered-0']){
   await click(`.rq-card [data-rq-actions="${id}"]`);
   assert.equal(await js('document.querySelector("#rqCardActions [data-rq-open]").dataset.rqOpen'),id);
   assert.equal(await js('!!document.querySelector("#rqCardActions [data-rq-assign], .rq-card [data-rq-assign]")'),false,'no invalid dispatch '+id);
   await key('Escape');
  }
  await click('[data-rq-actions="ready-2"]');await click('[data-rq-move="ready-2"][data-rq-target="clarifying"]');
  assert.equal(await js('tasks.find(t=>t.id==="ready-2").triageStage'),'clarifying');
  assert.equal(await js('document.querySelector("[data-hbid=ready-2]").closest(".rq-lane").dataset.rqLane'),'intake');
  await click('[data-rq-actions="ready-2"]');await click('[data-rq-move="ready-2"][data-rq-target="intake"]');
  assert.equal(await js('tasks.find(t=>t.id==="ready-2").triageStage'),'intake','explicit menu action can clear clarification');
  await click('[data-rq-actions="ready-2"]');await click('[data-rq-move="ready-2"][data-rq-target="ready"]');
  report.checks.push('direct assignment and drag-to-execution route to confirmation only; intake/review/running/delivered are excluded using production eligibility; real card menu updates triage');
  const primary=await js(`(()=>{const s=getComputedStyle(document.querySelector('.hb-head-actions .rq-primary'));return{background:s.backgroundColor,foreground:s.color}})()`);
  assert.notEqual(primary.background,primary.foreground,'create button must remain legible');
  assert.notEqual(primary.background,'rgb(255, 255, 255)','create button must use theme accent');
  report.checks.push('primary creation button retains accent background and visible label');
  for(const width of [1680,1366,1024,800,600,420]){
   win.setContentSize(width,900);await wait(120);
   const result=await js(`(()=>{const root=document.querySelector('#historyBoard'),body=root.querySelector('.hb-body'),controls=root.querySelector('.rq-controls'),canvas=root.querySelector('.rq-kanban');const rect=n=>{const r=n.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height}};return{lanes:[...root.querySelectorAll('.rq-lane')].map(n=>({stage:n.dataset.rqLane,...rect(n)})),canvasOverflow:canvas.scrollWidth-canvas.clientWidth,bodyOverflow:body.scrollWidth-body.clientWidth,controlsOverflow:controls.scrollWidth-controls.clientWidth,headerOverflow:root.querySelector('.hb-head').scrollWidth-root.querySelector('.hb-head').clientWidth,bodyHeight:body.clientHeight,bg:getComputedStyle(body).backgroundColor,readyCards:[...root.querySelectorAll('#rqLane-ready .rq-card')].map(rect),cardOverflow:[...root.querySelectorAll('.rq-lane-cards')].map(n=>n.scrollWidth-n.clientWidth)}})()`);
   report.layouts.push({width,...result});assert.deepEqual(result.lanes.map(l=>l.stage),['intake','ready','delivering','reviewing','delivered']);assert.ok(result.bodyHeight>200);
   assert.ok(result.bodyOverflow<2,'body overflow '+width);assert.ok(result.controlsOverflow<2,'controls overflow '+width);assert.ok(result.headerOverflow<2,'header overflow '+width);
   for(let i=1;i<result.lanes.length;i++){assert.ok(Math.abs(result.lanes[i].y-result.lanes[0].y)<2,'columns share top '+width);assert.ok(result.lanes[i].x>result.lanes[i-1].x,'columns run left to right '+width);}
   for(let i=1;i<result.readyCards.length;i++){assert.ok(Math.abs(result.readyCards[i].x-result.readyCards[0].x)<2,'cards align vertically '+width);assert.ok(result.readyCards[i].y>result.readyCards[i-1].y,'cards stack top to bottom '+width);}
   assert.ok(result.cardOverflow.every(x=>x<2),'columns must not scroll horizontally '+width);
   if(width<=1024)assert.ok(result.canvasOverflow>100,'narrow canvas scrolls horizontally '+width);
   fs.writeFileSync(path.join(output,'width-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  const laneBars=await js(`[...document.querySelectorAll('.rq-kanban .rq-lane-cards')].map(lane=>({
    color:getComputedStyle(lane).scrollbarColor,
    width:getComputedStyle(lane,'::-webkit-scrollbar').width,
    arrows:getComputedStyle(lane,'::-webkit-scrollbar-button').display
  }))`);
  assert.equal(laneBars.length,5);
  for(const bar of laneBars)assert.deepEqual(bar,{color:'auto',width:'6px',arrows:'none'},'vertical scrollbars match recent chats without inheriting the canvas scrollbar color');
  await js('document.querySelector(".rq-kanban").scrollLeft=350;document.querySelector("#rqLane-ready").scrollTop=160;RequirementsBoard.render(true)');
  const restored=await js('({left:document.querySelector(".rq-kanban").scrollLeft,top:document.querySelector("#rqLane-ready").scrollTop})');
  assert.ok(restored.left>=349,'refresh preserves horizontal canvas position');assert.ok(restored.top>=159,'refresh preserves vertical position within a column');
  report.checks.push('six widths keep five aligned columns and vertically stacked cards; narrow canvas scroll and refresh positions persist');
  win.setContentSize(1366,900);await wait(100);
  await archive('archived');
  assert.equal(await js('document.querySelectorAll("[data-rq-bot]").length'),0,'archive has no automation entry');
  assert.equal(await js('document.querySelectorAll(".rq-lane").length'),1);
  assert.equal(await js('!!document.querySelector(".rq-archive [data-rq-open=closed-0]")'),true);
  assert.equal(await js('!!document.querySelector("[data-rq-open=delivered-0]")'),false);
  await click('#hbSearch');await win.webContents.insertText('归档');
  assert.equal(await js('document.querySelectorAll(".rq-card").length'),1);
  await click('[data-rq-open="closed-0"]');assert.ok(await js('!!document.querySelector(".rq-detail")'));await click('[data-rq-dismiss]');
  await clear();
  assert.equal(await js('document.querySelector("#rqArchive").value'),'archived','clearing a query keeps the chosen archive location');
  await archive('active');
  assert.equal(await js(`document.querySelectorAll('${robot}').length`),1);
  assert.equal(await js('document.querySelectorAll(".rq-lane").length'),5);
  assert.equal(await js('document.querySelector("#rqArchive").value'),'active');
  report.checks.push('archive is a separate filter with searchable historical detail; clearing search retains archive and switching returns to active board');
  await click('[data-rq-open="intake-0"]');await click('[data-rq-edit]');assert.ok(await js('!!document.querySelector("#rqEditForm")'));
  await click('#rqEditForm [name="title"]');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Home'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'Home'});
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'End',modifiers:['shift']});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'End',modifiers:['shift']});
  await win.webContents.insertText('更新后的真实表单标题');
  await click('.rq-detail-footer [type="submit"]');await wait(120);
  assert.equal(await js('tasks[0].title'),'更新后的真实表单标题');assert.equal(await js('fixtureCalls.find(x=>x[0]==="patch")[2].requirementVersion'),1);
  report.checks.push('real mouse/keyboard edits title and preserves CAS version');
  assert.equal(await js('!!document.querySelector("[data-rq-chat]")'),false,'preparation must not expose a stale execution chat');
  await click('[data-rq-dismiss]');
  assert.equal(await js('document.activeElement.dataset.rqOpen'),'intake-0','saving and rebuilding the board retains a valid return focus');
  await click('[data-rq-open="delivering-0"]');
  await click('[data-rq-chat]');assert.ok(await js('fixtureCalls.some(x=>x[0]==="chat"&&x[1]==="delivering-0")'));
  report.checks.push('same Task id opens its unified conversation');
  await js('RequirementsBoard.move("ready-0","clarifying")');
  assert.equal(await js('tasks.find(t=>t.id==="ready-0").triageStage'),'clarifying');
  const triagePatches=await js('fixtureCalls.filter(c=>c[0]==="patch").length');
  await js('RequirementsBoard.move("ready-0","delivering")');
  await js('RequirementsBoard.move("ready-0","delivered")');
  await js('RequirementsBoard.move("delivering-0","ready")');
  await js('RequirementsBoard.move("shared-only","ready")');
  assert.equal(await js('fixtureCalls.filter(c=>c[0]==="patch").length'),triagePatches);
  await js('RequirementsBoard.move("ready-0","ready")');
  await js('RequirementsBoard.move("delivering-0","reviewing")');
  assert.equal(await js('fixtureCalls.some(c=>c[0]==="submit-review")'),false,'running work cannot submit a premature review');
  await js('Object.assign(tasks.find(t=>t.id==="delivering-0"),{canSubmitReview:true,ai:{state:"stopped"}});RequirementsBoard.render(true)');
  await js('RequirementsBoard.move("delivering-0","reviewing")');
  assert.equal(await js('fixtureCalls.some(c=>c[0]==="submit-review")'),false);
  await click('[data-rq-submit-review]');
  assert.deepEqual(await js('fixtureCalls.filter(c=>c[0]==="submit-review").at(-1)'),['submit-review','delivering-0']);
  assert.equal(await js('tasks.find(t=>t.id==="delivering-0").requirementStage'),'reviewing','in-progress work can be submitted for verification');
  await js('RequirementsBoard.move("approval-only","delivered")');
  assert.deepEqual(await js('fixtureCalls.filter(c=>c[0]==="review").at(-1)'),['review','approval-only']);
  assert.equal(await js('tasks.find(t=>t.id==="approval-only").status'),'done','verified work can be completed through the review endpoint');
  report.checks.push('preparation stays guarded while in-progress work submits a review request and verified work completes through Hub review');
  await click('#hbSearch');await win.webContents.insertText('no matches for this search');await wait(120);assert.ok(await js('!!document.querySelector(".rq-empty")'));
  await click('[data-rq-clear]');assert.equal(await js('document.querySelectorAll(".rq-lane").length'),5);
  const callsBeforeCreation=await js('fixtureCalls.filter(x=>["assign","patch"].includes(x[0])).length');
  await click('#hbAdd');assert.deepEqual(await js('fixtureCalls.at(-1)'),['create',{source:'需求池',requirement:true,saveOnly:true,triageStage:'intake',projectId:'',kind:'requirement'}]);
  await click('[data-rq-create="ready"]');assert.equal(await js('fixtureCalls.at(-1)[1].triageStage'),'ready');
  assert.equal(await js('fixtureCalls.filter(x=>["assign","patch"].includes(x[0])).length'),callsBeforeCreation);
  await js('window.chatCreates=[];window.openCreateEntry=options=>{chatCreates.push(options);return true};void 0;');
  assert.equal(await js('JSON.stringify({show:document.querySelector("#historyBoard").classList.contains("show"),toggle:!!document.querySelector("#hbAddMenuToggle"),hidden:document.querySelector("#hbAddMenuToggle")?.hidden,display:getComputedStyle(document.querySelector("#hbAddMenuToggle")||document.body).display})'),JSON.stringify({show:true,toggle:true,hidden:false,display:'grid'}));
  await click('#hbAddMenuToggle');assert.equal(await js('document.querySelector("#rqCreateMenu").hidden'),false);
  assert.equal(await js('document.querySelectorAll("#rqCreateMenu [role=menuitem]").length'),2);
  await click('#rqCreateMenu [data-rq-create-chat]');await wait(80);
  assert.equal(await js('chatCreates.length'),1);
  assert.equal(await js('chatCreates[0].pluginId'),'work.requirement.create');
  assert.equal(await js('Object.hasOwn(chatCreates[0],"prefill")'),false);
  assert.equal(await js('document.querySelector("#historyBoard").classList.contains("show")'),false);
  report.checks.push('requirement chat creation selects only the requirement plugin and closes the board before navigation');
  await js('window.openCreateEntry=null;void 0;');
  await js('openTaskCenter();'); await wait(80);
  await click('#hbAddMenuToggle'); await key('ArrowDown');
  assert.equal(await js('document.activeElement.dataset.rqCreateManual'),'intake');
  await key('Escape');
  assert.equal(await js('document.querySelector("#rqCreateMenu").hidden'),true);
  assert.equal(await js('document.activeElement.id'),'hbAddMenuToggle');
  await click('.rq-menu-toggle');await click('[data-rq-view="gantt"]');
  assert.equal(await js('document.querySelector(".gv-q").getClientRects().length'),0);
  const month=await js('document.querySelector(".gv-nav b").textContent');
  await click('[data-gvnav="-1"]');assert.notEqual(await js('document.querySelector(".gv-nav b").textContent'),month);
  await click('[data-gvnav="1"]');await click('[data-gvod]');assert.equal(await js('document.querySelector("[data-gvod]").checked'),true);
  await click('[data-gvod]');
  assert.equal(await js('[...document.querySelectorAll(".gv-bar[data-rq-open]")].every(node=>node.tabIndex===0)'),true);
  await click('[data-rq-view="kanban"]');
  report.checks.push('Gantt navigation and overdue filtering work with one shared search and keyboard-accessible tasks');
  const patchesBefore=await js('fixtureCalls.filter(row=>row[0]==="patch").length');
  await js(`window.automationOpens=[];window.WorkAutomationSheet={open:async options=>automationOpens.push(options)};
   window.scheduleRoutes=[];window.openSchedulesEntry=options=>scheduleRoutes.push(options);void 0;`);
  await click('[data-rq-open="ready-0"]');await click('.rq-detail-more summary');await click('[data-rq-automation]');
  assert.deepEqual(await js('automationOpens[0].proposal.acceptance'),['内容完整','文件可打开']);
  assert.equal(await js('automationOpens[0].proposal.enabled'),false);
  const source=await js('SoduWorkAPI.getTask("ready-0")');
  assert.deepEqual(await js('automationOpens[0].sourceRequirement'),{
   id:source.id,title:source.title,requirementVersion:source.requirementVersion});
  assert.equal(await js('typeof automationOpens[0].onCreated'),'undefined');
  // New drafts are independent. A previously linked requirement opens its own schedule.
  await js('tasks.find(row=>row.id==="ready-3").automationScheduleId="existing-schedule";RequirementsBoard.render(true)');
  await click('[data-rq-open="ready-3"]');
  assert.equal(await js('document.querySelector("[data-rq-automation]").textContent'),'查看自动化');
  await click('.rq-detail-more summary');await click('[data-rq-automation]');
  assert.deepEqual(await js('scheduleRoutes'),[{scheduleId:'existing-schedule'}]);
  assert.equal(await js('automationOpens.length'),1);
  assert.equal(await js('fixtureCalls.filter(row=>row[0]==="patch").length'),patchesBefore);
  report.checks.push('automation keeps criteria and the source version, and opens the linked schedule without a second draft or patch');
  await click('[data-rq-open="ready-1"]');await click('.rq-detail-more summary');
  await js(`window.readTask=SoduWorkAPI.getTask;SoduWorkAPI.getTask=id=>new Promise(resolve=>{
    window.finishAutomationRead=()=>resolve(readTask(id));
  });void 0;`);
  await click('[data-rq-automation]');
  await js(`SoduWorkAPI.getTask=readTask;window.dispatchEvent(new CustomEvent("soduwork-data-scope-changed"));finishAutomationRead()`);await wait(120);
  assert.equal(await js('!!document.querySelector(".rq-detail")'),false);
  assert.equal(await js('automationOpens.length'),1);
  assert.equal(await js('scheduleRoutes.length'),1);
  assert.equal(await js('fixtureCalls.filter(row=>row[0]==="patch").length'),patchesBefore);
  report.checks.push('identity change closes private detail and ignores a delayed automation authorization response');
  await js('tasks[0].canViewExecution=false;tasks[0].canEditRequirement=false;tasks[0].myRoles=[];tasks[0].readOnly=true;RequirementsBoard.render(true)');
  await click('[data-rq-scope="all"]');
  await click('[data-rq-open="intake-0"]');assert.equal(await js('!!document.querySelector(".rq-detail [data-rq-chat],.rq-detail [data-rq-journey],#rqEditForm")'),false);
  report.checks.push('shared viewer cannot enter private chat or execution, or edit');
  await click('[data-rq-dismiss]');assert.equal(await js('document.activeElement.dataset.rqOpen'),'intake-0');
  await click('[data-rq-scope="created"]');await setting('Group','owner');
  assert.equal(await js('document.querySelector("#rqSort").disabled'),true,'kanban keeps its fixed recent-activity order');
  await click('[data-rq-view="list"]');await setting('Sort','created');await filter('priority','high');
  const aliceIds=await ids();await js('RequirementsBoard.close()');assert.equal(await js('document.querySelector("#historyBoard").classList.contains("show")'),false);await js('openTaskCenter()');await wait(100);
  assert.deepEqual(await ids(),aliceIds);assert.equal(await js('document.querySelector("[data-rq-view=list]").getAttribute("aria-pressed")'),'true');
  await click('#hbSearch');await win.webContents.insertText('GitHub');
  await reload();await wait(150);
  assert.equal(await js('document.querySelector("[data-rq-view=list]").getAttribute("aria-pressed")'),'true');
  assert.equal(await js('document.querySelector("#rqGroup").value'),'owner');
  assert.equal(await js('document.querySelector("#rqSort").value'),'created');
  assert.equal(await js('document.querySelector("#hbSearch").value'),'','temporary search text is not persisted');
  assert.deepEqual(await ids(),['ready-2']);
  await click('.rq-menu-toggle');await click('[data-rq-view="gantt"]');
  await click('[data-gvnav="-1"]');await click('[data-gvod]');
  assert.equal(await js('document.querySelector("[data-gvod]").checked'),true);
  await click('[data-rq-view="list"]');
  await click('#rqFilterToggle');
  assert.equal(await js('document.querySelector("#rqFilters").matches(":popover-open")'),true);
  assert.ok(await js('document.querySelector("#rqFilters").childElementCount')>0);
  await js('fixtureIdentity="fixture:bob:tasks";window.dispatchEvent(new CustomEvent("soduwork-data-scope-changed"))');await wait(120);
  assert.equal(await js('document.querySelector("#rqFilters").matches(":popover-open")'),false);
  assert.equal(await js('document.querySelector("#rqFilters").childElementCount'),0,'old account filter options must be discarded');
  assert.equal(await js('document.querySelector("[data-rq-view=kanban]").getAttribute("aria-pressed")'),'true');
  assert.equal(await js('document.querySelector("#rqGroup").value'),'stage');
  assert.equal(await js('document.querySelector("#rqSort").value'),'updated');
  assert.equal(await js('document.querySelector("#rqChips").hidden'),true);
  assert.equal(await js('document.querySelector("[data-rq-scope=actionable]").getAttribute("aria-pressed")'),'true');
  await click('.rq-menu-toggle');await click('[data-rq-view="gantt"]');
  assert.equal(await js('document.querySelector("[data-gvod]").checked'),false);
  assert.equal(await js('document.querySelector(".gv-nav b").textContent'),month,'another account starts on the current month');
  await js('fixtureIdentity="fixture:alice:tasks";window.dispatchEvent(new CustomEvent("soduwork-data-scope-changed"))');await wait(120);
  assert.equal(await js('document.querySelector("[data-rq-view=list]").getAttribute("aria-pressed")'),'true');
  assert.equal(await js('document.querySelector("#rqGroup").value'),'owner');assert.equal(await js('document.querySelector("#rqSort").value'),'created');
  assert.deepEqual(await ids(),['ready-2']);
  report.checks.push('view/filter/group/sort survive close and browser reload, search stays temporary, and switching accounts restores only each account’s own preferences');
  report.checks.push('identity changes close stale filter popovers, discard private options and reset temporary Gantt month/overdue state');
  await clear();await click('[data-rq-view="kanban"]');await setting('Group','stage');
  await js('window.originalRows=tasks;const sample=tasks.find(t=>t.id==="ready-0");tasks=Array.from({length:85},(_,i)=>({...structuredClone(sample),id:"bulk-"+i,title:"分页记录 "+i}));RequirementsBoard.render(true)');
  assert.equal((await ids()).length,40);await click('[data-rq-more="ready"]');assert.equal((await ids()).length,80);
  await click('[data-rq-more="ready"]');assert.equal((await ids()).length,85);assert.equal(new Set(await ids()).size,85);
  await click('[data-rq-view="list"]');assert.equal((await ids()).length,80);
  await click('[data-rq-more="list"]');assert.equal((await ids()).length,85);assert.equal(new Set(await ids()).size,85);
  await js('tasks=originalRows;RequirementsBoard.render(true)');
  report.checks.push('85-record board and table paginate through real more buttons without missing or duplicated records');
  await js('window.retainedCard=document.querySelector(".hb-body [data-rq-open]");window.retainedBody=document.querySelector(".hb-body");retainedCard.focus();retainedBody.scrollTop=40;window.retainedTop=retainedBody.scrollTop;Store.taskState="stale";dispatchEvent(new CustomEvent("soduwork-task-source"))');
  assert.equal(await js('document.querySelector("#rqConnection").hidden'),false);
  assert.equal(await js('retainedCard===document.querySelector(".hb-body [data-rq-open]")'),true,'connection failure preserves card DOM');
  assert.equal(await js('document.activeElement===retainedCard'),true,'connection notice preserves keyboard focus');
  assert.equal(await js('retainedBody.scrollTop===retainedTop'),true,'connection notice preserves scroll');
  await js('Store.taskState="ready";dispatchEvent(new CustomEvent("soduwork-task-source"))');
  assert.equal(await js('document.querySelector("#rqConnection").hidden'),true);
  assert.equal(await js('retainedCard===document.querySelector(".hb-body [data-rq-open]")'),true,'unchanged recovery preserves card DOM');
  report.checks.push('temporary disconnection and recovery preserve card DOM, keyboard focus and scroll with an inline notice');
  await js('Store.taskState="offline";RequirementsBoard.render()');assert.equal(await js('document.querySelectorAll(".rq-card").length'),0);
  assert.deepEqual(await js('fixtureErrors'),[]);report.ok=true;
 }catch(error){report.error=String(error.stack||error);if(win){report.runtimeErrors=await win.webContents.executeJavaScript('fixtureErrors').catch(()=>[]);fs.writeFileSync(path.join(output,'failure.png'),(await win.webContents.capturePage()).toPNG());}}
 finally{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));app.exit(report.ok?0:1);}
});
