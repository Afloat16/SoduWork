'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const enabled = agentId => ({enabled:true,agentId});
const health = {ok:true, accessControl:{supported:true,modes:['standard','full']}};

function fixture(records = new Map()) {
  const task = {id:'one', status:'todo', projectId:'p', ownerClientId:'client', assigneeUserId:'alice',
    requirementVersion:1, requirementStage:'ready', repoId:'repo', repositoryIssue:{catalogId:'catalog'}};
  const events = {}, timers = [], intervals = [], calls = [];
  let now = Date.now();
  const api = {clientId:'client', taskStorageKey:()=>'fixture@client@alice',
    clientAuthSnapshot:()=>({online:true,user:{id:'alice'},clientId:'client',requestsAllowed:true}),
    getTask:async id=>({...ctx.tasks.find(t=>t.id===id)}),
    dispatchClaimedIssue:async (t,id)=>{ calls.push(['issue', t.id,id]); return {state:'started'}; }};
  const ctx = {tasks:[task], SoduWorkAPI:api, Store:{taskState:'ready'}, URL,
    soduWorkAPI:{conversationSession:{probe:async()=>health}},
    Requirements:{isRequirement:()=>true,stage:t=>t.requirementStage},
    addEventListener:(name,fn)=>(events[name]??=[]).push(fn),
    Date:{now:()=>now}, setTimeout:fn=>timers.push(fn),
    setInterval:(fn,ms)=>intervals.push({fn,ms}),
    localStorage:{getItem:k=>records.get(k),setItem:(k,v)=>records.set(k,v)},
    RequirementBotExecute:{eligible:()=>true,run:async(t,opt)=>{calls.push(['file',opt.artifactOnly,opt.adapterId]);return {ok:true};}}};
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['requirements-view','requirement-bot-review','requirement-bots']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/requirements',file+'.js'),'utf8'),ctx);
  }
  ctx.RequirementBotReview.run = async (t,opt)=>{ calls.push(['review', t.reviewArtifactId,opt.adapterId]); return {ok:true}; };
  const drain = async () => {
    for (let i = 0; i < 20 && timers.length; i++) {
      timers.shift()(); await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(timers.length,0,'bot must settle without polling itself');
  };
  return {task, ctx, api, calls, bot:ctx.RequirementBots, records, drain, advance:ms=>{now+=ms;},
    tick:async()=>{
      for (const {fn,ms} of intervals) {
        assert.ok(ms>=30000,'only a low-frequency refresh is needed');
        now+=ms; await fn();
      }
      await drain();
    },
    fire:name=>events[name].forEach(fn=>fn({}))};
}

test('project automation picks one assignment, executes it, and reviews only its assigned fixed version', async()=>{
  const {bot,task,ctx,api,calls,drain,tick,fire,records}=fixture();
  const picks=[];
  api.claimNextRequirement=async plan=>{
    picks.push({...plan});
    task.claimedByMe=true;
    return {ok:true,state:'claimed',taskId:task.id};
  };
  ctx.tasks.push({...task,id:'foreign',projectId:'another',claimedByMe:true},
    {...task,id:'foreign-review',projectId:'another',requirementStage:'reviewing',canReview:true,
      reviewRequestId:'other',reviewArtifactId:'unrelated'});
  assert.equal(bot.configurePlan({projectId:'',includePool:true}),false);
  assert.equal(bot.configurePlan({projectId:'p',includePool:'true'}),false);
  assert.ok(bot.configure('review',{agentId:'qwen'}));
  assert.ok(bot.configurePlan({projectId:'p',includePool:false}));
  await drain();
  assert.deepEqual(picks,[{projectId:'p',includePool:false,agentId:'pi',accessMode:'full'}]);
  assert.deepEqual(calls,[['issue','one','pi']]);
  assert.equal(bot.enqueue(ctx.tasks[1]),false);
  await bot.claimed(ctx.tasks[1]);
  Object.assign(task,{status:'doing',requirementStage:'reviewing',canReview:false,
    reviewArtifactId:'fixed',reviewRequestId:'approval'});
  fire('soduwork-work-task-change');await drain();
  assert.equal(calls.length,1);
  task.canReview=true;
  fire('soduwork-approvals-changed');await drain();
  assert.deepEqual(calls,[['issue','one','pi'],['review','fixed','qwen']]);
  assert.deepEqual({...fixture(records).bot.read().plan},{projectId:'p',includePool:false});
  assert.equal(bot.configure('execute',{enabled:false}),false);
  assert.ok(bot.configurePlan(null));
  assert.equal(bot.read().plan,null);
  assert.equal(bot.read().execute.enabled,false);
  assert.equal(bot.read().review.enabled,false);
  await tick();
  assert.equal(picks.length,1);
  assert.equal(calls.length,2);
});

function fileJob() {
  const f = fixture();
  delete f.task.repoId;
  delete f.task.repositoryIssue;
  Object.assign(f.task, {claimedByMe:true, origin:'local', triageStage:'ready', updatedAt:f.ctx.Date.now(),
    readOnly:false, canViewExecution:true, myRoles:['assignee','executor']});
  f.api.claimNextRequirement=async()=>({ok:true,state:'busy'});
  f.ctx.crypto=require('node:crypto');
  const sessions=f.ctx.soduWorkAPI.conversationSession;
  sessions.open=async options=>({ok:true,ref:'s',sessionId:options.requirementBotReworkId?'revision':'original',
    adapterId:'pi',accessControl:health.accessControl,snapshot:{accessPolicy:{mode:'full'}}});
  sessions.bindTask=async()=>({ok:true});
  sessions.release=async()=>{};
  sessions.send=async(ref,text,files,opts)=>{ f.calls.push(opts.taskExecution);return {ok:true,accepted:true}; };
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/requirements/requirement-bot-execute.js'),'utf8'),f.ctx);
  f.reject=()=>{
    Object.assign(f.task,{status:'doing',requirementStage:'delivering',canContinueExecution:true,claimedByMe:false,
      hasExecutionHistory:true,workRouting:{
        conversationTurn:{executor:'native',conversationId:'original',state:'completed',botAgentId:'local:pi',
          requirementBot:{...f.calls[0].requirementBot}},
        reworkPending:{state:'awaiting_executor',requestId:'first',versionId:'v1',ref:'conversation:original',
          feedback:'Private review feedback',botFileIds:['original-file']}}});
    f.fire('soduwork-work-task-change');
  };
  return f;
}

test('an opted-in local bot revises the rejected version once and waits for a person after a second rejection',async()=>{
  const f=fileJob();
  const plan={projectId:'p',includePool:false,rework:true};
  assert.equal(f.bot.configurePlan({...plan,rework:'true'}),false);
  f.bot.configurePlan(plan); await f.drain();
  assert.equal(f.calls[0].requirementBot.allowRework,true);
  f.reject(); await f.drain(); await f.tick();
  assert.equal(f.calls.length,2);
  const revision=f.calls[1];
  assert.equal(revision.reworkSession,true);
  assert.equal(revision.expectedReworkRequestId,'first');
  assert.equal(revision.requirementBot.reworkRequestId,'first');
  assert.equal(revision.requirementBot.allowRework,undefined);
  const routing=f.task.workRouting;
  Object.assign(routing.conversationTurn,{conversationId:'revision',requirementBot:revision.requirementBot,reworkRequestId:'first'});
  const first=routing.reworkPending;
  delete routing.reworkPending;
  assert.equal(f.bot.activity('execute').reason,'自动返修中');
  routing.reworkPending={...first,requestId:'second',versionId:'v2',ref:'conversation:revision'};
  await f.tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.bot.activity('execute').state,'attention');
  assert.doesNotMatch([...f.records.values()].join(''),/Private review feedback|original-file/);
});

test('a review cannot start a correction without the original executor grant and live project settings',async()=>{
  for (const scenario of ['default','disabled','changed','stale','unknown','manual','unrelated','missing','transferred']) {
    const f=fileJob(), plan={projectId:'p',includePool:false,rework:true};
    if(scenario==='default') delete plan.rework;
    f.bot.configurePlan(plan); await f.drain();
    if(scenario==='default') assert.equal(f.calls[0].requirementBot.allowRework,undefined);
    f.reject();
    const {conversationTurn:turn,reworkPending:pending}=f.task.workRouting;
    if(scenario==='default') turn.requirementBot.allowRework=true;
    if(scenario==='disabled') f.bot.configurePlan(null);
    if(scenario==='changed') f.bot.configure('execute',{accessMode:'standard'});
    if(scenario==='stale') f.api.getTask=async()=>({...f.task,requirementVersion:2});
    if(scenario==='unknown') pending.ref='conversation:different';
    if(scenario==='manual') delete pending.botFileIds;
    if(scenario==='unrelated') { turn.conversationId='new'; pending.ref='conversation:new'; }
    if(scenario==='missing') pending.botFileIds=[];
    if(scenario==='transferred') f.task.assigneeUserId='other';
    await f.drain(); await f.tick();
    assert.equal(f.calls.length,1,scenario);
  }
});

test('panel tracks safe retries, stalled activity and failure without handing off or resending',async()=>{
  const f=fixture(), notices=[];
  f.ctx.petSay=text=>notices.push(text);
  f.task.claimedByMe=true;
  assert.equal(f.bot.activity('execute').state,'paused');
  let probes=0;
  f.ctx.soduWorkAPI.conversationSession.probe=async()=>{
    if(!probes++)throw Object.assign(Error('private reason'),{status:429});
    return health;
  };
  f.bot.configure('execute',enabled('pi')); await f.drain();
  const wait=f.bot.activity('execute');
  assert.equal(wait.state,'waiting');
  assert.ok(wait.retryAt>f.ctx.Date.now());
  assert.equal(wait.taskId,'one');
  assert.equal(f.calls.length,0);
  await f.tick();
  Object.assign(f.task,{status:'doing',requirementStage:'delivering',updatedAt:f.ctx.Date.now()});
  assert.equal(f.bot.activity('execute').state,'running');
  f.advance(30*60000);await f.tick();await f.tick();
  assert.equal(f.bot.activity('execute').state,'attention');
  assert.equal(notices.filter(x=>/30/.test(x)).length,1);
  f.task.updatedAt=f.ctx.Date.now();
  assert.equal(f.bot.activity('execute').state,'running');
  f.task.issueDeliveryBlock='execution_failed';
  assert.equal(f.bot.activity('execute').state,'failed');
  f.task.assigneeUserId='bob';
  assert.equal(f.bot.activity('execute').taskId,undefined);
  assert.equal(f.calls.length,1);
});

test('project pickup does not trust a claim receipt or execute when a live projection disagrees',async()=>{
  for(const change of [{claimedByMe:false},{claimedByMe:undefined},{projectId:'other'},{ownerClientId:'other'},
    {assigneeUserId:'bob'},{hasExecutionHistory:true}]){
    const {bot,api,task,drain,calls}=fixture();
    api.claimNextRequirement=async plan=>{
      assert.equal(plan.includePool,true);
      Object.assign(task,{claimedByMe:true},change);
      return {ok:true,state:'claimed',taskId:task.id};
    };
    bot.configurePlan({projectId:'p',includePool:true});
    await drain();
    assert.deepEqual(calls,[]);
  }
});

test('project pickup distinguishes access and configuration problems from temporary outages',async()=>{
  for (const [status,hint] of [[401,/登录/],[403,/权限/],[404,/项目不可用/],[422,/接单设置/],[503,/自动重试/]]){
    const {bot,api,drain,calls,tick}=fixture();
    let picks=0;
    api.claimNextRequirement=async()=>{picks++;throw Object.assign(Error('private server message'),{status});};
    bot.configurePlan({projectId:'p',includePool:true});await drain();
    assert.match(bot.planStatus(),hint);
    assert.doesNotMatch(bot.planStatus(),/private server/);
    await tick();
    assert.equal(picks,[403,404,422].includes(status)?1:2);
    assert.deepEqual(calls,[]);
  }
});

test('a lost pickup acknowledgement reconciles the existing claim without replaying execution',async()=>{
  const {bot,api,task,drain,calls,fire,tick}=fixture();
  let picks=0;
  api.claimNextRequirement=async()=>{
    if(++picks===1){task.claimedByMe=true;throw Error('lost receipt');}
    return {ok:true,state:'busy'};
  };
  bot.configurePlan({projectId:'p',includePool:true});
  await drain();
  assert.equal(picks,1);
  assert.deepEqual(calls,[]);
  for(let n=0;n<4;n++){fire('soduwork-work-task-change');await drain();}
  assert.equal(picks,1);
  await tick();
  assert.equal(picks,2);
  assert.deepEqual(calls,[['issue','one','pi']]);
});

test('disabling full automation during pickup, an unhealthy agent, and corrupt project settings fail closed',async()=>{
  const {bot,api,task,ctx,calls,records,tick,drain}=fixture();
  let picks=0;
  api.claimNextRequirement=async()=>{
    picks++; bot.configurePlan(null); task.claimedByMe=true;
    return {ok:true,state:'claimed',taskId:task.id};
  };
  ctx.soduWorkAPI.conversationSession.probe=async()=>({ok:false});
  bot.configurePlan({projectId:'p',includePool:false});
  await drain();
  assert.equal(picks,0);
  ctx.soduWorkAPI.conversationSession.probe=async()=>health;
  await tick();
  assert.equal(picks,1);
  records.set(api.taskStorageKey()+':requirement-bots-v1',JSON.stringify({
    execute:enabled('pi'),review:enabled('qwen'),plan:{includePool:true}}));
  bot.schedule();await drain();
  assert.equal(bot.read().execute.enabled,false);
  assert.deepEqual(calls,[]);
});

test('execution and review persist independent permissions and plugins and pin them to new work', async()=>{
  const {bot,task,ctx,api,records,drain,calls}=fixture();
  for(const mode of ['execute','review']){
    assert.deepEqual({...bot.read()[mode]}, {enabled:false,agentId:'pi',accessMode:'full',pluginId:''});
  }
  assert.equal(bot.configure('review',{accessMode:'invalid'}),false);
  assert.equal(bot.configure('execute',{pluginId:3}),false);
  task.claimedByMe=true;
  ctx.tasks.push({...task,id:'local',repoId:null,repositoryIssue:null},
    {...task,id:'review',status:'doing',requirementStage:'reviewing',canReview:true,reviewArtifactId:'artifact',reviewRequestId:'review'});
  api.dispatchClaimedIssue=async(t,id,opt)=>{calls.push(['issue',id,opt.accessMode,opt.requireClaim,opt.pluginId]);return {state:'started'};};
  for(const [mode,runner] of [['execute',ctx.RequirementBotExecute],['review',ctx.RequirementBotReview]]){
    runner.run=async(t,opt)=>{calls.push([mode,opt.adapterId,opt.accessMode,opt.pluginId]);return {ok:true};};
  }
  bot.configure('execute',{...enabled('pi'),pluginId:'writer'});
  bot.configure('review',{...enabled('qwen'),accessMode:'standard',pluginId:'checker'});
  await drain();
  assert.deepEqual(calls,[['issue','pi','full',true,undefined],['execute','pi','full','writer'],['review','qwen','standard','checker']]);
  const again=fixture(records).bot;
  assert.equal(again.read().review.accessMode,'standard');
  assert.equal(again.read().execute.pluginId,'writer');
  again.configure('execute',{pluginId:''});
  assert.equal(again.read().review.pluginId,'checker');
});

test('automation without a plugin never requires a catalog lookup',async()=>{
  const {bot,api,ctx}=fixture();
  ctx.ChatPluginMentionModel=require('../components/panels/chat-plugin-mention-model');
  let reads=0;
  api.pluginCatalog=async()=>{reads++;throw Error('catalog offline');};
  for(const mode of ['execute','review']){
    assert.deepEqual(structuredClone(await bot.selectedPlugins(bot.read()[mode].pluginId)),[]);
  }
  assert.equal(reads,0);
  await assert.rejects(bot.selectedPlugins('checker'),/catalog offline/);
});

test('the bot catalog excludes disabled, missing, interactive and workflow-only plugins',async()=>{
  const {bot,api,ctx}=fixture();
  ctx.ChatPluginMentionModel=require('../components/panels/chat-plugin-mention-model');
  api.pluginCatalog=async()=>({items:[
    {pluginId:'ok',name:'Checker',personal:true},
    {pluginId:'uninstalled'},
    {pluginId:'missing',personal:true,dependencyReadiness:{missingMcp:['server']}},
    {pluginId:'disabled',personal:true,enabled:false},
    {pluginId:'task',installed:true,entrypoints:{conversation:false}},
    {pluginId:'flow',installed:true,template:'workflow'},
    {pluginId:'form',installed:true,inputs:[{key:'count',type:'number',required:true}]},
  ]});
  assert.deepEqual(structuredClone(await bot.plugins()),[{id:'ok',name:'Checker'}]);
  await assert.rejects(bot.selectedPlugins('form'));
});

test('changing the bot permission or plugin during a probe invalidates the pending send',async()=>{
  for (const change of [{accessMode:'standard'},{pluginId:'other'}]){
    const {bot,task,ctx,drain,calls}=fixture();
    ctx.soduWorkAPI.conversationSession.probe=async()=>{bot.configure('execute',change);return health;};
    bot.configure('execute',enabled('pi'));
    await bot.claimed(task); await drain();
    assert.deepEqual(calls,[]);
  }
});

test('legacy Hub needs a direct successful claim, never an incoming assignment', async () => {
  const {task,bot,calls,fire,drain} = fixture();
  await bot.claimed(task);
  bot.configure('execute',enabled('codex-harness')); fire('soduwork-work-task-change'); await drain();
  assert.deepEqual(calls,[]);
  await Promise.all([bot.claimed(task),bot.claimed(task)]); await drain();
  await bot.claimed(task); await drain();
  bot.configure('execute',enabled('qwen')); await bot.claimed(task); await drain();
  task.projectId='other'; task.id='two'; await bot.claimed(task); await drain();
  assert.deepEqual(calls,[['issue','one','codex-harness'],['issue','two','qwen']]);
  assert.equal(bot.read().jobs[0].status,'started');
});

test('enable, reload and task refresh recover explicit claims only, across projects and local work',async()=>{
  const {bot,task,ctx,records,calls,drain}=fixture();
  task.claimedByMe=true;
  ctx.tasks.push({...task,id:'assigned',claimedByMe:false}, {...task,id:'legacy',claimedByMe:undefined},
    {...task,id:'external',repoId:null}, {...task,id:'local',projectId:'p2',repoId:null,repositoryIssue:null},
    {...task,id:'other-user',assigneeUserId:'bob',repoId:null,repositoryIssue:null},
    {...task,id:'other-device',ownerClientId:'other'});
  bot.configure('execute',enabled('qwen')); await drain();
  assert.deepEqual(calls,[['issue','one','qwen'],['file',false,'qwen']]);
  assert.equal(bot.tasksNow().length,ctx.tasks.length);
  const restarted=fixture(records);
  restarted.task.claimedByMe=true;
  restarted.ctx.tasks.push({...restarted.task,id:'two'});
  restarted.fire('DOMContentLoaded'); await restarted.drain();
  restarted.ctx.tasks.push({...restarted.task,id:'three'});
  restarted.fire('soduwork-task-source'); await restarted.drain();
  assert.deepEqual(restarted.calls,[['issue','two','qwen'],['issue','three','qwen']]);
});

test('fresh details must confirm the same explicit claim, identity, version and destination',async()=>{
  for (const patch of [{claimedByMe:false},{claimedByMe:undefined},{claimedByMe:'true'},{id:'different'},
    {ownerClientId:'other'},{assigneeUserId:'bob'},{requirementVersion:2},{projectId:'p2'},
    {repoId:'different'},{repositoryIssue:{catalogId:'changed'}},{status:'doing'}]) {
    const {bot,task,calls,api,drain}=fixture();
    task.claimedByMe=true;
    let reads=0;
    api.getTask=async()=>{reads++; return {...task,...patch};};
    bot.configure('execute',enabled('pi')); await drain();
    assert.equal(reads,1); assert.deepEqual(calls,[]);
  }
  const {bot,task,calls,api,drain}=fixture();
  api.getTask=async()=>({...task,claimedByMe:false});
  bot.configure('execute',enabled('pi')); await bot.claimed(task); await drain();
  assert.deepEqual(calls,[],'direct event cannot override an explicit denial');
});

test('a missed notification recovers from the latest Store snapshot and stops polling when disabled',async()=>{
  const {bot,ctx,task,calls,drain,tick}=fixture();
  let refreshes=0;
  ctx.Store.refreshTasks=async()=>{
    refreshes++; task.claimedByMe=true;
    return {online:true};
  };
  await tick(); assert.equal(refreshes,0);
  bot.configure('execute',enabled('pi')); await drain(); await tick();
  assert.deepEqual(calls,[['issue','one','pi']]);
  bot.configure('execute',{enabled:false,agentId:'pi'});
  const stopped=refreshes;
  await tick(); assert.equal(refreshes,stopped);
});

test('reconnect waits for a verified snapshot and respects account authorization',async()=>{
  const {bot,ctx,task,api,calls,drain,tick}=fixture();
  const auth=api.clientAuthSnapshot();
  api.clientAuthSnapshot=()=>auth;
  bot.configure('execute',enabled('pi'));
  auth.online=false; auth.requestsAllowed=false;
  ctx.Store.taskState='stale'; task.claimedByMe=true;
  let refreshes=0;
  ctx.Store.refreshTasks=async options=>{
    if(++refreshes===1) {
      assert.equal(options.reconnect,true);
      task.id='restored';ctx.Store.taskState='ready';auth.online=true;
    }
    return {online:true};
  };
  await drain(); await tick(); assert.equal(refreshes,0);
  auth.requestsAllowed=true; await tick();
  assert.deepEqual(calls,[['issue','restored','pi']]);
});

test('a long queue rechecks each current claim and review without expiring later items',async()=>{
  const {bot,ctx,task,api,calls,advance,drain}=fixture();
  task.claimedByMe=true;
  const review={...task,status:'done',requirementStage:'reviewing',reviewRequestId:'r',canReview:true};
  ctx.tasks.push({...task,id:'next'},{...review,id:'a',reviewArtifactId:'a'},{...review,id:'b',reviewArtifactId:'b'});
  const read=api.getTask;
  api.getTask=async id=>{advance(16*60*1000); return read(id);};
  bot.configure('execute',enabled('pi')); bot.configure('review',enabled('qwen')); await drain();
  assert.deepEqual(calls.map(x=>x[1]).sort(),['a','b','next','one']);
});

test('an expired manual request still requires confirmation and canceled claims stay canceled',async()=>{
  const {bot,task,calls,advance,drain,fire}=fixture();
  assert.equal(bot.enqueue(task,true),true); advance(16*60*1000); await drain();
  assert.equal(bot.read().jobs[0].status,'blocked');
  task.id='new'; task.claimedByMe=true; bot.configure('execute',enabled('pi'));
  await bot.claimed(task); assert.equal(bot.cancel(bot.keyFor('execute',task)),true);
  fire('soduwork-task-source'); await drain(); assert.deepEqual(calls,[]);
});

test('bounded retry is limited to temporary detail reads, never ambiguous dispatch or review calls',async()=>{
  const {bot,ctx,task,api,calls,drain,tick,fire}=fixture();
  task.claimedByMe=true;
  ctx.tasks.push({...task,id:'temporary'},{...task,id:'denied'},{...task,id:'unknown'},
    {...task,id:'review',status:'done',requirementStage:'reviewing',reviewRequestId:'r',reviewArtifactId:'v',canReview:true},
    {...task,id:'good'});
  const reads={}, read=api.getTask;
  api.getTask=async id=>{
    reads[id]=(reads[id]||0)+1;
    if (id==='one' && reads[id]===1 || id==='temporary') throw Object.assign(Error('busy'),{status:503});
    if (id==='denied') throw Object.assign(Error('forbidden'),{status:403});
    return read(id);
  };
  api.dispatchClaimedIssue=async t=>{
    calls.push(t.id);
    if(t.id==='unknown')throw Object.assign(Error('lost'),{status:503});
    return {state:'started'};
  };
  ctx.RequirementBotReview.run=async()=>{calls.push('review');throw Object.assign(Error('lost'),{status:503});};
  bot.configure('execute',enabled('pi'));bot.configure('review',enabled('pi'));
  await drain();fire('focus');await drain();
  assert.deepEqual(calls.slice().sort(),['good','review','unknown']);
  assert.equal(reads.one,1,'no tight retry loop');
  for(let i=0;i<6;i++)await tick();
  assert.deepEqual(calls.slice().sort(),['good','one','review','unknown']);
  assert.equal(reads.denied,1);
  assert.ok(reads.temporary>=2 && reads.temporary<=3);
  assert.equal(bot.read().jobs.find(j=>j.id==='temporary').status,'blocked');
});

test('confirmed preflight waits retry only with a fresh claim, without starving other jobs',async()=>{
  const {bot,task,ctx,api,calls,drain,tick}=fixture();
  task.claimedByMe=true;
  ctx.tasks.push({...task,id:'next'});
  api.dispatchClaimedIssue=async (t,id,options)=>{
    calls.push([t.id,options?.requireClaim]);
    if (t.id==='next') return {state:'started'};
    return {state:'pending',reason:'DEVICE_UNAVAILABLE'};
  };
  bot.configure('execute',enabled('pi')); await drain();
  assert.deepEqual(calls,[['one',true],['next',true]]);
  await tick();
  assert.equal(calls.length,3);
  task.claimedByMe=false;
  await tick();
  assert.equal(calls.length,3);
});

test('an idle claim survives temporary runtime probes and rechecks the claim before one dispatch',async()=>{
  const f=fixture();
  Object.assign(f.task,{claimedByMe:true,hasExecutionHistory:false});
  let probes=0;
  f.ctx.soduWorkAPI.conversationSession.probe=async()=>{
    if(++probes===1)return {ok:false,state:'unknown'};
    if(probes<=4)throw Object.assign(Error('timeout'),{code:'ETIMEDOUT'});
    return health;
  };
  f.bot.configure('execute',enabled('pi'));await f.drain();
  assert.equal(f.bot.read().jobs[0].preflightCode,'PROBE_UNAVAILABLE');
  assert.equal(f.bot.retryIdle(),1);await f.drain();
  for(let i=0;i<12;i++)await f.tick();
  assert.equal(probes,5);
  assert.deepEqual(f.calls,[['issue','one','pi']]);

  for(const failure of [{state:'unknown'},{state:'missing'},{authStatus:'unauthed'},{retryable:false}]){
    const g=fixture();
    Object.assign(g.task,{claimedByMe:true,hasExecutionHistory:false});
    g.ctx.soduWorkAPI.conversationSession.probe=async()=>({ok:false,...failure});
    g.bot.configure('execute',enabled('pi'));await g.drain();
    assert.equal(g.bot.read().jobs[0].status,failure.state==='unknown'?'waiting':'blocked');
    g.task.claimedByMe=false;
    g.ctx.soduWorkAPI.conversationSession.probe=async()=>health;
    await g.tick();
    assert.deepEqual(g.calls,[]);
  }
});

test('a temporary detail outage can outlast three scans only for a confirmed idle claim',async()=>{
  const f=fixture(), read=f.api.getTask;
  Object.assign(f.task,{claimedByMe:true,hasExecutionHistory:false});
  let unavailable=true;
  f.api.getTask=async id=>{
    if (unavailable) throw Object.assign(Error('busy'),{status:503});
    return read(id);
  };
  f.bot.configure('execute',enabled('pi'));await f.drain();await f.tick();await f.tick();
  assert.equal(f.bot.read().jobs[0].status,'waiting');
  assert.equal(f.calls.length,0);
  unavailable=false;
  assert.equal(f.bot.retryIdle(),1);
  await f.drain();await f.tick();
  assert.deepEqual(f.calls,[['issue','one','pi']]);
});

test('confirmed temporary branch failures survive a restart, back off and recover without a second start',async()=>{
  const f=fixture();
  Object.assign(f.task,{claimedByMe:true,hasExecutionHistory:false});
  let attempts=0;
  const dispatch=async(t,id,opts)=>{
    assert.equal(opts.requireClaim,true);
    return ++attempts===5 ? {state:'started'} : {state:'pending',reason:'SOURCE_UNAVAILABLE',
      preflightCode:'BRANCH_UNAVAILABLE',retryable:true,detail:'private backend details'};
  };
  f.api.dispatchClaimedIssue=dispatch;
  f.bot.configure('execute',enabled('pi'));await f.drain();await f.tick();await f.tick();
  assert.equal(attempts,3);
  const [old]=f.bot.read().jobs;
  assert.equal(old.status,'waiting');
  assert.ok(old.retryAt>f.ctx.Date.now()+60000);
  assert.doesNotMatch([...f.records.values()].join(''),/private backend/);
  const second=fixture(f.records);
  Object.assign(second.task,f.task);second.api.dispatchClaimedIssue=dispatch;
  assert.match(second.bot.reason(old.key),/分支/);
  second.fire('focus');await second.drain();assert.equal(attempts,3);
  for(let i=0;i<24;i++) await second.tick();
  assert.equal(attempts,5);
  assert.equal(second.bot.read().jobs[0].status,'started');
  assert.equal(second.bot.reason(old.key),undefined);
});

test('retry now rechecks idle claims, never retries closed issues or uncertain dispatches automatically',async()=>{
  const f=fixture();
  Object.assign(f.task,{claimedByMe:true,hasExecutionHistory:false});
  for(const id of ['closed','unknown','disabled','lost','invalid','reassigned','cancel','history'])
    f.ctx.tasks.push({...f.task,id});
  f.api.dispatchClaimedIssue=async t=>{
    f.calls.push(t.id);
    if (t.id==='lost') throw Error('network');
    if (t.id==='closed') return {state:'skipped',preflightCode:'ISSUE_CLOSED',retryable:false};
    if (f.calls.length>f.ctx.tasks.length) return {state:'started'};
    return {state:'pending',reason:'DEVICE_UNAVAILABLE',retryable:t.id!=='disabled',
      preflightCode:t.id==='unknown'?'unknown secret':t.id==='invalid'?'ISSUE_FORBIDDEN':'DEVICE_STARTING'};
  };
  f.bot.configure('execute',enabled('pi'));await f.drain();
  f.ctx.tasks.find(t=>t.id==='reassigned').claimedByMe=false;
  f.ctx.tasks.find(t=>t.id==='history').hasExecutionHistory=true;
  assert.ok(f.bot.cancel(f.bot.keyFor('execute',f.ctx.tasks.find(t=>t.id==='cancel'))));
  assert.equal(f.bot.retryIdle(),1);
  await f.drain();
  for(let i=0;i<12;i++)await f.tick();
  assert.deepEqual(f.calls.slice(f.ctx.tasks.length),['one']);
  assert.equal(f.bot.retryIdle(),0);
  assert.doesNotMatch([...f.records.values()].join(''),/unknown secret/);
});

test('only idle, positively rechecked claims from the old exhausted preflight queue recover once',async()=>{
  const f=fixture();
  Object.assign(f.task,{claimedByMe:true,hasExecutionHistory:false});
  const config={enabled:true,agentId:'pi',accessMode:'full',pluginId:''};
  const jobs=[];
  for(const [id,patch] of [['one'],['canceled',{status:'canceled'}],['manual',{manual:true}],
    ['newer',{accessMode:'standard'}],['uncertain',{status:'starting'}],['other',{recheckIdleClaim:false}]]){
    const t={...f.task,id};
    if (id!=='one') f.ctx.tasks.push(t);
    jobs.push({key:f.bot.keyFor('execute',t),mode:'execute',id,agentId:'pi',accessMode:'full',pluginId:'',
      recheckIdleClaim:true,retries:2,retryAt:10,at:1,version:1,status:'blocked',manual:false,...patch});
  }
  f.records.set(f.api.taskStorageKey()+':requirement-bots-v1',JSON.stringify({execute:config,jobs}));
  f.api.dispatchClaimedIssue=async t=>{f.calls.push(t.id);throw Error('lost reply');};
  f.fire('focus');await f.drain();await f.tick();await f.tick();
  assert.deepEqual(f.calls,['one']);
});

test('a native response cannot opt into retry after submission',async()=>{
  const {bot,ctx,task,calls,drain,tick}=fixture();
  Object.assign(task,{status:'done',requirementStage:'reviewing',reviewRequestId:'r',reviewArtifactId:'v',canReview:true});
  ctx.RequirementBotReview.run=async t=>{calls.push(t.id);return {ok:false,retry:true};};
  bot.configure('review',enabled('pi')); await drain(); await tick(); await tick();
  assert.deepEqual(calls,['one']);
  assert.equal(bot.read().jobs[0].status,'blocked');
});

test('a temporary review packet outage retries before open, never after a native send',async()=>{
  for (const point of ['packet','denied','send']) {
    const {ctx,api,bot,task,drain,tick}=fixture();
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/requirements/requirement-bot-review.js'),'utf8'),ctx);
    Object.assign(task,{status:'doing',requirementStage:'reviewing',canReview:true,reviewRequestId:'r',reviewArtifactId:'v'});
    let reads=0, opens=0, sends=0;
    const unavailable=()=>{throw Object.assign(Error('offline'),{status:point==='denied'?403:503});};
    api.getAcceptanceContext=async()=>{
      reads++;
      if(reads===1 && point!=='send')unavailable();
      return {task,canDecide:true,approvalId:'r',artifactVersionId:'v',artifact:{id:'v',kind:'files'},
        requirementVersion:1,requirementTimelineRevision:'a'.repeat(64),criteria:['ok'],readiness:{canApprove:true}};
    };
    ctx.crypto=require('node:crypto');
    Object.assign(ctx.soduWorkAPI.conversationSession,{
      async open(options){
        opens++;
        assert.equal(bot.read().jobs[0].status,'starting');
        return {ok:true,ref:'local',sessionId:'s',adapterId:'pi',snapshot:{accessPolicy:{mode:'full'}},
          accessControl:health.accessControl,acceptanceSession:{...options,acceptanceAdapterId:'pi'}};
      },
      async send(){sends++;if(point==='send')unavailable();return {ok:true,accepted:true};},
      async release(){},
    });
    bot.configure('review',enabled('pi'));await drain();
    assert.equal(reads,1);
    await tick();await tick();await tick();
    assert.deepEqual([reads,opens,sends],point==='packet'?[2,1,1]:point==='denied'?[1,0,0]:[1,1,1],point);
    assert.equal(bot.read().jobs[0].status,point==='packet'?'started':'blocked');
  }
});

test('a failed native review unlocks the card after restart without replaying accepted work',async()=>{
  const sent=[];
  let failedId='';
  function setup(records) {
    const f=fixture(records), {ctx,api,task}=f;
    ctx.crypto=require('node:crypto');
    ctx.document={querySelector:()=>null};
    for(const file of ['requirement-bot-review','requirement-bot-panel'])
      vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/requirements',file+'.js'),'utf8'),ctx);
    Object.assign(task,{status:'doing',requirementStage:'reviewing',canReview:true,reviewRequestId:'r',reviewArtifactId:'v'});
    f.packet={task,canDecide:true,approvalId:'r',artifactVersionId:'v',artifact:{id:'v',kind:'files'},
      requirementVersion:1,requirementTimelineRevision:'a'.repeat(64),criteria:['ok'],readiness:{canApprove:true}};
    api.getAcceptanceContext=async()=>f.packet;
    Object.assign(ctx.soduWorkAPI.conversationSession,{
      async open(options){
        return {ok:true,ref:'ref',sessionId:'review-'+sent.length,adapterId:'pi',snapshot:{accessPolicy:{mode:'full'}},
          accessControl:health.accessControl,acceptanceSession:{...options,acceptanceAdapterId:'pi'}};
      },
      async send(ref,text,files,options){sent.push(options.submissionId);return {ok:true,accepted:true};},
      async reviewFailed(a){
        return a.sessionId==='review-0' && a.submissionId===failedId && a.timelineRevision==='a'.repeat(64) &&
          a.taskId==='one' && a.approvalId==='r' && a.artifactId==='v' && a.version===1;
      },
      async release(){},
    });
    return f;
  }
  const first=setup();
  first.bot.configure('review',enabled('pi'));await first.drain();
  assert.equal(first.bot.enqueue(first.task,true,'review'),false);
  assert.equal(sent.length,1);
  failedId=sent[0];
  const f=setup(new Map(first.records));
  await f.tick();await f.tick();
  assert.equal(f.bot.activity('review').state,'failed');
  assert.match(f.ctx.RequirementBotPanel.cardAction(f.task),/重试验收/);
  assert.equal(sent.length,1);
  for(const condition of ['closed','reassigned','changed','superseded']){
    const other=setup(new Map(f.records));
    if(condition==='closed')other.task.reviewedAt=1;
    if(condition==='reassigned')other.packet.canDecide=false;
    if(condition==='changed')other.packet.requirementTimelineRevision='b'.repeat(64);
    if(condition==='superseded')other.ctx.soduWorkAPI.conversationSession.reviewFailed=async()=>false;
    assert.equal(other.bot.enqueue(other.task,true,'review'),condition!=='closed');
    await other.drain();
    assert.equal(sent.length,1,condition);
  }
  assert.ok(f.bot.enqueue(f.task,true,'review'));
  assert.equal(f.bot.enqueue(f.task,true,'review'),false);
  await f.drain();await f.tick();
  assert.equal(sent.length,2);
  assert.equal(f.bot.read().jobs[0].status,'started');
  assert.equal(f.ctx.RequirementBotPanel.cardAction(f.task),'');
});

test('a restart rechecks interrupted reads but never replays a send with no acknowledgement',async()=>{
  for(const point of ['detail','probe','dispatch','reassigned','review']){
    const first=fixture();
    first.task.claimedByMe=true;
    if(point==='review')Object.assign(first.task,{status:'doing',requirementStage:'reviewing',
      reviewRequestId:'r',reviewArtifactId:'v',canReview:true});
    let snapshot;
    const freeze=()=>{snapshot=new Map(first.records);return new Promise(()=>{});};
    if(point==='dispatch')first.api.dispatchClaimedIssue=freeze;
    else if(point==='probe')first.ctx.soduWorkAPI.conversationSession.probe=freeze;
    else first.api.getTask=freeze;
    first.bot.configurePlan({projectId:'p',includePool:false});
    await first.drain();
    assert.ok(snapshot,point);
    const restarted=fixture(snapshot);
    Object.assign(restarted.task,first.task);
    restarted.ctx.navigator={locks:{request:(_,run)=>run()}};
    const reads=[];
    restarted.api.getTask=async id=>{
      reads.push(id);
      return point==='reassigned'? {...restarted.task,claimedByMe:false,assigneeUserId:'bob'}:restarted.task;
    };
    restarted.fire('DOMContentLoaded');await restarted.drain();await restarted.tick();
    if(point==='dispatch'){
      assert.deepEqual(restarted.calls,[]);
      assert.equal(restarted.bot.read().jobs[0].status,'blocked','an orphaned send needs manual verification');
      assert.match(restarted.bot.reason(restarted.bot.read().jobs[0].key),/执行记录/);
    }else{
      assert.deepEqual(reads,['one'],point);
      assert.deepEqual(restarted.calls,point==='reassigned'?[]:point==='review'?
        [['review','v','pi']]:[['issue','one','pi']],point);
    }
  }
});

test('switching to semi-auto while reading does not poison the next project opt-in',async()=>{
  const {bot,task,api,drain,calls}=fixture();
  task.claimedByMe=true;
  const read=api.getTask, plan={projectId:'p',includePool:false};
  api.getTask=async id=>{bot.configurePlan(null);return read(id);};
  bot.configurePlan(plan);await drain();
  assert.deepEqual(calls,[]);
  api.getTask=read;
  bot.configurePlan(plan);await drain();
  assert.deepEqual(calls,[['issue','one','pi']]);
});

test('concurrent windows share one decision and the waiting list can be canceled between starts',async()=>{
  const first=fixture(), second=fixture(first.records);
  let lock=Promise.resolve();
  const locks={request(name,run){
    assert.match(name,/alice/);
    return lock=lock.then(run);
  }};
  for(const f of [first,second]){
    f.ctx.navigator={locks};
    f.task.claimedByMe=true;
    const later={...f.task,id:'later'};
    f.ctx.tasks.push(later);
    f.api.dispatchClaimedIssue=async t=>{
      f.calls.push(t.id);
      f.bot.cancel(f.bot.keyFor('execute',later));
      return {state:'started'};
    };
  }
  first.bot.configure('execute',enabled('pi')); second.fire('DOMContentLoaded');
  await Promise.all([first.drain(),second.drain()]);
  assert.deepEqual([...first.calls,...second.calls],['one']);
  assert.equal(first.bot.read().jobs.find(j=>j.id==='later').status,'canceled');
});

test('waiting for a cross-window lock cannot dispatch work from a different signed-in scope',async()=>{
  const {bot,ctx,task,api,calls,drain,records}=fixture();
  task.claimedByMe=true;
  bot.configure('execute',enabled('pi')); await bot.claimed(task);
  ctx.navigator={locks:{request:async(name,run)=>{
    assert.match(name,/alice/);
    const queue=records.get(api.taskStorageKey()+':requirement-bots-v1');
    const auth=api.clientAuthSnapshot();
    task.assigneeUserId='bob';
    api.clientAuthSnapshot=()=>({...auth,user:{id:'bob'}});
    api.taskStorageKey=()=> 'fixture@client@bob';
    records.set(api.taskStorageKey()+':requirement-bots-v1',queue);
    await run();
  }}};
  await drain(); assert.deepEqual(calls,[]);
});

test('stop, cancel, reassignment, revision, lost authorization and source changes invalidate a queued run', async () => {
  for (const change of ['stop','switch','cancel','owner','revision','auth','project','repo','catalog','merge']) {
    const {bot,task,api,calls,drain} = fixture();
    bot.configure('execute',enabled('pi')); await bot.claimed(task);
    assert.equal(bot.read().jobs.length,1);
    switch(change){
      case 'stop': bot.configure('execute',{enabled:false,agentId:'pi'}); break;
      case 'switch': bot.configure('execute',enabled('qwen')); break;
      case 'cancel': bot.cancel(bot.read().jobs[0].key); break;
      case 'owner': task.assigneeUserId='bob'; break;
      case 'revision': task.requirementVersion++; break;
      case 'auth': api.clientAuthSnapshot=()=>({requestsAllowed:false}); break;
      case 'project': task.projectId='other'; break;
      case 'repo': task.repoId='other'; break;
      case 'catalog': task.repositoryIssue.catalogId='other'; break;
      case 'merge': task.workRouting={issueDelivery:{runId:'old'}}; break;
    }
    await drain(); assert.deepEqual(calls,[],change);
  }
});

test('an in-flight verification cannot cross logout, even after signing into the same account', async () => {
  const {bot,task,api,calls,drain,fire} = fixture();
  bot.configure('execute',enabled('pi')); await bot.claimed(task);
  api.getTask=async()=>{fire('soduwork-data-scope-changed');return task;};
  await drain();
  assert.deepEqual(calls,[]);
  assert.equal(bot.read().jobs[0].status,'starting');
  assert.equal(bot.enqueue(task,true),false);
  api.taskStorageKey=()=> 'fixture@client@bob';
  assert.equal(bot.read().execute.enabled,false);
});

test('unbound issues need per-item file delivery opt-in, regular claims use the chosen agent, no repo fallback',async()=>{
  const {bot,task,calls,drain}=fixture();
  bot.configure('execute',enabled('opencode')); delete task.repoId;
  await bot.claimed(task); await drain(); assert.deepEqual(calls,[]);
  assert.ok(bot.enqueue(task,true)); await drain();
  delete task.repositoryIssue; task.id='two'; await bot.claimed(task); await drain();
  task.id='three';task.repoId='repo'; assert.equal(bot.enqueue(task,true),false);
  assert.deepEqual(calls,[['file',true,'opencode'],['file',false,'opencode']]);
});

test('review bot deduplicates assigned evidence and leaves manual merge to the reviewer',async()=>{
  const {task,bot,calls,fire,drain}=fixture();
  Object.assign(task,{status:'done',requirementStage:'reviewing',reviewRequestId:'approval',reviewArtifactId:'v1'});
  bot.configure('execute',enabled('pi'));
  bot.configure('review',enabled('qwen'));await drain();assert.deepEqual(calls,[]);
  task.canReview=true;
  fire('soduwork-approvals-changed');await drain();
  fire('soduwork-work-task-change');await drain();
  task.reviewArtifactId='v2';fire('focus');await drain();
  task.issueDeliveryAwaitingMerge=true;task.reviewArtifactId='v3';fire('focus');await drain();
  assert.deepEqual(calls,[['review','v1','qwen'],['review','v2','qwen']]);
});

test('unknown outcomes stay blocked until an explicit retry, without persisting task text or errors',async()=>{
  const {bot,task,calls,fire,api,records,drain}=fixture();
  task.title='private task title';
  api.dispatchClaimedIssue=async()=>{calls.push('pending'); return {state:'pending',detail:'private message'};};
  bot.configure('execute',enabled('pi'));await bot.claimed(task);await drain();
  fire('focus');await bot.claimed(task);await drain();
  assert.deepEqual(calls,['pending']);assert.equal(bot.read().jobs[0].status,'blocked');
  assert.doesNotMatch([...records.values()].join(''),/private/);
  assert.ok(bot.enqueue(task,true));await drain();assert.equal(calls.length,2);
});

test('an idle, reconfirmed Issue claim supersedes a blocked project-era receipt just once',async()=>{
  const {task,bot,api,records,drain,fire,calls,ctx}=fixture();
  Object.assign(task,{claimedByMe:true,hasExecutionHistory:false});
  const key=api.taskStorageKey()+':requirement-bots-v1';
  const receipt=(t,patch={})=>({mode:'execute',key:bot.keyFor('execute',t),id:t.id,project:t.projectId,
    version:t.requirementVersion,status:'blocked',manual:false,at:1,...patch});
  const jobs=[receipt(task)];
  for(const [id,patch,prior] of [
    ['manual',{},{manual:true}],['canceled',{},{status:'canceled'}],['started',{},{status:'started'}],
    ['uncertain',{},{status:'starting'}],['modern',{},{agentId:'pi'}],['assigned',{claimedByMe:false}],
    ['history',{hasExecutionHistory:true}],['unknown',{hasExecutionHistory:undefined}],
    ['local',{repoId:null,repositoryIssue:null}],['changed',{}],['old-project',{},{project:'other'}],
  ]){
    const t={...task,id,...patch};
    ctx.tasks.push(t); jobs.push(receipt(t,prior));
  }
  records.set(key,JSON.stringify({execute:'p',review:'',jobs}));
  fire('focus'); await drain();
  assert.deepEqual(calls,[]);
  const get=api.getTask;
  api.getTask=async id=>id==='changed'?{...await get(id),hasExecutionHistory:true}:get(id);
  api.dispatchClaimedIssue=async(t,id,options)=>{
    calls.push([t.id,id,options.requireClaim]); return {state:'started'};
  };
  bot.configure('execute',enabled('pi')); await drain();
  assert.deepEqual(calls,[['one','pi',true],['manual','pi',true]]);
  assert.equal(bot.read().jobs.length,jobs.length);
  const restarted=fixture(records);
  Object.assign(restarted.task,task);
  restarted.fire('focus'); await restarted.drain();
  assert.deepEqual(restarted.calls,[]);
});

test('a cold-start recovery rechecks only an idle Issue with unchanged bot settings and has a bounded retry budget',async()=>{
  const {task,bot,api,ctx,records,drain,fire,calls,tick}=fixture();
  Object.assign(task,{claimedByMe:true,hasExecutionHistory:false});
  const config={enabled:true,agentId:'pi',accessMode:'full',pluginId:''};
  const jobs=[];
  for(const [id,patch,receipt] of [
    ['one'],['still-offline'],['history',{hasExecutionHistory:true}],['reassigned',{claimedByMe:false}],
    ['canceled',{},{status:'canceled'}],['in-flight',{},{status:'starting'}],['manual',{},{manual:true}],
    ['newer',{},{retries:0}],['exhausted',{},{retries:2}],['plugin',{},{pluginId:'other'}],
    ['standard',{},{accessMode:'standard'}],['other',{},{agentId:'codex'}],['changed'],
  ]){
    const t={...task,id,...patch};
    if(id!=='one') ctx.tasks.push(t);
    jobs.push({mode:'execute',key:bot.keyFor('execute',t),id,agentId:'pi',accessMode:'full',pluginId:'',
      recheckIdleClaim:true,version:1,status:'blocked',manual:false,at:1,...receipt});
  }
  records.set(api.taskStorageKey()+':requirement-bots-v1',JSON.stringify({execute:config,jobs}));
  const get=api.getTask;
  api.getTask=async id=>id==='changed'?{...await get(id),hasExecutionHistory:true}:get(id);
  api.dispatchClaimedIssue=async(t,id,options)=>{
    assert.equal(options.requireClaim,true);
    calls.push(t.id);
    return t.id==='one' && calls.length>2 ? {state:'started'} : {state:'pending',reason:'DEVICE_UNAVAILABLE'};
  };
  fire('focus');await drain();
  assert.deepEqual(calls,['one','still-offline']);
  await tick();await tick();await tick();
  assert.deepEqual(calls,['one','still-offline','one','still-offline','still-offline']);
  assert.equal(bot.read().jobs.find(j=>j.id==='one').status,'started');
  const restarted=fixture(records);
  Object.assign(restarted.task,task);
  restarted.ctx.tasks.push({...task,id:'still-offline'});
  restarted.fire('focus');await restarted.drain();
  assert.deepEqual(restarted.calls,[]);
});

test('a pending review started by an older client requires an explicit retry and never starts twice',async()=>{
  const {task,bot,api,records,drain,fire,calls}=fixture();
  Object.assign(task,{status:'doing',requirementStage:'reviewing',canReview:true,reviewArtifactId:'a',reviewRequestId:'r'});
  const key=bot.keyFor('review',task);
  records.set(api.taskStorageKey()+':requirement-bots-v1',JSON.stringify({review:enabled('pi'),
    jobs:[{mode:'review',key,id:task.id,agentId:'pi',version:1,status:'started'}]}));
  fire('focus'); await drain();
  assert.deepEqual(calls,[]);
  assert.ok(bot.previousReview(bot.read().jobs[0]));
  assert.equal(bot.enqueue(task,true,'review'),true);
  await drain();
  assert.deepEqual(calls,[['review','a','pi']]);
  assert.equal(bot.enqueue(task,true,'review'),false);
});

test('a previous project switch cannot opt the user into all projects or replay a previous queue',async()=>{
  const {bot,api,task,records,calls,drain}=fixture();
  records.set(api.taskStorageKey()+':requirement-bots-v1', JSON.stringify({
    execute:'p',review:'',jobs:[{mode:'execute',status:'waiting',id:task.id},
      {mode:'execute',status:'started',key:bot.keyFor('execute',task)}]}));
  bot.schedule(); await drain();
  assert.equal(bot.read().execute.enabled,false);
  assert.equal(bot.read().review.enabled,false);
  assert.equal(bot.read().jobs.length,1);
  bot.configure('execute',enabled('pi')); await bot.claimed(task); await drain();
  assert.deepEqual(calls,[]);
});

test('never substitute another runtime after a failed probe or dispatch after switch-off during a probe',async()=>{
  for(const reply of [{ok:false},{...health,authStatus:'unauthed'},{...health,authStatus:'unknown'},
    {ok:true,accessControl:{supported:true,modes:['full']}},health]){
    const {bot,ctx,task,drain,calls}=fixture();
    assert.equal(bot.configure('execute',enabled('freehand')),false);
    bot.configure('execute',enabled('codex'));
    ctx.soduWorkAPI.conversationSession.probe=async id=>{
      calls.push(id);
      if(reply===health)bot.configure('execute',{enabled:false,agentId:'codex'});
      return reply;
    };
    await bot.claimed(task); await drain();
    assert.deepEqual(calls,['codex']);
    assert.equal(bot.read().jobs[0].status,'blocked');
  }
});

test('issue and PR/MR links use only the synchronized repository and verified numeric id',()=>{
  const {ctx,task}=fixture();
  for(const [provider,repo,segment] of [['github','org/project','pull'],['gitlab','group/project/-','merge_requests']]){
    const base='https://example.invalid/'+repo;
    task.repositoryIssue={provider,url:base+'/issues/17?secret=ignored',issueIid:17};
    task.workRouting={issueDelivery:{pullRequest:{provider,number:9,url:'https://untrusted.invalid'}}};
    const links=ctx.RequirementsView.issueLinks(task);
    assert.equal(links[0].url,base+'/issues/17');assert.equal(links[1].url,base+'/'+segment+'/9');
    task.repositoryIssue.url='javascript:alert(1)';assert.equal(ctx.RequirementsView.issueLinks(task).length,0);
    task.repositoryIssue.url='https://user:password@example.invalid/p/issues/17';
    assert.equal(ctx.RequirementsView.issueLinks(task).length,0);
  }
});
