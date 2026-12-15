'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const resolver = require('../main/conversation/task-execution-view');
const { create } = require('../main/conversation/cloud-handoff');
const identity = uid => ({ hub: 'http://127.0.0.1:18989', clientId: 'desktop',
  session: Buffer.from(JSON.stringify({ typ: 'device', uid, cid: 'desktop', iat: 1, exp: 9999999999 }))
    .toString('base64url') + '.' + 'a'.repeat(64) });
function fixture() {
  const context = { location: { mode: 'remote' }, runner: { runnerId: 'cloud-runner', host: 'Isolated cloud' } };
  return { task: { id: 'req', kind: 'requirement', status: 'done', title: 'Requirement',
    workRouting: { executionContext: context } },
    page: { ok: true, taskId: 'req', ref: 'original-run', runnerId: 'cloud-runner', engine: 'pi',
      executionContext: context, status: 'done', canSend: true, last: 2, persistedThrough: 2,
      items: [{ kind: 'user', seq: 1, text: 'Original requirement' }, { kind: 'say', seq: 2, text: 'Delivered' }] } };
}
test('an empty task copy replays the authorized, settled execution across pages including streamed Codex text and tools', async () => {
  const f = fixture(), pages = [];
  f.page.engine = 'codex';
  const request = async (_, route) => {
    if (route.endsWith('/req')) return f.task;
    if (!route.includes('ref=')) return f.page;
    assert.ok(route.includes('ref=original-run'));
    const first = route.includes('since=0&');
    pages.push(first);
    return { ...f.page, hasMore: first, last: first ? 3 : 6, persistedThrough: 6, items: first ? [
      { seq: 1, kind: 'user', text: 'Run this check' },
      { seq: 2, kind: 'do', tool: 'bash', callId: 'a' },
      { seq: 3, kind: 'out', tool: 'bash', callId: 'a', text: 'Passed' },
    ] : [
      { seq: 4, kind: 'say', streamId: 'reply', delta: true, text: 'Checks ' },
      { seq: 5, kind: 'say', streamId: 'reply', delta: true, text: 'passed', done: true },
      { seq: 6, kind: 'turn-end' },
    ] };
  };
  const restored = await resolver.replay('task-execution:req', identity('alice'), request, () => {});
  assert.deepEqual(restored.messages.map(row => row.text ||
    row.blocks.filter(block => block.kind === 'text').map(block => block.text).join('')), ['Run this check', 'Checks passed']);
  assert.equal(restored.tools.length, 1);
  assert.equal(restored.tools[0].state, 'done');
  assert.deepEqual(pages, [true, false]);
  for (const override of [{ ref: 'other' }, { taskId: 'other' }, { historyGap: { expectedSeq: 2 } }, { last: 0, hasMore: true }]) {
    const altered = async (actor, route) => route.includes('ref=') ? { ...await request(actor, route), ...override } : request(actor, route);
    assert.equal(await resolver.replay('task-execution:req', identity('alice'), altered, () => {}), null);
  }
});
test('a failed empty preflight recovers one proven completed attempt of the same workflow and device', async () => {
  const f = fixture();
  Object.assign(f.task.workRouting, { issueDelivery: { state: 'started', runId: 'run' } });
  Object.assign(f.page.executionContext, { strategy: 'workflow' });
  f.page.executionContext.runner.clientId = 'desktop';
  Object.assign(f.page, { workflowRunId: 'run', runnerClientId: 'desktop' });
  const empty = { ...f.page, ref: 'preflight', status: 'failed', last: 0, persistedThrough: 0, items: [] };
  const trace = { task: { id: 'req' }, execution: { sessions: [f.page, empty] } };
  const request = async (_, route) => {
    if (route.endsWith('/trace')) return trace;
    if (route.endsWith('/req')) return f.task;
    return route.includes('ref=original-run') ? f.page : empty;
  };
  const replay = () => resolver.replay('task-execution:req', identity('alice'), request, () => {});
  assert.equal((await replay()).messages.length, 2);
  trace.execution.sessions.unshift({ ...f.page, ref: 'another-completed' });
  assert.equal(await replay(), null);
  trace.execution.sessions = [{ ...f.page, runnerClientId: 'other-device' }];
  assert.equal(await replay(), null);
});
test('exact task execution lookup fails closed for local, missing, mismatched, and unauthorized records',async()=>{
 for(const change of [f=>f.task.canViewExecution=false,f=>f.task.id='other',f=>f.task.kind='task',
  f=>f.task.workRouting.executionContext={location:{mode:'local'}},
  f=>f.page.taskId='other',f=>f.page.runnerId='another-runner',f=>f.page.ref='',
  f=>f.page.executionContext={location:{mode:'local'}},f=>f.page.ok=false]) {
  const f=fixture();change(f);
  await assert.rejects(resolver.resolve('task-execution:req',{},async(_,route)=>route.endsWith('/req')?f.task:f.page));
 }
 await assert.rejects(resolver.resolve('task-execution:../req',{},async()=>assert.fail()));
 assert.equal(await resolver.resolve('native-chat',{},async()=>assert.fail()),null);
});
test('formal remote requirement replays and continues its original task without cloud discovery or local execution',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'soduwork-task-view-'));
 const f=fixture(), requests=[];let current=identity('alice');
 const controller=create({app:{getPath:()=>root},identityOf:async()=>current,remoteDirectory:true,interval:60000,
  request:async(_,route,options)=>{
   requests.push({route,options});
   if(route==='/tasks/req') return f.task;
   if(route.includes('/ai-session?')) return f.page;
   if(route.endsWith('/attachments')) return [];
   if(route.endsWith('/ai-say')) return {ok:true,accepted:true};
   if(route.startsWith('/cloud-conversations')) return {chats:[]};
   assert.fail(route);
  }});
 let view;
 t.after(async()=>{await view?.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});});
 view=await controller.reopen('task-execution:req','desktop-view');
 assert.equal(view.passiveCloudView,true);
 assert.equal(view.taskRef,'req');
 assert.equal(view.snapshot().cloudHandoff.ref,'original-run');
 assert.equal(view.snapshot().cloudHandoff.target.runnerId,'cloud-runner');
 assert.equal(view.snapshot().cwd || '', '');
 for(let n=0;n<50&&!view.snapshot().messages.length;n++) await new Promise(r=>setTimeout(r,10));
 assert.ok(view.snapshot().messages.some(row=>row.text==='Original requirement'));
 assert.ok(view.snapshot().messages.some(row=>row.blocks?.some(block=>block.text==='Delivered')));
 await controller.history(); // An empty ordinary-chat directory cannot erase this view.
 assert.equal((await view.send('Continue')).ok,true);
 assert.equal(requests.filter(row=>row.route.endsWith('/ai-say')).length,1);
 assert.equal(requests.find(row=>row.route.endsWith('/ai-say')).route,'/tasks/req/ai-say');
 assert.equal(JSON.parse(requests.find(row=>row.route.endsWith('/ai-say')).options.body).expectedRef,'original-run');
 assert.equal(requests.filter(row=>row.options?.method==='POST').length,1,'opening never creates or dispatches work');
 await controller.refreshTaskExecution('task-execution:req',true);
 f.page.ref='new-run';
 await assert.rejects(view.send('Do not reroute'),/新的执行记录/);
 assert.equal(requests.filter(row=>row.route.endsWith('/ai-say')).length,1);
 f.page.ref='original-run';
 f.page.canSend=false;
 await assert.rejects(view.send('No permission'),/暂不能继续/);
 assert.equal(requests.filter(row=>row.route.endsWith('/ai-say')).length,1);
 f.page.canSend=true;
 current=identity('bob');
 await assert.rejects(controller.reopen('task-execution:req','wrong-owner'));
 current=identity('alice');
 f.task.canViewExecution=false;
 await assert.rejects(controller.refreshTaskExecution('task-execution:req',true));
});
test('offline known remote requirement does not fall back to an unknown local archive',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'soduwork-task-offline-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:50}));
 const controller=create({app:{getPath:()=>root},identityOf:async()=>identity('alice'),
  request:async()=>{throw Error('offline');}});
 await assert.rejects(controller.reopen('task-execution:req','view'),/offline/);
});
test('read-only and workflow executions cannot be continued through a viewing projection',async()=>{
 for(const fields of [{canSend:false},{workflowRunId:'workflow'}]) {
  const f=fixture();Object.assign(f.page,fields);
  const row=await resolver.resolve('task-execution:req',{},async(_,route)=>route.endsWith('/req')?f.task:f.page);
  assert.equal(row.canSend,false);
 }
});

test('remote requirement machine kind comes from its frozen runner, not execution owner client',async()=>{
 const f=fixture();f.page.runnerClientId='requesting-mobile-device';
 const request=async(_,route)=>route.endsWith('/req')?f.task:f.page;
 assert.equal((await resolver.resolve('task-execution:req',{},request)).target.runnerKind,'cloud');
 f.page.executionContext.runner.clientId='actual-pc-device';
 assert.equal((await resolver.resolve('task-execution:req',{},request)).target.runnerKind,'work-computer');
});

test('managed issue opens only the exact workflow execution selected by its directory', async () => {
  const f = fixture();
  f.task.workRouting = { issueDelivery: { state: 'started', runId: 'issue-workflow' } };
  f.page.executionContext.strategy = 'workflow';
  f.page.workflowRunId = 'issue-workflow';
  f.page.runnerClientId = 'desktop';
  f.page.workflowRecovery = { runId: 'issue-workflow', ref: 'original-run', nodeKey: 'implement',
    canRetry: true, reason: 'The fixed commit is unavailable' };
  const read = async (_, route) => {
    if (route === '/tasks/req') return f.task;
    assert.equal(new URL(route, 'https://test.invalid').searchParams.get('ref'), 'original-run');
    return f.page;
  };
  const found = await resolver.resolve('task-execution:req', identity('alice'), read, 'original-run');
  assert.equal(found.ref, 'original-run');
  assert.equal(found.workflow, true);
  assert.equal(found.canSend, false);
  assert.equal(found.canContinue, false);
  assert.deepEqual(found.workflowRecovery, f.page.workflowRecovery);
  for (const change of [
    { workflowRunId: 'unrelated' }, { ref: 'other' }, { taskId: 'unrelated' }, { runnerId: 'unrelated' },
    { runnerClientId: 'different-device' },
    { executionContext: { ...f.page.executionContext, strategy: 'direct' } },
  ]) {
    const original = f.page;
    f.page = { ...original, ...change };
    await assert.rejects(resolver.resolve('task-execution:req', identity('alice'), read, 'original-run'));
    f.page = original;
  }
  for (const taskChange of [{ archivedAt: '2026-12-09T10:00:00Z' }, { status: 'cancel' }, { canViewExecution:false }]) {
    const original = f.task;
    f.task = { ...original, ...taskChange };
    await assert.rejects(resolver.resolve('task-execution:req', identity('alice'), async (_, route) => {
      assert.equal(route, '/tasks/req', 'archived and hidden tasks must be refused before requesting their transcript');
      return f.task;
    }, 'original-run'));
    f.task = original;
  }
});

test('an Issue retry reports progress on the old attempt and requires a new view for the latest receipt', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-issue-retry-view-'));
  t.after(() => fs.rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:50}));
  const f = fixture();
  f.task.workRouting = { issueDelivery: { state: 'started', runId: 'issue-workflow' } };
  f.page.executionContext.strategy = 'workflow';
  f.page.workflowRunId = 'issue-workflow';
  f.page.runnerClientId = 'desktop';
  f.page.workflowRecovery = { runId: 'issue-workflow', ref: 'original-run', nodeKey: 'implement',
    canRetry: true, reason: 'A commit must be pushed.' };
  const pages = new Map([[f.page.ref, f.page]]);
  let latestRef = f.page.ref;
  const controller = create({ app: { getPath: () => root }, identityOf: async () => identity('alice'),
    request: async (_, route) => {
      if (route === '/tasks/req') return f.task;
      if (route.endsWith('/attachments')) return [];
      const ref = new URL(route, 'https://test.invalid').searchParams.get('ref');
      return pages.get(ref || latestRef);
    } });
  const first = await controller.reopen('task-execution:req', 'first-view');
  t.after(() => first.close());
  assert.equal(first.snapshot().cloudHandoff.workflowRecovery.canRetry, true);
  latestRef = 'retry-run';
  pages.set(latestRef, { ...f.page, ref: latestRef, workflowRecovery: null, status: 'running', items: [] });
  delete f.page.workflowRecovery;
  f.page.workflowAttempt = { attempt: 2, state: 'running', latestRef };
  controller.observe(first);
  for (let i = 0; i < 50 && !first.snapshot().cloudHandoff.workflowAttempt; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(first.snapshot().cloudHandoff.workflowAttempt, f.page.workflowAttempt);
  assert.equal(first.snapshot().cloudHandoff.ref, 'original-run');
  const fresh = await controller.refreshTaskExecution('task-execution:req', true, true);
  assert.equal(fresh.needsNewView, true);
  assert.equal(first.snapshot().cloudHandoff.ref, 'original-run');
  await first.close();
  const second = await controller.reopen('task-execution:req', 'second-view');
  t.after(() => second.close());
  assert.equal(second.snapshot().cloudHandoff.ref, latestRef);
  assert.equal(second.snapshot().cloudHandoff.workflowRecovery, undefined);
});
