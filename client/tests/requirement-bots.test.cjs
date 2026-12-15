'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture() {
  const task = {id:'one', status:'todo', projectId:'p', ownerClientId:'client', assigneeUserId:'alice',
    requirementVersion:1, requirementStage:'ready', repoId:'repo', repositoryIssue:{catalogId:'catalog'}};
  const events = {}, timers = [], records = new Map(), calls = [];
  const api = {clientId:'client', taskStorageKey:()=>'fixture@client@alice',
    clientAuthSnapshot:()=>({online:true,user:{id:'alice'},clientId:'client',requestsAllowed:true}),
    getTask:async()=>({...task}),
    dispatchClaimedIssue:async t=>{ calls.push(['issue', t.id]); return {state:'started'}; }};
  const ctx = {tasks:[task], SoduWorkAPI:api, Store:{taskState:'ready'}, URL,
    Requirements:{isRequirement:()=>true,stage:t=>t.requirementStage},
    addEventListener:(name,fn)=>(events[name]??=[]).push(fn),
    setTimeout:fn=>timers.push(fn),
    localStorage:{getItem:k=>records.get(k),setItem:(k,v)=>records.set(k,v)},
    RequirementBotExecute:{eligible:()=>true,run:async(t,opt)=>{calls.push(['file',opt.artifactOnly]);return {ok:true};}}};
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['requirements-view','requirement-bot-review','requirement-bots']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/requirements',file+'.js'),'utf8'),ctx);
  }
  ctx.RequirementBotReview.run = async t=>{ calls.push(['review', t.reviewArtifactId]); return {ok:true}; };
  const drain = async () => {
    for (let i = 0; i < 20 && timers.length; i++) {
      timers.shift()(); await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(timers.length,0,'bot must settle without polling itself');
  };
  return {task, ctx, api, calls, bot:ctx.RequirementBots, records, drain,
    fire:name=>events[name].forEach(fn=>fn({}))};
}

test('only new successful claims in the enabled project run once, never incoming assignments', async () => {
  const {task,bot,calls,fire,drain} = fixture();
  await bot.claimed(task);
  bot.configure('execute','other'); await bot.claimed(task);
  bot.configure('execute','p'); fire('soduwork-work-task-change'); await drain();
  assert.deepEqual(calls,[]);
  await Promise.all([bot.claimed(task),bot.claimed(task)]); await drain();
  await bot.claimed(task); await drain();
  assert.deepEqual(calls,[['issue','one']]);
  assert.equal(bot.read().jobs[0].status,'started');
});

test('stop, cancel, reassignment, revision, lost authorization and source changes invalidate a queued run', async () => {
  for (const change of ['stop','cancel','owner','revision','auth','project','repo','catalog','merge']) {
    const {bot,task,api,calls,drain} = fixture();
    bot.configure('execute','p'); await bot.claimed(task);
    assert.equal(bot.read().jobs.length,1);
    switch(change){
      case 'stop': bot.configure('execute',null); break;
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
  bot.configure('execute','p'); await bot.claimed(task);
  api.getTask=async()=>{fire('soduwork-data-scope-changed');return task;};
  await drain();
  assert.deepEqual(calls,[]);
  assert.equal(bot.read().jobs[0].status,'starting');
  assert.equal(bot.enqueue(task,true),false);
  api.taskStorageKey=()=> 'fixture@client@bob';
  assert.equal(bot.read().execute,null);
});

test('unbound issues need per-item file delivery opt-in, regular claims use Pi, no repo fallback',async()=>{
  const {bot,task,calls,drain}=fixture();
  bot.configure('execute','p'); delete task.repoId;
  await bot.claimed(task); await drain(); assert.deepEqual(calls,[]);
  assert.ok(bot.enqueue(task,true)); await drain();
  delete task.repositoryIssue; task.id='two'; await bot.claimed(task); await drain();
  task.id='three';task.repoId='repo'; assert.equal(bot.enqueue(task,true),false);
  assert.deepEqual(calls,[['file',true],['file',false]]);
});

test('review bot deduplicates assigned evidence and leaves manual merge to the reviewer',async()=>{
  const {task,bot,calls,fire,drain}=fixture();
  Object.assign(task,{status:'done',requirementStage:'reviewing',reviewRequestId:'approval',reviewArtifactId:'v1'});
  bot.configure('review','p');await drain();assert.deepEqual(calls,[]);
  task.canReview=true;
  fire('soduwork-approvals-changed');await drain();
  fire('soduwork-work-task-change');await drain();
  task.reviewArtifactId='v2';fire('focus');await drain();
  task.issueDeliveryAwaitingMerge=true;task.reviewArtifactId='v3';fire('focus');await drain();
  assert.deepEqual(calls,[['review','v1'],['review','v2']]);
});

test('unknown outcomes stay blocked until an explicit retry, without persisting task text or errors',async()=>{
  const {bot,task,calls,fire,api,records,drain}=fixture();
  task.title='private task title';
  api.dispatchClaimedIssue=async()=>{calls.push('pending'); return {state:'pending',detail:'private message'};};
  bot.configure('execute','p');await bot.claimed(task);await drain();
  fire('focus');await bot.claimed(task);await drain();
  assert.deepEqual(calls,['pending']);assert.equal(bot.read().jobs[0].status,'blocked');
  assert.doesNotMatch([...records.values()].join(''),/private/);
  assert.ok(bot.enqueue(task,true));await drain();assert.equal(calls.length,2);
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
