'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createRunnerRuntimeAdapter, getRunnerSessionDetails, _uuidV5} = require('../main/agent-runtime/runner-adapter');
const catalog = require('../main/agent-runtime/runtime-catalog');
const pluginTurn = require('../main/pi-session/plugin-turn');
const grant = require('../main/pi-session/plugin-grant');
const personal = require('../main/personal-plugins');
const NS = '9af442c8-cd1d-4b91-a668-22da2b2635bf';
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for(let i=0;i<300;i++){if(fn())return;await delay(10);}throw Error('timeout'); }
function plugin(id='p', capabilities={}) {
  return {pluginId:id, name:'测试插件', version:'1.0.0', context:'Only the plugin knows PLUGIN-SECRET-MARKER', capabilities};
}
function harness(t, opts={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'soduwork-runner-plugin-'));
  const app={getPath:()=>root};
  const spec=opts.spec || catalog.runtime('opencode'), ref=String(opts.ref || 'chat-plugin-test');
  const id=_uuidV5(NS,'chat:'+ref+':'+spec.id);
  const calls=[], events=[];
  let hold=null, released=false, count=0;
  const runtime={async rpc(op,payload){
    calls.push({op,payload});
    if(op==='job.dispatch'||op==='job.comment'){
      if(opts.failDispatch)return {ok:false,error:'test-ticket dispatch failed'};
      const first=op==='job.dispatch';
      const echo = {kind:'user', text:first?payload.ctx.conversationUserText:payload.text,
        plugins:first?payload.ctx.conversationPlugins:payload.plugins};
      for (const item of opts.userEvents?.(echo, payload, first, id) || [echo]) {
        events.push({...item, seq:events.length+1});
      }
      count++;
      return {ok:true,data:{ref:id,ok:true}};
    }
    if(op==='job.session'){
      if(opts.hold && !released) await new Promise(r=>{hold=r;});
      if(events.at(-1)?.kind==='user')events.push({seq:events.length+1,kind:'say',text:opts.reply||'completed '+count});
      return {ok:true,data:{ok:true,status:'done',...(count && opts.terminal),items:events.filter(e=>e.seq>payload.since)}};
    }
    if(op==='job.stop')return {ok:true,data:{ok:true}};
    if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: true, models: [{ id: 'account-model' }] } };
    if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected(payload.key);
    throw Error(op);
  }};
  const adapter=createRunnerRuntimeAdapter({app, runtimeSpec:spec, runnerRuntime:runtime,
    modelConfig:{fetchModel:async()=>({ok:true,model:{id:'fixture',baseUrl:'http://model.invalid',key:'model-ticket'}}),...opts.modelConfig}});
  let sessions=[];
  t.after(async()=>{released=true;hold?.();for(const s of sessions)await s.dispose();fs.rmSync(root,{recursive:true,force:true});});
  async function open(extra={}){
    const session=await adapter.createSession({identity:{},native:{runner:{openOptions:{
      app,ref,cwd:root,identity:{},capabilityIds:[],...require('./fixture/runner-access.cjs').interactiveGrant(spec.id, root),...opts.open,...extra}}}});
    sessions.push(session);return session;
  }
  return {root,app,open,calls,events,id,
    release(){released=true;hold?.();}, get held(){return !!hold;}};
}
for (const adapterId of ['kimi', 'opencode']) {
  test(adapterId + ' sends the shared Pi conversation contract before plugins and final language', async t => {
    const contract = require('../main/conversation/agent-contract');
    const locale = require('../main/native-locale.cjs');
    const h = harness(t, { spec: catalog.runtime(adapterId), open: {
      resolvePlugins: async ids => ({ items: ids.map(id => plugin(id)), grant: { servers: [], guide: 'PLUGIN-GUIDE' } }),
    } });
    const session = await h.open();
    await session.send({ text: '做一个室内设计的平面图' }).completion;
    await session.send({ text: '随便吧', options: { pluginIds: ['p1'] } }).completion;
    const prompts = h.calls.filter(row => ['job.dispatch', 'job.comment'].includes(row.op))
      .map(row => row.op === 'job.dispatch' ? row.payload.task.note : row.payload.promptText);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.ok(prompt.includes(contract.BASE), 'ordinary Runner work receives the same execution and delivery rules as Pi');
      assert.equal(prompt.endsWith(contract.outputLanguage(locale.getLocale())), true);
      assert.equal(prompt.split(contract.outputLanguage(locale.getLocale())).length, 2, 'language contract appears once at the end');
    }
    assert.ok(prompts[1].indexOf(contract.BASE) < prompts[1].indexOf('PLUGIN-GUIDE'));
    assert.match(prompts[1], /对偏好回答“随便吧”.*给出可查看的初稿/);
    assert.equal(h.calls.find(row => row.op === 'job.comment').payload.text, '随便吧');
  });
}

test('Runner authorizes a plugin with the device grants for its executing turn', async t => {
  let capabilityIds = ['computer'];
  const h = harness(t, { open: {
    resolveEnabledSkills: async () => ({ skillDirs: [], optionalSkillDirs: [], capabilityIds }),
    resolvePlugins: async () => ({ items: [plugin('desktop', { runtime: ['computer'] })] }),
  } });
  const session = await h.open();
  const send = () => session.send({ text: 'Inspect the desktop', options: { pluginIds: ['desktop'] } }).completion;
  assert.equal((await send()).ok, true);
  capabilityIds = [];
  const denied = await send();
  assert.equal(denied.ok, false);
  assert.equal(denied.failureKind, 'plugin-grant');
  assert.equal(h.calls.filter(row => row.op === 'job.comment').length, 0);
});

test('Runner scopes the plan starter to the request and consecutive clarification turns', async t => {
  const h = harness(t, {reply:'请选择：\nA. 选项一\nB. 选项二'});
  const session = await h.open();
  for (const [text, expected] of [['你好',false], ['做一个室内设计的平面图',true], ['A',true], ['随便吧',true], ['如何画户型图',false]]) {
    assert.equal((await session.send({text}).completion).ok, true);
    const {op,payload} = h.calls.findLast(row => ['job.dispatch','job.comment'].includes(row.op));
    assert.equal((op === 'job.dispatch' ? payload.task.note : payload.promptText).includes('<style>main{display:grid;'), expected, text);
  }
});

test('Runner plugin preprocessing preserves the full original request for dispatch and continuation', async t => {
  const h = harness(t, { open: { resolvePlugins: async ids => ({ items: ids.map(id => plugin(id)), grant: { servers: [] } }) } });
  const session = await h.open();
  const raw = '  /需求 #1\r\n' + '完整原文'.repeat(400) + '\n  ';
  for (const text of [raw, raw + '继续']) assert.equal((await session.send({ text, options: { pluginIds: ['p1'] } }).completion).ok, true);
  const dispatch = h.calls.find(row => row.op === 'job.dispatch').payload;
  const comment = h.calls.find(row => row.op === 'job.comment').payload;
  assert.equal(dispatch.ctx.conversationUserText, raw);
  assert.ok(dispatch.task.note.includes('【用户原话】\n' + raw));
  assert.equal(comment.text, raw + '继续');
  assert.ok(comment.promptText.includes('【用户原话】\n' + raw + '继续'));
});

for (const spec of catalog.runnerRuntimes()) test(spec.id + ' receives structured plugin answers only on the selected turn', async t => {
  const h = harness(t, { spec, open: { resolvePlugins: async ids => ({
    items: ids.map(id => plugin(id)), grant: { servers: [] },
  }) } });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  const pluginInputs = [{ pluginId: 'local:report', inputValues: { room: 'meeting-qa-private', format: 'table', zero: 0, enabled: false } }];
  const first = await session.send({ text: '整理会议', options: { pluginIds: ['local:report'], pluginInputs } }).completion;
  assert.equal(first.ok, true, first.reason);
  await until(() => !handle.inFlight());
  const { task, ctx } = h.calls.find(row => row.op === 'job.dispatch').payload;
  const payload = task.note.split('<soduwork-conversation-plugins>\n')[1].split('\n</soduwork-conversation-plugins>')[0];
  assert.deepEqual(JSON.parse(payload).inputs, pluginInputs);
  assert.equal(ctx.conversationUserText, '整理会议');
  assert.equal((await session.send({ text: '再整理一次' }).completion).ok, true);
  await until(() => !handle.inFlight());
  assert.doesNotMatch(h.calls.find(row => row.op === 'job.comment').payload.promptText, /meeting-qa-private/);
  assert.doesNotMatch(JSON.stringify(session.snapshot().messages), /meeting-qa-private/);
});

for (const spec of catalog.runnerRuntimes()) test(spec.id + ' separates selected plugin authoring from future business inputs', async t => {
  let grants = 0;
  const h = harness(t, { spec, open: { resolveConnectors: async () => { grants++; return null; },
    resolvePlugins: async ids => ({
    items: ids.map(id => plugin(id)), grant: { servers: [] },
  }) } });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  const original = '我提供区域、时间、人数和偏好，输出预算路线与 HTML 旅行计划。';
  assert.equal((await session.send({ text: original, options: { pluginIds: ['local:plugin-builder'] } }).completion).ok, true);
  await until(() => !handle.inFlight());
  assert.equal((await session.send({ text: '再支持随机推荐' }).completion).ok, true);
  await until(() => !handle.inFlight());
  const turns = h.calls.filter(row => ['job.dispatch', 'job.comment'].includes(row.op));
  for (const row of turns) {
    const prompt = row.op === 'job.dispatch' ? row.payload.task.note : row.payload.promptText;
    assert.match(prompt, /"authoring":\{"intent":"plugin-authoring"/);
    assert.match(prompt, /changing values.*plugin inputs/);
    assert.match(prompt, /client uses AskUserQuestion across all runtimes.*one at a time.*without repeating answered questions/);
    assert.match(prompt, /soduwork-plugin-draft\.json/);
  }
  assert.equal(turns[0].payload.ctx.conversationUserText, original);
  assert.equal(turns[1].payload.text, '再支持随机推荐');
  assert.equal(grants, 0, 'explicit and inherited creation must not acquire ordinary connector grants');
  assert.equal((await session.send({ text: '现在聊旅行', options: { clearPluginSelection: true } }).completion).ok, true);
  assert.equal(grants, 0, 'clearing a plugin selection returns to an ordinary turn without connector preflight');
  assert.doesNotMatch(h.calls.filter(row => row.op === 'job.comment').at(-1).payload.promptText, /"authoring":/);
  assert.doesNotMatch(JSON.stringify(session.snapshot().messages), /"authoring":|changing values/);
});

for (const spec of catalog.runnerRuntimes()) test(spec.id + ' keeps the app package contract until App Developer is cleared', async t => {
  const h = harness(t, { spec, open: { resolvePlugins: async ids => ({ items: ids.map(id => plugin(id)) }) } });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  async function send(text, options) {
    const result = await session.send({ text, options }).completion;
    assert.equal(result.ok, true, result.reason);
    await until(() => !handle.inFlight());
    const { op, payload } = h.calls.findLast(row => ['job.dispatch', 'job.comment'].includes(row.op));
    assert.equal(op === 'job.dispatch' ? payload.ctx.conversationUserText : payload.text, text);
    return op === 'job.dispatch' ? payload.task.note : payload.promptText;
  }
  const first = await send('制作一个 HTML 游戏', { pluginIds: ['local:app-developer'] });
  const followUp = await send('保留原有画面，新增一个关卡');
  for (const prompt of [first, followUp]) {
    assert.match(prompt, /"authoring":\{"intent":"app-authoring"/);
    assert.match(prompt, /soduwork-plugin-draft\.json.*template=app/);
    assert.doesNotMatch(prompt, /Remove workspace\.navigation/);
  }
  assert.doesNotMatch(await send('只写 HTML', { clearPluginSelection: true }), /"authoring":/);
  assert.doesNotMatch(JSON.stringify(session.snapshot().messages), /"authoring":|template=app/);
});

test('Runner switches creators, rejects mixed selection and keeps credentials out of history', async t => {
  const resolutions = [];
  let grants = 0;
  const h = harness(t, { open: {
    resolveConnectors: async () => { grants++; return null; },
    resolvePlugins: async ids => { resolutions.push(ids); return { items: ids.map(id => plugin(id)) }; },
  } });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  const send = async (text, options = {}) => {
    const result = await session.send({ text, options }).completion;
    await until(() => !handle.inFlight());
    return result;
  };
  const skill = 'local:skill-studio', connector = 'local:mcp-studio';
  for (const id of [skill, connector]) {
    assert.equal((await send('Create a draft', { pluginIds: [id] })).ok, true);
    assert.equal((await send('Revise it')).ok, true);
    assert.deepEqual(session.snapshot().activePlugins, [id]);
  }
  assert.equal((await send('Both', { pluginIds: [skill, 'p1'] })).ok, false);
  assert.equal((await send('password=private-value-for-test')).ok, false);
  assert.deepEqual(resolutions, [[skill], [skill], [connector], [connector]]);
  assert.equal(grants, 0);
  assert.doesNotMatch(JSON.stringify(session.snapshot().messages), /private-value-for-test/);
  assert.equal((await send('Try plugin', { pluginIds: ['local:ordinary'] })).ok, true);
  assert.equal(grants, 0, 'a plugin without connector dependencies does not acquire a connector grant');
  assert.deepEqual(session.snapshot().activePlugins, ['local:ordinary']);
});

test('Runner reconciles each multiline submission with its own persisted user event', async t => {
  const h = harness(t, { spec: catalog.runtime('qwen'), userEvents(echo, payload, first, ref) {
    // A follow-up user event can still carry the previous admission key.
    return [{...echo, text: echo.text.trim(), admissionKey: 'dispatch:' + ref,
      sentAt: first ? payload.ctx.conversationSentAt : payload.sentAt}];
  } });
  const session = await h.open();
  const text = '  Summarize the following sections.\r\n' + 'A long section with examples.\n'.repeat(50);
  const stamps = [1700000000100, 1700000000200];
  for (const [index, sentAt] of stamps.entries()) {
    const result = await session.send({ text, options: { submissionId: 'user-' + index, sentAt } }).completion;
    assert.equal(result.ok, true);
    await until(() => !getRunnerSessionDetails(session).handle.inFlight());
  }
  assert.equal(h.calls.filter(row => row.op === 'job.dispatch').length, 1);
  const comments = h.calls.filter(row => row.op === 'job.comment');
  assert.deepEqual(comments.map(row => row.payload.conversationSubmissionId), ['user-1']);
  assert.deepEqual(session.snapshot().messages.filter(row => row.role === 'user')
    .map(row => [row.submissionId, row.sentAt, row.text, row.runnerPersisted]),
  stamps.map((sentAt, index) => ['user-' + index, sentAt, text, true]));
});

test('a refused comment cannot replace the last confirmed native user turn', async t => {
  const options = {userEvents(echo, payload, first, ref) {
    return [{...echo, text: echo.text.trim(), admissionKey: 'dispatch:' + ref,
      sentAt: first ? payload.ctx.conversationSentAt : payload.sentAt}];
  }};
  const h = harness(t, options);
  const session = await h.open();
  const send = async (submissionId, text) => {
    const turn = session.send({text, options:{submissionId}});
    const handle = getRunnerSessionDetails(session).handle;
    if (turn.queued) assert.equal(handle.updateQueue('', 'resume').ok, true);
    const result = await turn.completion;
    await until(() => !handle.inFlight());
    return result.ok;
  };
  assert.equal(await send('first', 'Initial request'), true);
  options.failDispatch = true;
  assert.equal(await send('refused', 'Declined request'), false);
  options.failDispatch = false;
  assert.equal(await send('fresh', '  New request after refusal\n'), true);
  const users = session.snapshot().messages.filter(row => row.role === 'user');
  assert.deepEqual(users.map(row => [row.submissionId, row.runnerPersisted]), [
    ['first', true], ['refused', false], ['fresh', true],
  ]);
  assert.equal(h.calls.filter(row => row.op === 'job.comment').length, 2);
});

test('Runner keeps a separate same-text event with its own send time and identity', async t => {
  const sentAt = 1700000000200;
  const h = harness(t, { userEvents(echo, payload, first, ref) {
    return [{...echo, admissionKey: 'comment:other', sentAt},
      {...echo, admissionKey: 'comment:earlier', sentAt: sentAt - 1, submissionId: 'earlier'},
      {...echo, admissionKey: 'dispatch:' + ref, sentAt}];
  } });
  const session = await h.open();
  assert.equal((await session.send({text:'Repeat', options:{sentAt, submissionId:'current'}}).completion).ok, true);
  const users = session.snapshot().messages.filter(row => row.role === 'user');
  assert.deepEqual(users.map(row => row.submissionId || '').sort(), ['', 'current', 'earlier']);
  assert.ok(users.every(row => row.runnerPersisted));
});

test('Runner rejects over-limit requests before dispatch instead of silently cutting the request', async t => {
  const h = harness(t), session = await h.open();
  const result = session.send({ text: 'A'.repeat(50000) + 'MUST_NOT_DISAPPEAR' });
  assert.equal(result.accepted, false);
  assert.match(result.result.reason, /50000|50,000/);
  assert.equal(h.calls.filter(row => ['job.dispatch', 'job.comment'].includes(row.op)).length, 0);
});
for(const spec of catalog.runnerRuntimes()){
  test(spec.displayName+' resolves trusted plugins for first, queued, follow-up and restored turns',async t=>{
    const resolutions=[],cleanups=[];
    const h=harness(t,{spec,hold:true,open:{resolvePlugins:async(ids,projectId)=>{
      resolutions.push({ids,projectId});
      return {items:ids.map(id=>plugin(id)),grant:{servers:[],guide:'RUNTIME-GUIDE-'+resolutions.length,
        cleanup:()=>cleanups.push(ids[0]),redact:s=>s.replaceAll('test-ticket','[hidden]')}};
    }}});
    const s=await h.open(), handle=getRunnerSessionDetails(s).handle;
    const first=s.send({text:'first',options:{pluginIds:['p1'],projectId:'project'}});
    await until(()=>h.held);
    const second=s.send({text:'queued',options:{pluginIds:['p2']}});
    assert.equal(second.queued,true);assert.equal(resolutions.length,1);
    assert.deepEqual(s.snapshot().activePlugins,['p1'], 'queued selection cannot change the executing turn');
    const payload=h.calls.find(c=>c.op==='job.dispatch').payload;
    assert.match(payload.task.note,/PLUGIN-SECRET-MARKER/);
    assert.match(payload.task.note,/RUNTIME-GUIDE/);
    assert.equal(payload.ctx.conversationUserText,'first');
    assert.equal(payload.ctx.conversationPlugins[0].pluginId,'p1');
    assert.deepEqual(cleanups,[]);
    h.release();
    assert.equal((await first.completion).ok,true);
    assert.equal((await second.completion).ok,true);
    await until(()=>!handle.inFlight());
    const comment=h.calls.find(c=>c.op==='job.comment').payload;
    assert.deepEqual(comment.cfg.skillSelection, payload.ctx.skills,
      'follow-up turns must carry the current selection so Runner can replace the read scope');
    assert.equal(comment.text,'queued');assert.match(comment.promptText,/PLUGIN-SECRET-MARKER/);
    assert.equal(comment.plugins[0].pluginId,'p2');
    assert.deepEqual(resolutions,[{ids:['p1'],projectId:'project'},{ids:['p2'],projectId:''}]);
    assert.deepEqual(cleanups,['p1','p2']);
    assert.equal((await handle.send('follow-up',[],{pluginIds:['p3']})).ok,true);
    await until(()=>!handle.inFlight());
    assert.equal((await handle.send('follow-up without selecting plugin',[])).ok,true);
    await until(()=>!handle.inFlight());
    const inherited=h.calls.filter(c=>c.op==='job.comment').at(-1).payload;
    assert.match(inherited.promptText,/PLUGIN-SECRET-MARKER/);
    assert.match(inherited.promptText,/RUNTIME-GUIDE-4/);
    assert.doesNotMatch(inherited.promptText,/RUNTIME-GUIDE-3/);
    assert.deepEqual(resolutions.at(-1).ids,['p3']);
    assert.equal((await handle.send('ordinary without plugin',[],{clearPluginSelection:true,pluginIds:['stale-plugin']})).ok,true);
    assert.equal(resolutions.length,4);
    assert.deepEqual(cleanups,['p1','p2','p3','p3']);
    assert.doesNotMatch(h.calls.filter(c=>c.op==='job.comment').at(-1).payload.promptText,/soduwork-conversation-plugins/);
    assert.doesNotMatch(JSON.stringify(s.snapshot()),/PLUGIN-SECRET-MARKER|RUNTIME-GUIDE|test-ticket/);
    assert.deepEqual(s.snapshot().messages.filter(m=>m.role==='user').map(m=>m.plugins.map(p=>p.pluginId)),
      [['p1'],['p2'],['p3'],['p3'],[]]);
    const restored=await h.open({resumePath:h.id});
    await until(()=>restored.snapshot().messages.length===10);
    assert.deepEqual(restored.snapshot().messages.filter(m=>m.role==='user').map(m=>m.plugins.map(p=>p.pluginId)),
      [['p1'],['p2'],['p3'],['p3'],[]]);
    assert.deepEqual(restored.snapshot().activePlugins,[], 'restoring cannot undo an explicit clear');
    assert.equal((await restored.send({text:'after restored clear'}).completion).ok,true);
    assert.equal(resolutions.length,4);
  });

  test(spec.displayName+' restores conversation plugins for follow-ups while isolating new sessions',async t=>{
    const resolutions=[];
    const h=harness(t,{spec,ref:'chat-plugin-restore',open:{resolvePlugins:async ids=>{
      resolutions.push(ids.slice());
      return {items:ids.map(id=>plugin(id)),grant:{cleanup(){}}};
    }}});
    const s=await h.open();
    assert.equal((await s.send({text:'first with Tencent Meeting',options:{pluginIds:['tencent-meeting']}}).completion).ok,true);
    await until(()=>!getRunnerSessionDetails(s).handle.inFlight());
    assert.deepEqual(s.snapshot().activePlugins,['tencent-meeting']);

    const restored=await h.open({resumePath:h.id});
    const queued=restored.send({text:'second without selecting the plugin',options:{}});
    assert.equal(queued.queued,true, 'follow-up must wait for the archive selection to be restored');
    const followUp=await queued.completion;
    assert.equal(followUp.ok,true);
    await until(()=>!getRunnerSessionDetails(restored).handle.inFlight());
    assert.deepEqual(resolutions,[['tencent-meeting'],['tencent-meeting']]);
    assert.deepEqual(restored.snapshot().messages.filter(m=>m.role==='user').map(m=>m.plugins.map(p=>p.pluginId)),
      [['tencent-meeting'],['tencent-meeting']]);

    const freshHarness=harness(t,{spec,ref:'chat-plugin-fresh',open:{resolvePlugins:async ids=>{
      resolutions.push(ids.slice());
      return {items:ids.map(id=>plugin(id)),grant:{cleanup(){}}};
    }}});
    const fresh=await freshHarness.open();
    assert.deepEqual(fresh.snapshot().activePlugins,[]);
    const freshResult=await fresh.send({text:'new session without plugin',options:{}}).completion;
    assert.equal(freshResult.ok,true);
    await until(()=>!getRunnerSessionDetails(fresh).handle.inFlight());
    assert.deepEqual(resolutions,[['tencent-meeting'],['tencent-meeting']]);
  });
}
test('Runner queued turns inherit the selection at execution; cancelling a queued change leaves it intact',async t=>{
  const resolutions=[],cleanups=[];
  const h=harness(t,{hold:true,open:{resolvePlugins:async ids=>{
    resolutions.push(ids.slice());
    return {items:ids.map(id=>plugin(id)),grant:{cleanup:()=>cleanups.push(ids[0])}};
  }}});
  const session=await h.open(), handle=getRunnerSessionDetails(session).handle;
  const first=session.send({text:'first',options:{pluginIds:['p1']}});
  await until(()=>h.held);
  const inherited=session.send({text:'keep current'});
  const changed=session.send({text:'change selection',options:{pluginIds:['p2']}});
  const cancelled=session.send({text:'cancel this change',options:{pluginIds:['cancelled']}});
  const afterChange=session.send({text:'inherit changed selection'});
  assert.equal(handle.cancelQueued(cancelled.queueId).ok,true);
  assert.deepEqual(session.snapshot().activePlugins,['p1']);
  assert.deepEqual(resolutions,[['p1']]);
  h.release();
  for (const item of [first,inherited,changed,afterChange]) assert.equal((await item.completion).ok,true);
  assert.equal((await cancelled.completion).cancelled,true);
  assert.deepEqual(resolutions,[['p1'],['p1'],['p2'],['p2']]);
  assert.deepEqual(cleanups,['p1','p1','p2','p2']);
  assert.deepEqual(session.snapshot().messages.filter(m=>m.role==='user').map(m=>m.plugins.map(p=>p.pluginId)),
    [['p1'],['p1'],['p2'],['p2']]);
});
test('Runner rechecks permission for inherited plugins and refuses a revoked grant before dispatch',async t=>{
  let resolutions=0,cleanups=0;
  const h=harness(t,{open:{resolvePlugins:async ids=>{
    if (++resolutions>1) throw Error('Plugin permission revoked');
    return {items:ids.map(id=>plugin(id)),grant:{cleanup:()=>cleanups++}};
  }}});
  const session=await h.open(),handle=getRunnerSessionDetails(session).handle;
  assert.equal((await session.send({text:'authorized',options:{pluginIds:['p1']}}).completion).ok,true);
  await until(()=>!handle.inFlight());
  const result=await session.send({text:'permission changed'}).completion;
  assert.equal(result.ok,false);assert.equal(result.failureKind,'plugin-grant');
  assert.match(result.reason,/permission revoked/);
  assert.equal(resolutions,2);assert.equal(cleanups,1);
  assert.equal(h.calls.filter(c=>c.op==='job.comment').length,0);
});
for (const adapterId of ['kimi', 'opencode']) {
  test(adapterId + ': denied plugin selection does not contaminate the next ordinary message', async t => {
    const resolutions = [];
    const h = harness(t, { spec: catalog.runtime(adapterId), open: { resolvePlugins: async ids => {
      resolutions.push(ids.slice()); throw Error('Requested plugin lacks browser capability');
    } } });
    const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
    const denied = await session.send({ text: 'request with unavailable plugin', options: { pluginIds: ['denied'] } }).completion;
    assert.equal(denied.ok, false); assert.equal(denied.failureKind, 'plugin-grant');
    assert.deepEqual(session.snapshot().activePlugins, [], 'rejected selection was never activated');
    assert.equal(session.snapshot().execution.turnQueue.paused, true);
    const ordinary = session.send({ text: 'ordinary follow-up without plugins' });
    assert.equal(ordinary.queued, false);
    assert.equal((await ordinary.completion).ok, true);
    await until(() => !handle.inFlight());
    assert.deepEqual(resolutions, [['denied']]);
    assert.deepEqual(session.snapshot().messages.filter(row => row.role === 'user').map(row => row.text), ['ordinary follow-up without plugins']);
    assert.equal(h.calls.filter(row => row.op === 'job.dispatch').length, 1);
  });
  test(adapterId + ': a rejected replacement preserves the last authorized plugin and pending queue', async t => {
    const resolutions = [];
    const h = harness(t, { spec: catalog.runtime(adapterId), open: { resolvePlugins: async ids => {
      resolutions.push(ids.slice());
      if (ids.includes('denied')) throw Error('Requested replacement is unavailable');
      return { items: ids.map(id => plugin(id)), grant: { cleanup() {} } };
    } } });
    const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
    assert.equal((await session.send({ text: 'authorized first request', options: { pluginIds: ['allowed'] } }).completion).ok, true);
    await until(() => !handle.inFlight());
    const denied = session.send({ text: 'replace with denied plugin', options: { pluginIds: ['denied'] } });
    const later = session.send({ text: 'already queued follow-up' });
    assert.equal((await denied.completion).ok, false);
    assert.deepEqual(session.snapshot().activePlugins, ['allowed']);
    assert.equal(session.snapshot().execution.turnQueue.paused, true);
    assert.deepEqual(session.snapshot().execution.queue.map(row => row.id), [later.queueId]);
    const newest = session.send({ text: 'new message preserves pending work' });
    assert.equal(newest.queued, true);
    assert.equal(h.calls.filter(row => row.op === 'job.comment').length, 0, 'pending queue requires explicit continuation');
    assert.equal(handle.updateQueue('', 'resume').ok, true);
    assert.equal((await later.completion).ok, true); assert.equal((await newest.completion).ok, true);
    assert.deepEqual(resolutions, [['allowed'], ['denied'], ['allowed'], ['allowed']]);
    assert.deepEqual(h.calls.filter(row => row.op === 'job.comment').map(row => row.payload.text), ['already queued follow-up', 'new message preserves pending work']);
    assert.equal((await session.send({ text: 'explicitly clear all plugins', options: { clearPluginSelection: true, pluginIds: ['denied'] } }).completion).ok, true);
    assert.deepEqual(session.snapshot().activePlugins, []);
    assert.equal(resolutions.length, 4, 'explicit clear retains priority over a supplied selection');
  });
}
test('ordinary model preflight failure releases only its idle automatic pause on fresh input', async t => {
  let unavailable = false;
  const h = harness(t, { modelConfig: { fetchModel: async (_identity, name) => unavailable
    ? { ok: false } : { ok: true, model: { id: name || 'fixture', baseUrl: 'http://model.invalid', key: 'synthetic' } } } });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  assert.equal((await session.send({ text: 'first ordinary request' }).completion).ok, true);
  await until(() => !handle.inFlight());
  assert.equal((await handle.selectModel('replacement')).ok, true); unavailable = true;
  const failed = await session.send({ text: 'model fails before dispatch' }).completion;
  assert.equal(failed.ok, false); assert.match(failed.reason, /模型不可用/);
  assert.equal(session.snapshot().execution.turnQueue.paused, true);
  assert.equal(h.calls.filter(row => row.op === 'job.comment').length, 0);
  unavailable = false;
  const fresh = session.send({ text: 'ordinary request after model recovery' });
  assert.equal(fresh.queued, false); assert.equal((await fresh.completion).ok, true);
  assert.equal(session.snapshot().execution.turnQueue.paused, false);
  assert.deepEqual(h.calls.filter(row => row.op === 'job.comment').map(row => row.payload.text), ['ordinary request after model recovery']);
});
test('fresh ordinary input preserves an explicit admission pause until the queue is resumed', async t => {
  const options = { failDispatch: true }, h = harness(t, options);
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  assert.equal((await session.send({ text: 'explicitly refused admission' }).completion).ok, false);
  options.failDispatch = false;
  const fresh = session.send({ text: 'new ordinary input' });
  assert.equal(fresh.queued, true); assert.equal(session.snapshot().execution.turnQueue.paused, true);
  assert.equal(h.calls.filter(row => row.op === 'job.dispatch').length, 1);
  assert.equal(handle.updateQueue('', 'resume').ok, true);
  assert.equal((await fresh.completion).ok, true);
  assert.deepEqual(h.calls.filter(row => row.op === 'job.dispatch').map(row => row.payload.ctx.conversationUserText), ['explicitly refused admission', 'new ordinary input']);
});
test('authorization errors never dispatch or append a pretend success; queued input stays intact',async t=>{
  let cleaned=0;
  const h=harness(t,{open:{resolvePlugins:async()=>({items:[plugin('p',{runtime:['computer']})],
    grant:{cleanup:()=>cleaned++}})}});
  const s=await h.open();
  const a=s.send({text:'needs desktop',options:{pluginIds:['p']}});
  const b=s.send({text:'keep this later'});
  const result=await a.completion;
  assert.equal(result.ok,false);assert.equal(result.failureKind,'plugin-grant');assert.equal(result.retrySafe,false);
  assert.deepEqual(result.pluginAuthorization.missing, ['computer']);
  assert.match(result.reason,/操作电脑/);assert.equal(cleaned,1);assert.equal(h.calls.filter(c=>c.op.startsWith('job.')).length,0);
  assert.equal(s.snapshot().messages.length,0);
  assert.equal(s.snapshot().queue[0].id,b.queueId);
});
test('cancel and close while authorization is pending release grants and do not dispatch',async t=>{
  for(const action of ['cancel','close']){
    let release,cleaned=0;
    const h=harness(t,{open:{resolvePlugins:()=>new Promise(r=>release=r)}});
    const s=await h.open(), handle=getRunnerSessionDetails(s).handle;
    const sent=s.send({text:'cancel while preparing',options:{pluginIds:['p']}});
    await until(()=>!!release);handle[action]();
    release({items:[plugin()],grant:{cleanup:()=>cleaned++}});
    assert.equal((await sent.completion).cancelled,true);
    assert.equal(cleaned,1);assert.equal(h.calls.filter(c=>c.op.startsWith('job.')).length,0);
  }
});
test('per-turn grant redacts Runner output and is removed after completion',async t=>{
  let cleaned=0;
  const h=harness(t,{reply:'test-ticket',open:{resolvePlugins:async()=>({items:[plugin()],
    grant:{redact:s=>s.replaceAll('test-ticket','[hidden]'),cleanup:()=>cleaned++}})}});
  const s=await h.open();assert.equal((await s.send({text:'redact',options:{pluginIds:['p']}}).completion).ok,true);
  assert.equal(cleaned,1);assert.doesNotMatch(JSON.stringify(s.snapshot()),/test-ticket/);
  assert.match(JSON.stringify(s.snapshot()),/\[hidden\]/);
});
test('local installed resource plugin uses real resolver/materialization without Hub',async t=>{
  const h=harness(t);
  const installed=personal.create(h.app,{template:'method',key:'runner-local-resource',name:'本机资源',
    version:'1.0.0',description:'测试本机资源',instructions:'Read references/receipt.txt',
    resources:[{path:'references/receipt.txt',kind:'reference',encoding:'utf8',content:'LOCAL-RESOURCE-CONTENT'}]});
  assert.equal(installed.ok,true,JSON.stringify(installed));
  const id=personal.catalog(h.app,true).find(p=>p.key==='runner-local-resource').pluginId;
  const s=await h.open({resolvePlugins:(pluginIds,projectId)=>grant.resolve({
    app:h.app,cwd:h.root,pluginIds,projectId,identityOf:()=>{throw Error('Unexpected Hub call');}})});
  assert.equal((await s.send({text:'read it',options:{pluginIds:[id]}}).completion).ok,true);
  const note=h.calls.find(c=>c.op==='job.dispatch').payload.task.note;
  assert.match(note,/receipt\.txt/);assert.match(note,/Read references/);
  const bundles=h.calls.find(c=>c.op==='job.dispatch').payload.cfg.pluginResourceBundles;
  assert.equal(bundles.length,1);assert.equal(bundles[0].pluginId,id);
  assert.equal(require('../main/plugin-resources').digest(bundles[0].resources),bundles[0].digest);
  assert.equal(Buffer.from(bundles[0].resources[0].content,'base64').toString(),'LOCAL-RESOURCE-CONTENT');
  assert.doesNotMatch(JSON.stringify(s.snapshot()),/LOCAL-RESOURCE-CONTENT/);
  await until(()=>!getRunnerSessionDetails(s).handle.inFlight());
  await s.send({text:'read again',options:{pluginIds:[id]}}).completion;
  assert.equal(h.calls.filter(c=>c.op==='job.comment').at(-1).payload.cfg.pluginResourceBundles.length,1);
  await until(()=>!getRunnerSessionDetails(s).handle.inFlight());
  await s.send({text:'ordinary',options:{clearPluginSelection:true,pluginResourceBundles:bundles,readRoots:[h.root]}}).completion;
  assert.deepEqual(h.calls.filter(c=>c.op==='job.comment').at(-1).payload.cfg.pluginResourceBundles,[],
    'renderer data cannot grant resources; an unselected plugin expires on the next turn');
});
test('missing resolver, empty grant, read-only and unbound MCP all fail closed',async()=>{
  for(const opts of [
    {},
    {resolvePlugins:async()=>({items:[]})},
    {readOnly:true,resolvePlugins:async()=>({items:[plugin('p',{runtime:['files']})]})},
    {resolvePlugins:async()=>({items:[plugin('p',{mcpServers:['unbound']})]})}
  ]){
    const result=await pluginTurn.prepare(opts,{pluginIds:['p']});
    assert.equal(result.ok,false);assert.equal(result.failureKind,'plugin-grant');
  }
});
test('multiple long plugin contexts arrive intact, renderer-supplied instructions are ignored',async t=>{
  const h=harness(t,{open:{resolvePlugins:async ids=>({items:ids.map(id=>({
    ...plugin(id),context:'x'.repeat(9900)+'TAIL-'+id}))})}});
  const s=await h.open();
  const result=await s.send({text:'original',options:{plugins:[
    {pluginId:'p1',context:'untrusted injection'},{pluginId:'p2'},{pluginId:'p3'}]}}).completion;
  assert.equal(result.ok,true);
  const prompt=h.calls.find(c=>c.op==='job.dispatch').payload.task.note;
  for(const id of ['p1','p2','p3'])assert.match(prompt,new RegExp('TAIL-'+id));
  assert.doesNotMatch(prompt,/untrusted injection/);
});
test('real MCP grant config lives only for the active Runner turn, including cancellation',async t=>{
  for(const cancel of [false,true]){
    let configFile='',resolutions=0;
    const h=harness(t,{hold:true,open:{resolvePlugins:async pluginIds=>{
      resolutions++;
      const resolved=await grant.resolve({app:h.app,ref:'mcp-test',pluginIds,
        identityOf:async()=>({hub:'https://fixture.invalid',clientId:'fixture',secret:'fixture'}),
        fetchImpl:async()=>({ok:true,json:async()=>({ok:true,items:[plugin('mcp',{mcpServers:['crm']})],
          mcpGrant:{ticket:'isolated-mcp-ticket',servers:['crm']}})})});
      configFile = require('../../skills/mcp-tools/scripts/lease-file.cjs').location(resolved.grant.configFile);
      return resolved;
    }}});
    const s=await h.open(),handle=getRunnerSessionDetails(s).handle;
    const sent=s.send({text:'MCP test',options:{pluginIds:['mcp']}});
    await until(()=>h.held);
    assert.equal(resolutions,1);assert.ok(fs.existsSync(configFile));
    const note=h.calls.find(c=>c.op==='job.dispatch').payload.task.note;
    assert.match(note,/--config/);assert.doesNotMatch(note,/isolated-mcp-ticket/);
    assert.doesNotMatch(JSON.stringify(s.snapshot()),/isolated-mcp-ticket|--config/);
    if(cancel)handle.cancel();else h.release();
    const result=await sent.completion;
    assert.equal(result.ok,true);assert.equal(Boolean(result.cancelled),cancel);
    assert.equal(fs.existsSync(configFile),false);
    h.release();
  }
});
test('Runner dispatch failure redacts its error and releases the plugin grant',async t=>{
  let cleaned=0;
  const h=harness(t,{failDispatch:true,open:{resolvePlugins:async()=>({items:[plugin()],
    grant:{redact:s=>s.replaceAll('test-ticket','[hidden]'),cleanup:()=>cleaned++}})}});
  const s=await h.open();
  const result=await s.send({text:'fail dispatch',options:{pluginIds:['p']}}).completion;
  assert.equal(result.ok,false);assert.doesNotMatch(result.reason,/test-ticket/);
  assert.equal(cleaned,1);assert.doesNotMatch(JSON.stringify(s.snapshot()),/test-ticket/);
});

for (const spec of catalog.runnerRuntimes()) {
  test(spec.displayName + ' receives SVG source and the original attachment on ordinary and plugin turns', async t => {
    const h = harness(t, { spec, open: {
      resolvePlugins: async ids => ({ items: ids.map(id => plugin(id)), grant: { servers: [] } }),
    } });
    const s = await h.open(), handle = getRunnerSessionDetails(s).handle;
    for (const initial of [true, false]) {
      const text = initial ? 'Inspect the SVG' : 'Inspect this one too';
      const xml = '<svg xmlns="http://www.w3.org/2000/svg"><text>' + (initial ? 'first-vector' : 'second-vector') + '</text></svg>';
      const attachments = [{ name: 'source.svg', type: 'image/svg+xml', data: Buffer.from(xml) }];
      const result = await s.send({ text, attachments, options: initial ? {} : { pluginIds: ['p'] } }).completion;
      assert.equal(result.ok, true, result.reason);
      await until(() => !handle.inFlight());
      const payload = h.calls.find(row => row.op === (initial ? 'job.dispatch' : 'job.comment')).payload;
      const prompt = initial ? payload.task.note : payload.promptText;
      assert.equal(initial ? payload.ctx.conversationUserText : payload.text, text);
      assert.equal(prompt.split(xml).length, 2);
      assert.doesNotMatch(prompt, /data:image\/svg/);
      assert.equal(payload.localFiles[0].contentType, 'image/svg+xml');
      assert.equal(fs.readFileSync(payload.localFiles[0].path, 'utf8'), xml);
      assert.doesNotMatch(JSON.stringify(s.snapshot()), /first-vector|second-vector/);
    }
  });
  test(spec.displayName + ' ordinary conversation connectors refresh per turn without plugin badges', async t => {
    let turns = 0, cleaned = 0;
    const queries = [];
    const h = harness(t, { spec, reply: 'connector-private-ticket', open: {
      resolveConnectors: async turn => {
        queries.push(turn.text);
        return { guide: 'CONNECTOR-GUIDE-' + (++turns), servers: ['fixture'],
          cleanup() { cleaned++; }, redact: text => text.replaceAll('connector-private-ticket', '[hidden]') };
      } } });
    const s = await h.open(), handle = getRunnerSessionDetails(s).handle;
    const direct = { interactiveConnectors: true };
    assert.equal((await s.send({ text: '查询 MySQL 订单表前十条数据', options: direct }).completion).ok, true);
    await until(() => !handle.inFlight());
    assert.equal((await s.send({ text: '打开第二条订单', options: { ...direct,
      inputPreparation: { userText: '#orders #test' } } }).completion).ok, true);
    assert.deepEqual(queries, ['查询 MySQL 订单表前十条数据', '#orders #test']);
    assert.equal(turns, 2); assert.equal(cleaned, 2);
    assert.match(h.calls.find(row => row.op === 'job.dispatch').payload.task.note, /CONNECTOR-GUIDE-1/);
    assert.match(h.calls.find(row => row.op === 'job.comment').payload.promptText, /CONNECTOR-GUIDE-2/);
    assert.deepEqual(s.snapshot().activePlugins, []);
    assert.doesNotMatch(JSON.stringify(s.snapshot()), /CONNECTOR-GUIDE|connector-private-ticket/);
    assert.ok(s.snapshot().messages.filter(row => row.role === 'user').every(row => !row.plugins.length));
  });
}
test('ordinary Runner connector cancellation cleans a late grant and never dispatches', async t => {
  for (const action of ['cancel', 'close']) {
    let release, cleaned = 0;
    const h = harness(t, { open: { resolveConnectors: () => new Promise(resolve => { release = resolve; }) } });
    const s = await h.open(), handle = getRunnerSessionDetails(s).handle;
    const sent = s.send({ text: '查询 MySQL 订单表', options: {
      interactiveConnectors: true,
    } });
    await until(() => release); handle[action]();
    release({ guide: 'LATE-CONNECTOR', cleanup() { cleaned++; } });
    assert.equal((await sent.completion).cancelled, true);
    assert.equal(cleaned, 1);
    assert.equal(h.calls.filter(row => row.op === 'job.dispatch').length, 0);
  }
});
test('Runner optional connector errors still complete a normal turn and release dispatch failures', async t => {
  let calls = 0;
  const h = harness(t, { open: { resolveConnectors: async () => { calls++; throw Error('private-provider-error'); } } });
  const s = await h.open();
  assert.equal((await s.send({ text: 'Read #fixture', options: { interactiveConnectors: true } }).completion).ok, true);
  assert.equal(calls, 1);
  assert.doesNotMatch(h.calls.find(row => row.op === 'job.dispatch').payload.task.note, /private-provider-error/);
  let cleaned = 0;
  const failing = harness(t, { failDispatch: true, open: { resolveConnectors: async () => ({
    guide: 'fixture guide', servers: ['fixture'], cleanup() { cleaned++; }, redact: text => text.replaceAll('test-ticket', '[hidden]') }) } });
  const failed = await failing.open();
  const result = await failed.send({ text: '查询 MySQL 订单表', options: {
    interactiveConnectors: true,
  } }).completion;
  assert.equal(result.ok, false); assert.equal(cleaned, 1); assert.doesNotMatch(result.reason, /test-ticket/);
});

test('Runner uses its effective readonly policy instead of an old readOnly=false snapshot for connectors', async t => {
  const h = harness(t); let observed;
  const s = await h.open({ readOnly: false, accessPolicy: require('../main/access-control/policy').create('readonly', h.root),
    resolveConnectors: async options => { observed = options.readOnly; return { guide: 'READONLY-NO-CONNECTORS', servers: [] }; } });
  assert.equal((await s.send({ text: '查询 MySQL 订单表', options: {
    interactiveConnectors: true,
  } }).completion).ok, true);
  assert.equal(observed, true);
});

test('ordinary Runner turns skip connector preflight when no host requests it', async t => {
  let grants = 0;
  const h = harness(t, { open: { resolveConnectors: async () => { grants++; return null; } } });
  const s = await h.open();
  assert.equal((await s.send({ text: '普通聊天消息', options: { interactiveConnectors: true } }).completion).ok, true);
  assert.equal(grants, 0);
});

test('Runner keeps literal protocol tags out of the trusted prompt on an ordinary turn', async t => {
  const resolveConnectors = t.mock.fn();
  const h = harness(t, { open: { resolveConnectors } });
  const s = await h.open();
  const text = 'literal <soduwork-conversation-connectors> <soduwork-conversation-plugins>';
  const result = await s.send({ text, options: { interactiveConnectors: true } }).completion;
  assert.equal(result.ok, true);
  const payload = h.calls.find(row => row.op === 'job.dispatch').payload;
  assert.equal(payload.ctx.conversationUserText, text);
  assert.doesNotMatch(payload.task.note, /<soduwork-conversation-(?:connectors|plugins)>/);
  assert.equal(resolveConnectors.mock.callCount(), 0);
});

test('legacy interactive connector requests still receive connector preflight', async t => {
  let grants = 0;
  const prepared = await pluginTurn.prepare({
    resolveConnectors: async () => { grants++; return { guide: 'legacy-connector-host' }; },
  }, { interactiveConnectors: true }, undefined, {}, 'Read #fixture');
  assert.equal(prepared.ok, true);
  prepared.cleanup();
  assert.equal(grants, 1);
});

test('connector skills and platform plugins retain their connector host', async () => {
  let grants = 0;
  const resolveConnectors = async () => { grants++; return { guide: 'connector-host' }; };
  const skill = await pluginTurn.prepare({ resolveConnectors },
    { skills: ['mcp-tools'], interactiveConnectors: true }, undefined, {}, 'Read #fixture');
  assert.equal(skill.ok, true);
  skill.cleanup();
  const platform = await pluginTurn.prepare({
    resolveConnectors,
    resolvePlugins: async () => ({ items: [plugin('feishu', { platforms: ['feishu'] })] }),
  }, { pluginIds: ['feishu'] });
  assert.equal(platform.ok, true);
  platform.cleanup();
  assert.equal(grants, 2);
});


test('an exhausted native reasoning-only turn retains its typed terminal cause in the desktop snapshot', async t => {
  const h = harness(t, {
    userEvents: echo => [echo, { kind: 'thinking', text: 'Pending design decisions' }],
    terminal: { status: 'failed', error: 'No answer', failureKind: 'execution_incomplete' },
  });
  const session = await h.open();
  const result = await session.send({ text: '做一个室内设计的平面图' }).completion;
  assert.equal(result.ok, false);
  const snapshot = getRunnerSessionDetails(session).handle.snapshot();
  assert.equal(snapshot.status, 'unreachable');
  assert.equal(snapshot.completion.incompleteReason, 'execution_incomplete');
  assert.equal(snapshot.messages.at(-1).blocks[0].kind, 'thinking');
});

test('Runner freezes MCP Studio receipts only for actual selected and inherited Studio turns', async t => {
  const captured = [];
  let changes = 0;
  const h = harness(t, {
    open: { resolvePlugins: async ids => ({ items: ids.map(id => plugin(id)) }) },
    userEvents(echo) {
      const row = { enabled: false, url: 'https://example.org/mcp/' + ++changes, headers: {} };
      fs.writeFileSync(path.join(h.root, 'mcp-config.json'), JSON.stringify({ mcpServers: { Orders: row } }));
      return [echo];
    },
  });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  handle.captureArtifactTurn = async journal => { captured.push(journal); };
  for (const options of [{ pluginIds: ['local:mcp-studio'] }, {}, { clearPluginSelection: true }]) {
    const result = await session.send({ text: 'Create a draft', options }).completion;
    assert.equal(result.ok, true);
    await until(() => !handle.inFlight());
  }
  assert.deepEqual(captured.map(item => Boolean(item.mcpStudio)), [true, true, false]);
});

test('ordinary Runner attachments use the asynchronous reader once per turn without connector preflight', async t => {
  const materials = require('../main/conversation/conversation-input-preparation.cjs');
  const sync = t.mock.method(materials, 'prepareSync');
  const read = t.mock.method(materials, 'prepare');
  const resolveConnectors = t.mock.fn(async () => ({ guide: 'UNEXPECTED-GRANT' }));
  const h = harness(t, { open: { resolveConnectors } });
  const s = await h.open(), handle = getRunnerSessionDetails(s).handle;
  const notices = [];
  handle.on((_event, view) => notices.push(view.statusText));
  for (const [op, value] of [['job.dispatch', 'first-tsv'], ['job.comment', 'next-tsv']]) {
    const text = 'Summarize the attached data';
    const attachments = [{ name: 'input.tsv', data: Buffer.from('label\tvalue\n' + value + '\t42') }];
    const result = await s.send({ text, attachments }).completion;
    assert.equal(result.ok, true, result.reason);
    await until(() => !handle.inFlight());
    const payload = h.calls.find(row => row.op === op).payload;
    const prompt = op === 'job.dispatch' ? payload.task.note : payload.promptText;
    assert.equal(prompt.split(value).length, 2);
    assert.equal(prompt.split('<soduwork-conversation-input-understanding>').length, 2);
    assert.equal(payload.localFiles.length, 1);
    assert.doesNotMatch(JSON.stringify(s.snapshot()), /first-tsv|next-tsv/);
  }
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 2);
  assert.equal(resolveConnectors.mock.callCount(), 0);
  assert.ok(notices.includes('正在加载材料…'));
  assert.ok(!notices.includes('正在检查连接器…'));
});

test('cancelling an ordinary attachment read stops the Runner before dispatch', async t => {
  let finish;
  t.mock.method(require('../main/conversation/conversation-input-preparation.cjs'), 'prepare',
    () => new Promise(resolve => { finish = resolve; }));
  const h = harness(t), s = await h.open(), handle = getRunnerSessionDetails(s).handle;
  const sent = s.send({ text: 'Summarize this', attachments: [{ name: 'data.tsv', data: Buffer.from('field') }] });
  await until(() => finish);
  handle.cancel();
  finish({ eligible: true, prompt: 'Cancelled content' });
  assert.equal((await sent.completion).cancelled, true);
  assert.equal(h.calls.some(row => row.op === 'job.dispatch'), false);
  assert.deepEqual(s.snapshot().messages, []);
});

test('an internal Runner goal continuation retains App Developer validation without another grant', async t => {
  const resolutions = [];
  const h = harness(t, {
    spec: { ...catalog.runtime('opencode'), goalMode: 'native' },
    open: { intent: 'goal', resolvePlugins: async ids => {
      resolutions.push(ids);
      return { items: ids.map(id => plugin(id)) };
    } },
    userEvents(echo, payload) {
      if (payload.taskGoalControl === 'continue')
        fs.writeFileSync(path.join(h.root, 'game.html'), '<!doctype html><h1>Game</h1>');
      return [echo];
    },
  });
  const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
  const first = await handle.submit('Build an app', [], { pluginIds: ['local:app-developer'] }).completion;
  assert.equal(first.ok, true, first.reason);
  assert.equal(handle.pauseGoal().ok, true);
  await until(() => handle.snapshot().execution.terminalConfirmed);
  const resumed = handle.continueGoal();
  assert.equal(resumed.ok, true, resumed.reason);
  const result = await resumed.completion;
  assert.equal(result.failureKind, 'plugin-validation');
  const comments = h.calls.filter(row => row.op === 'job.comment').map(row => row.payload);
  assert.deepEqual(comments.map(row => row.taskGoalControl), ['continue', undefined, undefined]);
  assert.ok(comments.every(row => row.recordUser === false));
  assert.match(comments[2].promptText, /template=app/);
  assert.deepEqual(resolutions, [['local:app-developer']]);
});

for (const scenario of ['missing', 'method', 'version only', 'packaged', 'packaged on resume', 'old page', 'another turn']) {
  test('cold App Developer continuation checks the paused delivery only: ' + scenario, async t => {
    const terminal = { status: 'stopped', taskGoal: { status: 'paused' } };
    const page = '<!doctype html><h1>Game</h1>';
    const draft = { key: 'game', name: 'Game', description: 'A game', instructions: 'Play', version: '1.0.0' };
    const write = body => fs.writeFileSync(path.join(h.root, 'soduwork-plugin-draft.json'), JSON.stringify(body));
    const pack = (content = page, version = draft.version) => write({
      ...draft, template: 'app', version,
      ...JSON.parse(require('../main/plugin-builder-plugin.cjs').packagedUiExample),
      resources: [{ path: 'ui/index.html', kind: 'ui', content, encoding: 'utf8' }],
    });
    const selections = [];
    const h = harness(t, {
      terminal, spec: { ...catalog.runtime('opencode'), goalMode: 'native' },
      open: { intent: 'goal', resolvePlugins: async ids => {
        selections.push(ids);
        return { items: ids.map(id => plugin(id)) };
      } },
      userEvents(echo, payload, first) {
        if (first) {
          if (scenario !== 'old page') fs.writeFileSync(path.join(h.root, 'game.html'), page);
          if (scenario === 'packaged') pack();
          if (scenario === 'method') write({ ...draft, template: 'method' });
          return [echo];
        }
        if (scenario === 'packaged on resume') pack();
        if (scenario === 'version only') pack('<p>Old game</p>', '1.0.1');
        return [{ kind: 'say', text: 'Finished' }];
      },
    });
    if (scenario === 'old page') fs.writeFileSync(path.join(h.root, 'game.html'), page);
    if (scenario === 'version only') pack('<p>Old game</p>');
    const session = await h.open(), handle = getRunnerSessionDetails(session).handle;
    const first = await handle.submit('Build a game', [], { pluginIds: ['local:app-developer'] }).completion;
    assert.equal(first.ok, true, first.reason);
    assert.equal(handle.snapshot().execution.paused, true);
    await session.dispose();
    if (scenario === 'another turn') h.events.push({ ...h.events[0], seq: h.events.length + 1, text: 'Clarify' });
    const reopened = getRunnerSessionDetails(await h.open({ resumePath: h.id })).handle;
    await until(() => reopened.snapshot().execution.paused && reopened.snapshot().execution.terminalConfirmed);
    await reopened.outputSnapshotAsync();
    if (scenario === 'method' || scenario === 'packaged') {
      const drafts = require('../main/pi-session/plugin-draft');
      assert.equal(drafts.readRecent([reopened], h.app).ok, false, 'unverified paused package');
      const snapshot = await require('../main/conversation/artifact-runtime').snapshotAsync(reopened);
      const card = snapshot.items.find(item => item.pluginDraft);
      assert.equal(card.pluginValidation.authoring, 'app');
      assert.equal(card.pluginValidation.state, scenario === 'method' ? 'invalid' : 'ready');
      assert.equal(drafts.readRecent([reopened], h.app).ok, scenario === 'packaged');
    }
    assert.equal(h.calls.some(row => row.op === 'job.comment'), false);
    terminal.status = 'done';
    terminal.taskGoal.status = 'completed';
    const result = await reopened.continueGoal().completion;
    const invalid = ['missing', 'method', 'version only'].includes(scenario);
    assert.equal(result.ok, !invalid, result.reason);
    if (invalid) {
      assert.equal(result.failureKind, 'plugin-validation');
      assert.match(result.reason, /发送新消息/);
      if (scenario === 'method') assert.match(result.reason, /template=app/);
      if (scenario === 'version only') assert.match(result.reason, /manifest metadata/);
    } else assert.deepEqual(reopened.pendingPluginRevisions, []);
    assert.deepEqual(selections, [['local:app-developer']]);
    const comments = h.calls.filter(row => row.op === 'job.comment');
    assert.deepEqual(comments.map(row => row.payload.taskGoalControl), ['continue']);
    assert.deepEqual(comments[0].payload.plugins, []);
    if (scenario === 'packaged') {
      const finished = getRunnerSessionDetails(await h.open({ resumePath: h.id })).handle;
      await until(() => finished.snapshot().execution.terminalConfirmed);
      assert.deepEqual(finished.pendingPluginRevisions, [], 'successful completion clears the durable hold');
    }
  });
}
