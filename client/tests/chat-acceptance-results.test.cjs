'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const window = {};
  window.window = window;
  window.document = { createElement: tag => ({ tagName: tag, dataset: {} }) };
  window.Event = class { constructor(type, options) { this.type = type; this.bubbles = options.bubbles; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,
    '../components/panels/chat-acceptance-results.js'), 'utf8'), window);
  const ctx = { _snap: {}, _sessionOptions: {}, _loadCollabTask: async () => {}, esc: String };
  let invalidations = 0;
  const create = () => window.ChatAcceptanceResults.create(ctx, {
    rich: String, render() {}, invalidate() { invalidations++; },
  });
  return { window, ctx, create, invalidations: () => invalidations };
}

test('native analysis completion renders without a heading and pins controls to the exact review version', async () => {
  const runtime = await require('./fixtures/acceptance-analysis-runtime.cjs').create({ cwd: __dirname });
  await runtime.run();
  const f = fixture(), { review } = runtime;
  f.ctx._snap = runtime.acc.snapshot();
  f.ctx._sessionOptions = { taskRef: review.task.id, acceptanceSession: true, approvalId: review.approvalId };
  f.ctx._collaborationTask = { ...review.task };
  f.ctx._collaborationTrace = { approvals: [{ id: review.approvalId, action: 'review', status: 'pending',
    artifactVersionId: review.artifactVersionId }] };
  const helper = f.create(), text = f.ctx._snap.messages.at(-1).blocks[0].text;
  assert.doesNotMatch(text, /【验收分析结果】/);
  assert.equal(helper.supersededText(1, 0), true);
  const html = () => helper.html(text, '2:0', 2);
  assert.match(html(), /nacceptance-result is-analysis/);
  assert.match(html(), /逐项核验/);
  assert.match(html(), /data-acceptance-result-action="approve"/);
  assert.doesNotMatch(html(), /local:model-|acceptance-analysis:v1:/);
  f.ctx._collaborationTrace.approvals[0].artifactVersionId = 'replacement';
  assert.doesNotMatch(html(), /data-acceptance-result-action/);
  helper.reset();
  assert.doesNotMatch(html(), /data-acceptance-result-action/, 'reopen cannot attach an old result to the new artifact');
  f.ctx._collaborationTrace.approvals[0].artifactVersionId = review.artifactVersionId;
  f.ctx._collaborationTask.requirementVersion++;
  assert.doesNotMatch(html(), /data-acceptance-result-action/);
  f.ctx._collaborationTask.requirementVersion--;
  f.ctx._snap.messages.push({ role: 'user', submissionId: 'later-turn' });
  assert.doesNotMatch(html(), /data-acceptance-result-action/);
});

test('analysis cannot acquire unrelated direct controls or replace a different or unfinished reply', async () => {
  const runtime = await require('./fixtures/acceptance-analysis-runtime.cjs').create({ cwd: __dirname });
  await runtime.run();
  const f = fixture();
  f.ctx._snap = runtime.acc.snapshot();
  f.ctx._sessionOptions = { taskRef: runtime.review.task.id };
  f.ctx._collaborationTask = { ...runtime.review.task };
  f.ctx._collaborationTrace = { artifacts: [{ id: runtime.review.artifactVersionId }], approvals: [] };
  const helper = f.create(), receipt = f.ctx._snap.messages.at(-1);
  assert.doesNotMatch(helper.html(receipt.blocks[0].text, '2:0', 2), /data-acceptance-result-action/,
    'a pool receipt cannot acquire direct review controls when its approval is absent');
  f.ctx._snap.messages[1].blocks[0].text = 'Different output';
  assert.equal(helper.supersededText(1, 0), false);
  f.ctx._snap.messages[1].done = false;
  assert.equal(helper.html('【验收分析结果】\nPartial', '1:0', 1), '');
});

test('direct review analysis requires the latest recorded artifact, including after history restore', async () => {
  const runtime = await require('./fixtures/acceptance-analysis-runtime.cjs').create({ cwd: __dirname,
    approvalId: 'direct:acceptance-task' });
  await runtime.run();
  const f = fixture();
  const restored = require('../main/pi-session/event-stream').create();
  require('../main/pi-session/history-seed').seed(restored, { state: { messages: runtime.transcript() } }, {});
  f.ctx._snap = restored.snapshot();
  f.ctx._sessionOptions = { taskRef: runtime.review.task.id };
  f.ctx._collaborationTask = runtime.review.task;
  f.ctx._collaborationTrace = { artifacts: [{ id: runtime.review.artifactVersionId }], approvals: [] };
  const helper = f.create(), receipt = f.ctx._snap.messages.at(-1);
  const html = () => helper.html(receipt.blocks[0].text, '2:0', 2);
  assert.match(html(), /data-acceptance-result-action="approve"/);
  f.ctx._collaborationTrace.artifacts.push({ id: 'new-direct-artifact' });
  assert.doesNotMatch(html(), /data-acceptance-result-action/);
  helper.reset();
  assert.doesNotMatch(html(), /data-acceptance-result-action/);
});

test('another reviewer decision never becomes an executor operation receipt', () => {
  const f = fixture();
  f.window.__teamCap = {meId:'executor'};
  f.window.TaskTraceApproval = {html:() => ''};
  const entry = {taskId:'task',task:{canReview:false,createdBy:'reviewer'},trace:{approvals:[
    {id:'review',action:'review',status:'approved',createdAt:20,
      decisions:[{userId:'reviewer',decision:'approve',note:'Verified',at:30}]},
  ]}};
  const helper = f.create(), messages = [{role:'assistant',sentAt:10}];
  assert.equal(helper.resultsHtml(entry), '');
  assert.equal(helper.timeline([entry], messages).length, 0);
  helper.reset();
  assert.equal(helper.resultsHtml(entry), '', 'reopening the executor session must not create a receipt');
  f.window.__teamCap = {meId:'reviewer'};
  assert.match(helper.resultsHtml(entry), /已确认验收/);
  assert.match(helper.resultsHtml(entry), /Verified/);
  assert.equal(helper.timeline([entry], messages).length, 1);
  f.window.__teamCap = {};
  helper.reset();
  assert.equal(helper.resultsHtml(entry), '', 'unknown identity must not claim another person\'s decision');
});

test('each approval retains its own position through decisions, follow-ups and reopening', () => {
  const f = fixture();
  f.window.TaskTraceApproval = { html: (_rows, _opts, id) => '<button>' + id + '</button>' };
  f.ctx._collabEntryStatus = () => 'completed';
  const message = sentAt => ({ role: 'assistant', sentAt });
  f.ctx._snap = { messages: [message(10), message(20)] };
  const entry = { taskId: 't', task: { title: 'Result' }, trace: { approvals: [
    { id: 'a', action: 'review', status: 'pending', createdAt: 25 },
  ] } };
  const helper = f.create();
  assert.equal(helper.timeline([entry], f.ctx._snap.messages)[0].index, 2);
  entry.trace.approvals[0].status = 'rejected';
  entry.trace.approvals[0].myDecision = {decision:'reject'};
  f.ctx._snap.messages.push(message(30), message(40));
  entry.trace.approvals.push({ id: 'b', action: 'review', status: 'rejected', createdAt: 45, myDecision:{decision:'reject'} });
  assert.deepEqual(Array.from(helper.timeline([entry], f.ctx._snap.messages), row => row.index), [2, 4]);
  f.ctx._snap.messages.push(message(50), message(60));
  assert.deepEqual(Array.from(helper.timeline([entry], f.ctx._snap.messages), row => row.index), [2, 4]);
  helper.reset();
  assert.deepEqual(Array.from(helper.timeline([entry], f.ctx._snap.messages), row => row.index), [2, 4]);
  assert.equal(helper.timeline([{ ...entry, executionElsewhere: true }], f.ctx._snap.messages).length, 0);
});

test('approval positions respect native and renderer history windows and untimed live snapshots', () => {
  const f = fixture();
  f.window.TaskTraceApproval = { html: () => 'Pending' };
  f.ctx._collabEntryStatus = () => 'completed';
  const entry = { taskId: 't', task: {}, trace: { approvals: [
    { id: 'a', action: 'review', status: 'approved', createdAt: 25, myDecision:{decision:'approve'} },
  ] } };
  const helper = f.create();
  assert.equal(helper.timeline([entry], [])[0].index, 0);
  f.ctx._snap = { history: { messageStart: 4, messageIndices: [8, 10] } };
  assert.equal(helper.timeline([entry], [{ sentAt: 50 }, { sentAt: 60 }]).length, 0);
  f.ctx._snap.history = { messageStart: 0, messageIndices: [0, 2, 4, 6, 8, 10] };
  const messages = [10, 20, 30, 40, 50, 60].map(sentAt => ({ sentAt }));
  assert.equal(helper.timeline([entry], messages)[0].index, 2);
  assert.equal(helper.timeline([entry], messages, 3).length, 0);
  helper.reset();
  delete entry.trace.approvals[0].createdAt;
  f.ctx._snap.history = {};
  assert.equal(helper.timeline([entry], [{}, {}])[0].index, 2);
  assert.equal(helper.timeline([entry], [{}, {}, {}, {}])[0].index, 2);
});

test('direct and requirement-pool approvals follow a completed task output when the gate predates it', () => {
  const f = fixture();
  f.window.__teamCap = { meId: 'self' };
  f.window.TaskTraceApproval = { html: (_rows, _opts, id) => '<button>' + id + '</button>' };
  f.ctx._collabEntryStatus = () => 'completed';
  const entries = [
    { taskId: 'direct-task', nativeTurn: true, task: { createdBy: 'self' }, trace: { approvals: [
      { id: 'direct:direct-task', action: 'review', status: 'pending', createdAt: 10 },
    ] } },
    { taskId: 'pool-task', controlledTurn: true, task: { createdBy: 'self', assigneeUserId: 'self' }, trace: { approvals: [
      { id: 'pool-review', action: 'review', status: 'pending', createdAt: 25, assignment: { userId: 'self' } },
    ] } },
  ];
  const messages = [
    { role: 'user', sentAt: 5 },
    { role: 'assistant', taskId: 'direct-task', taskOutputKey: 'task:direct:result', done: true, sentAt: 20 },
    { role: 'user', sentAt: 25 },
    { role: 'assistant', taskId: 'pool-task', taskOutputKey: 'task:pool:result', done: true, sentAt: 40 },
  ];
  const helper = f.create();
  assert.deepEqual(Array.from(helper.timeline(entries, messages), row => row.index), [2, 4]);
});

test('a pending approval anchor moves after a task output that arrives during streaming', () => {
  const f = fixture();
  f.window.__teamCap = { meId: 'self' };
  f.window.TaskTraceApproval = { html: () => 'Pending' };
  f.ctx._collabEntryStatus = () => 'completed';
  const entry = { taskId: 'task', task: { createdBy: 'self' }, trace: { approvals: [
    { id: 'direct:task', action: 'review', status: 'pending', createdAt: 10 },
  ] } };
  const messages = [{ role: 'user', sentAt: 5 }];
  const helper = f.create();
  assert.equal(helper.timeline([entry], messages)[0].index, 1);
  messages.push({ role: 'assistant', taskId: 'task', taskOutputKey: 'task:result', done: true, sentAt: 20 });
  assert.equal(helper.timeline([entry], messages)[0].index, 2);
});

test('a review assigned to another executor keeps timestamp ordering', () => {
  const f = fixture();
  f.window.__teamCap = { meId: 'reviewer' };
  f.window.TaskTraceApproval = { html: () => 'Pending' };
  f.ctx._collabEntryStatus = () => 'completed';
  const entry = { taskId: 'task', task: { createdBy: 'reviewer', assigneeUserId: 'executor' }, trace: { approvals: [
    { id: 'review', action: 'review', status: 'pending', createdAt: 10 },
  ] } };
  const messages = [
    { role: 'user', sentAt: 5 },
    { role: 'assistant', taskId: 'task', taskOutputKey: 'task:result', done: true, sentAt: 20 },
  ];
  assert.equal(f.create().timeline([entry], messages)[0].index, 1);
});

test('an unassigned pool review does not infer the creator as reviewer', () => {
  const f = fixture();
  f.window.__teamCap = { meId: 'self' };
  f.window.TaskTraceApproval = { html: () => 'Pending' };
  f.ctx._collabEntryStatus = () => 'completed';
  const entry = { taskId: 'pool-task', task: { createdBy: 'self', assigneeUserId: 'self' }, trace: { approvals: [
    { id: 'pool-review', action: 'review', status: 'pending', createdAt: 10 },
  ] } };
  const messages = [
    { role: 'user', sentAt: 5 },
    { role: 'assistant', taskId: 'pool-task', taskOutputKey: 'task:result', done: true, sentAt: 20 },
  ];
  assert.equal(f.create().timeline([entry], messages)[0].index, 1);
});

test('an approval slot follows a stable projected message key when native indices change', () => {
  const f = fixture();
  f.window.TaskTraceApproval = { html: () => '' };
  const entry = { taskId: 't', task: {}, trace: { approvals: [{ id: 'a', action: 'review', status: 'approved', myDecision:{decision:'approve'} }] } };
  const helper = f.create();
  assert.equal(helper.timeline([entry], [{ taskOutputKey: 'run:result' }])[0].index, 1);
  assert.equal(helper.timeline([entry], [{}, {}, { taskOutputKey: 'run:result' }, {}])[0].index, 3);
});

test('approvals sharing a message boundary keep chronological order as their statuses change', () => {
  const f = fixture();
  f.window.TaskTraceApproval = { html: () => 'Pending' };
  f.ctx._collabEntryStatus = () => 'completed';
  const entry = { taskId: 't', task: {}, trace: { approvals: [
    { id: 'new', action: 'review', status: 'pending', createdAt: 40 },
    { id: 'old', action: 'review', status: 'rejected', createdAt: 30, myDecision:{decision:'reject'} },
  ] } };
  const helper = f.create(), messages = [{ sentAt: 20 }, { sentAt: 50 }];
  const ids = () => Array.from(helper.timeline([entry], messages), row => JSON.parse(row.key)[1]);
  assert.deepEqual(ids(), ['old', 'new']);
  entry.trace.approvals[0].status = 'approved';
  entry.trace.approvals[0].myDecision = {decision:'approve'};
  assert.deepEqual(ids(), ['old', 'new']);
  helper.reset();
  delete entry.trace.approvals[0].createdAt;
  entry.trace.approvals[0].resolvedAt = 40;
  assert.deepEqual(ids(), ['old', 'new']);
});

test('analysis result card recognizes a list-prefixed protocol heading', () => {
  const f = fixture();
  const html = f.create().html('- ### 【验收分析结果】\n\n建议结果：通过', 'analysis-1');
  assert.match(html, /nacceptance-result is-analysis/);
  assert.doesNotMatch(html, /- ### 【验收分析结果】/);
  assert.match(html, /建议结果：通过/);
});

test('review cards hide internal attachment metadata without changing source evidence or file links', () => {
  const f = fixture();
  const id = '739efe68-1a27-59fd-a2a5-b466f33cdf51';
  const link = '[初冬短文.md](soduwork://attachment/' + id + ')';
  for (const kind of ['验收分析结果', '验收确认卡', '验收退回卡']) {
    const source = '【' + kind + '】\n实际读取 ' + link + '（附件 ID: ' + id + '，1866 字节）全文。\n' +
      '- criterion-1：通过；' + link + ' (Attachment ID: ' + id + ')\n' +
      '业务编号：order-123，校验值：abc123。\n`(附件 ID: example-in-code)`';
    const html = f.create().html(source, '1:0');
    assert.ok(html.includes(link));
    assert.match(html, /（1866 字节）/);
    assert.match(html, /验收标准 1：通过/);
    assert.doesNotMatch(html, /附件 ID: 739|Attachment ID:|criterion-1|\(\s*\)/);
    assert.match(html, /业务编号：order-123/);
    assert.match(html, /`\(附件 ID: example-in-code\)`/);
    assert.ok(source.includes('附件 ID: ' + id), 'stored source text is not rewritten');
  }
});

test('supplemental analysis preserves the draft and uses a text node without submitting work', () => {
  const f = fixture();
  let sends = 0, listener, bindings = 0, inputEvent, focused = false;
  const prompt = '核对 <img src=x onerror=alert(1)> 的原始文字';
  const input = { value: '已有草稿', dispatchEvent(event) { inputEvent = event; }, focus() { focused = true; } };
  const actions = { children: [], replaceChildren(...nodes) { this.children = nodes; },
    set innerHTML(_) { throw Error('验收提示必须使用 DOM 文本'); } };
  f.ctx._mount = () => ({ querySelector: selector => selector === '#nchatInput' ? input : null });
  f.ctx._send = () => { sends++; };
  f.window.SoduWorkAPI = { decideApproval() { sends++; } };
  const card = Object.assign(actions, {
    getAttribute(name) { return name === 'data-acceptance-result-task' ? 'task-1' : 'review-1'; },
    querySelector(selector) {
      if (selector === '[data-acceptance-result-analysis]') return { value: prompt };
      return null; // querySelector searches descendants; this card is the actions container itself.
    },
  });
  const button = { closest: () => card, getAttribute: () => 'analyze' };
  const list = { dataset: {}, addEventListener(name, callback) { if (name === 'click') listener = callback; bindings++; } };
  const helper = f.create(); helper.bind(list); helper.bind(list);
  listener({ target: { closest: () => button }, preventDefault() {} });
  assert.equal(bindings, 2);
  assert.equal(input.value, '已有草稿\n\n请补充验收分析：\n' + prompt);
  assert.equal(inputEvent.type, 'input'); assert.equal(inputEvent.bubbles, true);
  assert.equal(focused, true); assert.equal(sends, 0);
  assert.equal(actions.children.length, 1);
  assert.equal(actions.children[0].tagName, 'p');
  assert.equal(actions.children[0].className, 'nacceptance-result-followup');
  assert.equal(actions.children[0].textContent, '已填入对话框，请按需选择插件后发送。');
});

test('acceptance handoff state belongs to its renderer and resets with that conversation', () => {
  const f = fixture(); let options;
  f.window.TaskTraceApproval = { bind(_root, state) { options = state.opts; } };
  const entry = { taskId: 'task-1', task: {}, trace: { approvals: [{ id: 'review-1', status: 'pending' }] } };
  const first = f.create(), second = f.create();
  first.bindApproval({}, 'task-1', entry);
  options.onAcceptanceOpened('review-1');
  assert.equal(first.pendingApprovals(entry).length, 0);
  assert.equal(second.pendingApprovals(entry).length, 1);
  assert.equal(f.invalidations(), 1);
  first.reset();
  assert.equal(first.pendingApprovals(entry).length, 1);
});

test('an opened automatic review retires only its original version across a renderer reset and keeps retry available', () => {
  const f = fixture(), records = new Map(), listeners = new Map();
  let callbacks;
  let owner = 'owner-one';
  f.window.localStorage = {getItem:key=>records.get(key), setItem:(key,value)=>records.set(key,value)};
  f.window.SoduWorkAPI = {taskStorageKey:()=>owner};
  f.window.CustomEvent = class {constructor(type, options) {this.type=type;this.detail=options.detail;}};
  f.window.addEventListener = (type, listener) => listeners.set(type, listener);
  f.window.dispatchEvent = event => listeners.get(event.type)?.(event);
  f.window.TaskTraceApproval = {html:()=>'<section data-original-review-form></section>',bind:(_root,state)=>{callbacks=state.opts;}};
  f.ctx._sessionId = 'original'; f.ctx._snap = {status:'idle',messages:[{role:'user',sentAt:10}]};
  f.ctx._collabEntryStatus = () => 'completed';
  const approval = {id:'review',action:'review',status:'pending',createdAt:20,artifactVersionId:'frozen'};
  const task = {id:'task',title:'Review delivery',status:'done',canReview:true};
  const entry = {taskId:task.id,task,trace:{approvals:[approval]}};
  const helper = f.create(), html = () => helper.timeline([entry],f.ctx._snap.messages).map(row=>row.html).join('');
  assert.match(html(),/data-original-review-form/);
  assert.equal(f.window.ChatAcceptanceResults.rememberHandoff({sessionId:'original',taskId:'task',approvalId:'review',
    artifactVersionId:'frozen',mode:'auto'}), true);
  assert.equal(f.invalidations(),1);
  assert.doesNotMatch(html(),/data-original-review-form/);
  assert.match(html(),/data-acceptance-reopen/);
  helper.bindApproval({},task.id,entry);
  callbacks.onAcceptanceOpened('review','auto');
  callbacks.onAcceptanceClosed({getAttribute:()=> 'review'},{decision:'auto'});
  f.ctx._sessionOptions = {acceptanceExecutionSession:true,approvalId:'review'};
  approval.artifactVersionId = 'new-version';
  assert.match(html(),/data-original-review-form/,'an in-memory opened receipt cannot hide a later frozen version');
  assert.doesNotMatch(html(),/data-acceptance-reopen/);
  approval.artifactVersionId = 'frozen';
  helper.reset(); f.ctx._sessionOptions = {}; f.ctx._snap.status = 'failed';
  assert.doesNotMatch(html(),/data-original-review-form|已确认验收|验收通过/);
  assert.match(html(),/本轮验收未完成/); assert.match(html(),/data-acceptance-reopen/);
  assert.equal(task.status,'done'); assert.equal(task.reviewedAt,undefined); assert.equal(approval.status,'pending');
  approval.artifactVersionId = 'new-version';
  assert.match(html(),/data-original-review-form/); assert.doesNotMatch(html(),/data-acceptance-reopen/);
  approval.artifactVersionId = 'frozen'; approval.id = 'new-review';
  assert.match(html(),/data-original-review-form/);
  approval.id = 'review'; owner = 'owner-two';
  assert.match(html(),/data-original-review-form/);
  owner = 'owner-one'; f.ctx._sessionId = 'another-chat';
  assert.match(html(),/data-original-review-form/);
  f.ctx._sessionId = 'original'; task.reviewedAt = 30; approval.status = 'approved';
  assert.doesNotMatch(html(),/data-original-review-form|data-acceptance-reopen/);
});

test('a saved review handoff cannot disable the later manual-analysis decision controls', () => {
  const f = fixture(), records = new Map();
  f.window.localStorage = {getItem:key=>records.get(key),setItem:(key,value)=>records.set(key,value)};
  f.window.SoduWorkAPI = {taskStorageKey:()=>'owner'}; f.ctx._sessionId = 'original';
  f.window.ChatAcceptanceResults.rememberHandoff({sessionId:'original',taskId:'task',approvalId:'review',artifactVersionId:'v1',mode:'auto'});
  f.ctx._sessionOptions = {taskRef:'task'};
  f.ctx._snap = {messages:[{role:'user',sentAt:10},{role:'assistant',sentAt:30}]};
  const entry = {taskId:'task',task:{id:'task',status:'done',canReview:true},trace:{approvals:[{
    id:'review',action:'review',status:'pending',createdAt:20,artifactVersionId:'v1'}]}};
  f.ctx._collabTasks = new Map([['task',entry]]);
  const helper = f.create();
  assert.equal(helper.pendingApprovals(entry).length,0);
  const html = helper.html('【验收分析结果】\nChecked the pinned delivery.','1:0');
  assert.match(html,/data-acceptance-result-action="approve"/);
  assert.match(html,/data-acceptance-result-action="reject"/);
});

test('resolved and historical analysis cards stay expanded and cannot acquire a new review round', () => {
  const f = fixture();
  const analysis = '【验收分析结果】\nThe revised HTML meets the criteria.';
  f.ctx._sessionOptions.taskRef = 'task-1';
  f.ctx._snap.messages = [{role:'user',sentAt:20},{role:'assistant',sentAt:30}];
  f.ctx._collaborationTask = {id:'task-1',status:'doing',canReview:true};
  const review = {id:'review-1',action:'review',status:'pending',createdAt:10,artifactVersionId:'v1'};
  f.ctx._collaborationTrace = {approvals:[review]};
  const helper = f.create();
  assert.match(helper.html(analysis,'1:0'),/data-acceptance-result-action="reject"/);
  review.status = 'rejected';
  assert.match(helper.html(analysis,'1:0'),/^<section[^>]*>/);
  assert.doesNotMatch(helper.html(analysis,'1:0'),/data-acceptance-result-action|<details/);
  f.ctx._collaborationTrace.approvals = [{...review,id:'review-2',status:'pending',artifactVersionId:'v2',createdAt:40}];
  assert.doesNotMatch(helper.html(analysis,'1:0'),/data-acceptance-result-action/);
  helper.reset();
  assert.doesNotMatch(helper.html(analysis,'1:0'),/data-acceptance-result-action/,'reopening must not revive older analysis');
  f.ctx._snap.messages.push({role:'user',sentAt:50},{role:'assistant',sentAt:60});
  assert.doesNotMatch(helper.html(analysis,'1:0'),/data-acceptance-result-action/);
  assert.match(helper.html(analysis,'3:0'),/data-acceptance-result-action="approve"/);
  f.ctx._collaborationTask.reviewedAt = 70;
  assert.doesNotMatch(helper.html(analysis,'3:0'),/data-acceptance-result-action/);
});

test('chat approval receipts replace controls before refresh and survive a new review round', () => {
  const f = fixture(); let options;
  f.window.TaskTraceApproval = { bind(_root, state) { options = state.opts; } };
  const entry = {taskId:'task-1',task:{title:'Delivery'},trace:{approvals:[{id:'r1',action:'review',status:'pending'}]}};
  const helper = f.create();
  helper.bindApproval({},entry.taskId,entry);
  const closed = options.onAcceptanceClosed({getAttribute:()=> 'r1'}, {decision:'approve',status:'pending',note:'Checked'});
  assert.equal(closed,true);
  assert.equal(helper.pendingApprovals(entry).length,0,'stale pending trace cannot revive submitted controls');
  let html = helper.resultsHtml(entry);
  assert.match(html,/操作结果/); assert.match(html,/等待其他审批人/); assert.match(html,/Checked/);
  assert.doesNotMatch(html,/<details|<button|<textarea|<input/);
  entry.trace.approvals[0].status='approved';
  html = helper.resultsHtml(entry);
  assert.match(html,/已确认验收/); assert.doesNotMatch(html,/等待其他审批人/);
  assert.match(html,/Checked/,'a list refresh without notes preserves the successful local receipt');
  entry.trace.approvals.push({id:'r2',action:'review',status:'pending'});
  assert.deepEqual(Array.from(helper.pendingApprovals(entry),row=>row.id),['r2']);
  entry.trace.approvals[0].myDecision={decision:'approve'};
  helper.reset();
  assert.match(helper.resultsHtml(entry),/已确认验收/,'authoritative resolved reviews remain readable after reopen');
  assert.equal(options.onAcceptanceClosed({getAttribute:()=> 'r2'},{decision:'reject'}),false,'old callbacks cannot change another conversation');
});

for (const status of ['approved', 'rejected']) test(`a ${status} Hub receipt survives a delayed pending trace`, () => {
  const f = fixture(); let options;
  f.window.TaskTraceApproval = {bind(_root, state) { options = state.opts; }};
  const approval = {id:'review', action:'review', status:'pending'};
  const entry = {taskId:'task', task:{title:'Delivery'}, trace:{approvals:[approval]}};
  const helper = f.create();
  helper.bindApproval({}, entry.taskId, entry);
  assert.equal(options.onAcceptanceClosed({getAttribute:()=>approval.id}, {
    decision:status === 'approved' ? 'approve' : 'reject', status, note:'Recorded by Hub',
  }), true);
  for (const delayedStatus of ['pending', undefined]) {
    approval.status = delayedStatus;
    const html = helper.resultsHtml(entry);
    assert.match(html, status === 'approved' ? /已确认验收/ : /已退回修改/);
    assert.doesNotMatch(html, /等待其他审批人|<button|<textarea|<input/);
    assert.equal(approval.status, delayedStatus, 'presentation must not rewrite the Hub snapshot');
  }
  entry.trace.approvals.push({id:'next-review', action:'review', status:'pending'});
  assert.deepEqual(Array.from(helper.pendingApprovals(entry), row=>row.id), ['next-review']);
});

test('generic workflow approvals retain their existing dismissal behavior', () => {
  const f=fixture(); let options;
  f.window.TaskTraceApproval={bind(_root,state){options=state.opts;}};
  const entry={taskId:'t',task:{},trace:{approvals:[{id:'gate',action:'deploy',status:'pending'}]}};
  const helper=f.create(); helper.bindApproval({},'t',entry);
  assert.equal(options.onAcceptanceClosed({getAttribute:()=> 'gate'},{decision:'approve'}),false);
  assert.equal(helper.resultsHtml(entry),'');
});

test('opening analysis leaves a receipt without disabling the resulting analysis decision', () => {
  const f = fixture(); let options;
  f.window.TaskTraceApproval={bind(_root,state){options=state.opts;}};
  const entry={taskId:'t',task:{status:'doing',canReview:true},trace:{approvals:[{id:'r',action:'review',status:'pending'}]}};
  f.ctx._sessionOptions={taskRef:'t'}; f.ctx._snap.messages=[{role:'user'},{role:'assistant'}];
  f.ctx._collabTasks=new Map([['t',entry]]);
  const helper=f.create(); helper.bindApproval({},'t',entry);
  options.onAcceptanceOpened('r','manual');
  assert.match(helper.resultsHtml(entry),/已转入会话分析/);
  assert.equal(helper.pendingApprovals(entry).length,0);
  assert.match(helper.html('【验收分析结果】\nChecked','1:0'),/data-acceptance-result-action="approve"/);
});

for (const [decision, approval] of [['approve','r'],['reject','r'],['reject','direct:t']]) test(`analysis ${decision} of ${approval} becomes immutable even if task refresh fails`, async () => {
  const f=fixture(); let listener, resolveDecision, offered, calls=0;
  f.ctx._sessionOptions={taskRef:'t',approvalId:approval,acceptanceExecutionSession:true};
  f.ctx._snap.messages=[{role:'user'},{role:'assistant'}];
  f.ctx._collaborationTask={id:'t',status:'doing',canReview:true};
  f.ctx._collaborationTrace={approvals:[{id:approval,action:'review',status:'pending'}]};
  f.ctx._loadCollabTask=async()=>{throw Error('offline');};
  const submit=()=>{calls++;return new Promise(resolve=>{resolveDecision=resolve;});};
  f.window.SoduWorkAPI={decideApproval:submit,rejectArtifact:submit};
  f.ctx._offerReworkDraft=(...args)=>{offered=args;};
  const helper=f.create(), text='【验收分析结果】\nVerified content';
  assert.match(helper.html(text,'42:0',1),/data-acceptance-result-action/);
  const controls=[{disabled:false}];
  const attributes={'data-acceptance-result-task':'t','data-acceptance-result-approval':approval,
    'data-acceptance-result-key':`t:${approval}:analysis:42:0`,'data-acceptance-message-key':'42:0'};
  const card={getAttribute:name=>attributes[name],setAttribute(){},removeAttribute(){},
    querySelector:s=>s==='[data-acceptance-result-note]'?{value:'Review note'}:null,
    querySelectorAll:()=>controls,replaceChildren(...nodes){this.children=nodes;}};
  const button={closest:()=>card,getAttribute:()=>decision};
  helper.bind({dataset:{},addEventListener(type,fn){if(type==='click')listener=fn;}});
  const click=()=>listener({target:{closest:()=>button},preventDefault(){}});
  click(); click(); assert.equal(calls,1,'in-flight operations cannot submit twice');
  resolveDecision({ok:true,task:{workRouting:{reworkPending:{requestId:'persisted-review'}}},request:{status:decision==='approve'?'approved':'rejected'}});
  await new Promise(resolve=>setImmediate(resolve));
  if (decision==='reject') assert.deepEqual(offered,['t',approval==='direct:t'?'persisted-review':approval]);
  const html=helper.html(text,'42:0',1);
  assert.match(html,/Verified content/); assert.match(html,/Review note/); assert.match(html,/操作结果/);
  assert.doesNotMatch(html,/<details|<button|<textarea|<input/);
  assert.equal(f.ctx._sessionOptions.acceptanceExecutionSession,false);
  click(); assert.equal(calls,1);
  f.ctx._snap.messages.unshift({role:'user'},{role:'assistant'});
  assert.doesNotMatch(helper.html(text,'42:0',3),/data-acceptance-result-action/,'projected history indices do not change the receipt identity');
  f.ctx._snap.messages.push({role:'assistant'});
  assert.doesNotMatch(helper.html(text,'44:0',4),/data-acceptance-result-action/,'the same submitted approval cannot be reused by a new result');
});

test('a stale acceptance session cannot apply its analysis to a different approval', () => {
  const f = fixture();
  f.ctx._sessionOptions = {taskRef:'task-1',approvalId:'old-review'};
  f.ctx._snap.messages = [{role:'user'},{role:'assistant'}];
  f.ctx._collaborationTrace = {approvals:[{id:'new-review',action:'review',status:'pending'}]};
  assert.doesNotMatch(f.create().html('【验收分析结果】\nOld conclusion','1:0'),/data-acceptance-result-action/);
});

function nativeTurnMessages(submissionId = 'native-turn') {
  const stream = require('../main/pi-session/event-stream');
  const times = require('../main/conversation/message-time');
  const provenance = require('../main/conversation/native-agent-source.cjs');
  const accumulator = stream.create();
  const user = { role: 'user', content: 'Write the requested essay', timestamp: 5 };
  const userEvent = { type: 'message_end', message: user };
  times.stampPiEvent(userEvent, 5, submissionId);
  accumulator.push(provenance.event(userEvent, 'pi'));
  accumulator.push(provenance.event({ type: 'message_start', message: { role: 'assistant' } }, 'pi'));
  accumulator.push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Delivery completed.' } });
  const answer = { role: 'assistant', completedAt: 20, stopReason: 'stop',
    content: [{ type: 'text', text: 'Delivery completed.' }] };
  const answerEvent = { type: 'message_end', message: answer };
  times.stampPiEvent(answerEvent, 5, submissionId);
  accumulator.push(provenance.event(answerEvent, 'pi'));
  accumulator.push({ type: 'agent_end' });
  return accumulator.snapshot().messages;
}

function selfReviewFixture() {
  const f = fixture();
  f.window.__teamCap = { meId: 'self' };
  f.window.TaskTraceApproval = { html: () => 'Pending' };
  f.ctx._sessionId = 'native-chat';
  f.ctx._collabEntryStatus = () => 'completed';
  const scope = { conversationId: 'native-chat', turnId: 'native-turn', executor: 'native' };
  const entry = { taskId: 'task', nativeTurn: true,
    task: { createdBy: 'self', assigneeUserId: 'self', workRouting: { conversationTurn: { ...scope, state: 'completed' } } },
    trace: { approvals: [{ id: 'review', action: 'review', status: 'pending', createdAt: 10, assignment: { userId: 'self' } }],
      timeline: [{ kind: 'conversation.turn', at: 4, detail: { ...scope, state: 'queued' } },
        { kind: 'conversation.turn', at: 6, detail: { ...scope, state: 'running' } },
        { kind: 'conversation.turn', at: 21, detail: { ...scope, state: 'completed' } }] } };
  return { ...f, entry };
}

function lockEssay(entry, approval, id, turnId) {
  const sourceRef = 'conversation:native-chat';
  const file = {id: 'file-' + id, name: '冬天.md', sourceRef};
  approval.taskId = entry.taskId;
  approval.artifactVersionId = id;
  approval.confirmation = {lockedArtifact: {id, taskId: entry.taskId, sourceRef, manifest: {primary: [file]}}};
  (entry.trace.attachments ||= []).push({...file, taskId: entry.taskId, role: 'output',
    evidenceMeta: {conversationId: 'native-chat', identifier: turnId}});
}

test('two reviews in one clock second follow their exact frozen attachments and native submissions', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), first = f.entry.trace.approvals[0];
  for (const event of f.entry.trace.timeline) event.at += 1000;
  messages.push({role:'user', sentAt:1030, submissionId:'revision'}, {role:'assistant', done:true, completedAt:1060,
    blocks:[{kind:'text', text:'Revision complete', done:true}]}, {role:'user', sentAt:1100, submissionId:'unrelated'});
  messages[0].sentAt = 1005; messages[1].completedAt = 1020;
  first.createdAt = 1000;
  const second = {...first, id:'second-review'};
  f.entry.trace.approvals.push(second);
  f.entry.trace.timeline.push({kind:'conversation.turn', at:1030,
    detail:{conversationId:'native-chat',turnId:'revision',executor:'native',state:'running'}});
  lockEssay(f.entry, first, 'v1', 'native-turn');
  lockEssay(f.entry, second, 'v2', 'revision');
  f.entry.trace.approvals.reverse(); f.entry.trace.attachments.reverse();
  const positions = f.create().timeline([f.entry], messages);
  assert.deepEqual(Array.from(positions, card => [JSON.parse(card.key)[1], card.index]), [['review',2],['second-review',4]]);
});

test('conflicting locked delivery provenance cannot reassign a review to a convenient nearby turn', () => {
  for (const mismatch of ['task', 'version', 'conversation', 'absent attachment', 'mixed turns', 'cancelled']) {
    const f = selfReviewFixture(), approval = f.entry.trace.approvals[0];
    lockEssay(f.entry, approval, 'v1', 'native-turn');
    const artifact = approval.confirmation.lockedArtifact, attachment = f.entry.trace.attachments[0];
    if (mismatch === 'task') attachment.taskId = 'other-task';
    if (mismatch === 'version') artifact.id = 'different-version';
    if (mismatch === 'conversation') attachment.evidenceMeta.conversationId = 'other-chat';
    if (mismatch === 'absent attachment') f.entry.trace.attachments = [];
    if (mismatch === 'mixed turns') {
      artifact.manifest.primary.push({...artifact.manifest.primary[0], id:'another'});
      f.entry.trace.attachments.push({...attachment, id:'another', evidenceMeta:{...attachment.evidenceMeta, identifier:'another-turn'}});
    }
    if (mismatch === 'cancelled') f.entry.trace.timeline.at(-1).detail.state = 'cancelled';
    assert.equal(f.create().timeline([f.entry], nativeTurnMessages())[0].index, 1, mismatch);
  }
});

test('legacy locked primary files preserve native timeline and imported output positioning', () => {
  for (const missing of ['attachment evidence', 'file source', 'version task']) {
    const f = selfReviewFixture(), approval = f.entry.trace.approvals[0];
    lockEssay(f.entry, approval, 'v1', 'native-turn');
    if (missing === 'attachment evidence') delete f.entry.trace.attachments[0].evidenceMeta;
    if (missing === 'file source') delete approval.confirmation.lockedArtifact.manifest.primary[0].sourceRef;
    if (missing === 'version task') delete approval.confirmation.lockedArtifact.taskId;
    const messages = nativeTurnMessages();
    assert.equal(f.create().timeline([f.entry], messages)[0].index, 2, missing);
    f.entry.trace.timeline = [];
    Object.assign(messages[1], {taskId: 'task', taskOutputKey: 'imported-answer'});
    assert.equal(f.create().timeline([f.entry], messages)[0].index, 2, missing);
  }
});

test('later trace hydration restores the exact output position on the same open conversation', () => {
  const f = selfReviewFixture(), approval = f.entry.trace.approvals[0], messages = nativeTurnMessages();
  approval.createdAt = 1;
  lockEssay(f.entry, approval, 'v1', 'native-turn');
  const attachments = f.entry.trace.attachments, helper = f.create();
  f.entry.trace.attachments = [];
  assert.equal(helper.timeline([f.entry], messages)[0].index, 0);
  f.entry.trace.attachments = attachments;
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2);
});

test('native Pi review follows its final answer without treating native messages as projected task outputs', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages();
  assert.equal(messages[0].submissionId, 'native-turn');
  assert.equal(messages[1].taskId, undefined);
  assert.equal(messages[1].taskOutputKey, undefined);
  assert.equal(messages[1].sourceAgent.agentId, 'pi');
  f.ctx._snap = { messages };
  const helper = f.create();
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2);
  helper.reset();
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2, 'reopening restores the same turn boundary');
});

test('a native review stays before later unrelated turns and follows only its matching submission', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages();
  messages.push({ role: 'user', text: 'Unrelated follow-up', sentAt: 30, submissionId: 'follow-up' },
    { role: 'assistant', done: true, completedAt: 40, blocks: [{ kind: 'text', text: 'Unrelated reply', done: true }] });
  f.ctx._snap = { messages };
  assert.equal(f.create().timeline([f.entry], messages)[0].index, 2);
  for (const change of ['foreign-session', 'missing-submission', 'recovery-receipt']) {
    const copy = JSON.parse(JSON.stringify(f.entry));
    const transcript = JSON.parse(JSON.stringify(messages));
    if (change === 'foreign-session') copy.trace.timeline.forEach(row => { row.detail.conversationId = 'other-chat'; });
    if (change === 'missing-submission') delete transcript[0].submissionId;
    if (change === 'recovery-receipt') copy.trace.timeline.forEach(row => { row.detail.turnId = 'recovery-unmatched'; });
    assert.equal(f.create().timeline([copy], transcript)[0].index, 1, change + ' must not guess a native turn');
  }
});

test('a previous projected delivery cannot prevent a later review from following its own delivery', () => {
  const f = selfReviewFixture();
  f.entry.trace.timeline = [];
  f.entry.trace.approvals = [
    { id: 'first', action: 'review', status: 'rejected', createdAt: 10, myDecision: { decision: 'reject' }, assignment: { userId: 'self' } },
    { id: 'second', action: 'review', status: 'pending', createdAt: 40, assignment: { userId: 'self' } },
  ];
  const messages = [{ role: 'user', sentAt: 5 },
    { role: 'assistant', taskId: 'task', taskOutputKey: 'first-result', done: true, completedAt: 20 },
    { role: 'user', sentAt: 30 },
    { role: 'assistant', taskId: 'task', taskOutputKey: 'second-result', done: true, completedAt: 50 }];
  const helper = f.create();
  assert.deepEqual(Array.from(helper.timeline([f.entry], messages), row => row.index), [2, 4]);
  helper.reset();
  assert.deepEqual(Array.from(helper.timeline([f.entry], messages), row => row.index), [2, 4]);
});

test('native review association uses the gate round even when later receipt events arrive out of order', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages();
  messages.push({ role: 'user', sentAt: 30, submissionId: 'second-turn', text: 'Revise the essay' },
    { role: 'assistant', done: true, completedAt: 50, blocks: [{ kind: 'text', done: true, text: 'Revised delivery' }] });
  const second = { conversationId: 'native-chat', turnId: 'second-turn', executor: 'native' };
  f.entry.trace.timeline.push({ kind: 'conversation.turn', at: 29, detail: { ...second, state: 'queued' } },
    { kind: 'conversation.turn', at: 31, detail: { ...second, state: 'running' } },
    { kind: 'conversation.turn', at: 51, detail: { ...second, state: 'completed' } });
  f.entry.trace.timeline.reverse();
  f.entry.task.workRouting.conversationTurn = { ...second, state: 'completed' };
  f.entry.trace.approvals.push({ id: 'second-review', action: 'review', status: 'pending', createdAt: 40,
    assignment: { userId: 'self' } });
  const helper = f.create();
  assert.deepEqual(Array.from(helper.timeline([f.entry], messages), row => row.index), [2, 4]);
  helper.reset();
  assert.deepEqual(Array.from(helper.timeline([f.entry], messages), row => row.index), [2, 4]);
});

test('native review association waits for its exact user row in an older history page', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
  f.ctx._snap.history = { messageStart: 1, messageIndices: [1] };
  assert.equal(helper.timeline([f.entry], messages.slice(1)).length, 0);
  f.ctx._snap.history = { messageStart: 0, messageIndices: [0, 1] };
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2);
});

test('failed or cancelled native receipt history cannot make a stale review claim a later answer', () => {
  for (const state of ['failed', 'cancelled']) {
    const f = selfReviewFixture(), messages = nativeTurnMessages();
    f.entry.trace.timeline.at(-1).detail.state = state;
    f.entry.task.workRouting.conversationTurn.state = state;
    assert.equal(f.create().timeline([f.entry], messages)[0].index, 1, state);
  }
});

test('a review gate with ambiguous same-millisecond turn starts does not guess a native delivery', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages();
  f.entry.trace.timeline = [{ kind: 'conversation.turn', at: 10,
    detail: { conversationId: 'native-chat', turnId: 'native-turn', executor: 'native', state: 'queued' } },
    { kind: 'conversation.turn', at: 10,
      detail: { conversationId: 'native-chat', turnId: 'another-turn', executor: 'native', state: 'queued' } }];
  assert.equal(f.create().timeline([f.entry], messages)[0].index, 1);
});

test('same-millisecond events of one native turn still identify its submitted user row', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages();
  f.entry.trace.timeline[0].at = 10;
  f.entry.trace.timeline[1].at = 10;
  assert.equal(f.create().timeline([f.entry], messages)[0].index, 2);
});

test('only a genuinely streaming matching turn defers its review card until the answer is complete', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
  messages[1].done = false;
  messages[1].blocks[0].done = false;
  f.ctx._snap = { messages, status: 'streaming', execution: { turnQueue: { activeTaskId: 'task' } } };
  assert.equal(helper.timeline([f.entry], messages).length, 0);
  f.ctx._snap.status = 'waiting-user';
  assert.equal(helper.timeline([f.entry], messages).length, 1, 'a human gate must remain reachable');
  messages[1].done = true;
  messages[1].blocks[0].done = true;
  f.ctx._snap.status = 'idle';
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2);
  messages.push({ role: 'user', sentAt: 30, submissionId: 'ordinary-follow-up' },
    { role: 'assistant', done: false, blocks: [{ kind: 'text', text: 'A later answer', done: false }] });
  f.ctx._snap.status = 'streaming';
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2, 'a later streaming turn cannot hide an older review');
});

test('an exact native receipt corrects cached clock-based placement when its trace arrives later', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
  const events = f.entry.trace.timeline;
  f.entry.trace.timeline = [];
  assert.equal(helper.timeline([f.entry], messages)[0].index, 1);
  f.entry.trace.timeline = events;
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2);
});

test('native submission identity wins over unsynchronized client timestamps in either direction', () => {
  for (const offset of [-4, 2000]) {
    const f = selfReviewFixture(), messages = nativeTurnMessages();
    messages[0].sentAt = 5 + offset;
    messages[1].completedAt = 6 + offset;
    messages.push({ role: 'user', text: 'Another topic', sentAt: 7 + offset, submissionId: 'ordinary' },
      { role: 'assistant', done: true, completedAt: 8 + offset, blocks: [{ kind: 'text', done: true, text: 'Another answer' }] });
    assert.equal(f.create().timeline([f.entry], messages)[0].index, 2, String(offset));
  }
});

test('native review waits through intermediate text and tools but never hides a human permission gate', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
  messages.push({ role: 'assistant', done: true, stopReason: 'toolUse', completedAt: 25,
    blocks: [{ kind: 'toolcall', toolCall: { id: 'check' } }] });
  f.ctx._snap = { messages, status: 'streaming', tools: [{ id: 'check', after: 2, state: 'running' }] };
  assert.equal(helper.timeline([f.entry], messages).length, 0);
  f.ctx._snap.pendingUi = { type: 'permission' };
  assert.equal(helper.timeline([f.entry], messages).length, 1);
  delete f.ctx._snap.pendingUi;
  f.ctx._snap.status = 'idle';
  f.ctx._snap.tools[0].state = 'done';
  messages.push({ role: 'assistant', done: true, completedAt: 30, stopReason: 'stop',
    blocks: [{ kind: 'text', done: true, text: 'The final checked answer.' }] });
  assert.equal(helper.timeline([f.entry], messages)[0].index, 4);
});

test('a native turn without a final answer leaves its original review reachable', () => {
  for (const status of ['idle', 'error', 'waiting-user']) {
    const f = selfReviewFixture(), messages = nativeTurnMessages();
    messages[1] = { role: 'assistant', done: true, completedAt: 20, stopReason: 'toolUse',
      blocks: [{ kind: 'toolcall', toolCall: { id: 'last-tool' } }] };
    f.ctx._snap = { messages, status, tools: [{ id: 'last-tool', after: 1, state: 'done' }] };
    assert.equal(f.create().timeline([f.entry], messages).length, 1, status);
  }
});

test('native review reordering never applies to another reviewer or a non-review gate', () => {
  for (const change of ['reviewer', 'executor', 'identity', 'action']) {
    const f = selfReviewFixture(), messages = nativeTurnMessages();
    if (change === 'reviewer') f.entry.trace.approvals[0].assignment.userId = 'another';
    if (change === 'executor') f.entry.task.assigneeUserId = 'another';
    if (change === 'identity') f.window.__teamCap.meId = 'another';
    if (change === 'action') f.entry.trace.approvals[0].action = 'baseline';
    assert.equal(f.create().timeline([f.entry], messages)[0].index, 1, change);
  }
});

test('real trace rows reorder only after scoped approval details identify the reviewer', async () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
  delete f.entry.trace.approvals[0].assignment;
  let callback;
  f.window.TaskTraceApproval.bind = (_root, state) => { callback = state.opts.onApprovalDetails; };
  helper.bindApproval({}, 'task', f.entry);
  assert.equal(helper.timeline([f.entry], messages)[0].index, 1);
  callback('review', { id: 'review', taskId: 'task', assignment: { userId: 'self' } });
  await Promise.resolve();
  assert.equal(f.invalidations(), 1);
  assert.equal(helper.timeline([f.entry], messages)[0].index, 2);
  assert.equal(f.entry.trace.approvals[0].assignment, undefined, 'detail identity never mutates shared trace facts');
  helper.reset();
  assert.equal(helper.timeline([f.entry], messages)[0].index, 1);
  callback('review', { id: 'review', taskId: 'task', assignment: { userId: 'self' } });
  await Promise.resolve();
  assert.equal(helper.timeline([f.entry], messages)[0].index, 1, 'an old view callback cannot refill a reset cache');
});

test('late approval details cannot cross users, Hubs, tasks, approvals or conversations', async () => {
  for (const change of ['user', 'hub', 'task', 'approval', 'conversation']) {
    const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
    delete f.entry.trace.approvals[0].assignment;
    let callback, scope = 'hub-one';
    f.window.SoduWorkAPI = { taskStorageKey: () => scope };
    f.window.TaskTraceApproval.bind = (_root, state) => { callback = state.opts.onApprovalDetails; };
    helper.bindApproval({}, 'task', f.entry);
    const item = { id: 'review', taskId: 'task', assignment: { userId: 'self' } };
    if (change === 'user') f.window.__teamCap.meId = 'another';
    if (change === 'hub') scope = 'hub-two';
    if (change === 'task') item.taskId = 'another';
    if (change === 'approval') item.id = 'another';
    if (change === 'conversation') f.ctx._sessionId = 'another';
    callback('review', item);
    await Promise.resolve();
    assert.equal(f.invalidations(), 0, change);
    f.window.__teamCap.meId = 'self'; scope = 'hub-one'; f.ctx._sessionId = 'native-chat';
    assert.equal(helper.timeline([f.entry], messages)[0].index, 1, change);
  }
});

test('persisted personal decisions identify historical review positions without granting controls', () => {
  const f = selfReviewFixture(), messages = nativeTurnMessages(), helper = f.create();
  const approval = f.entry.trace.approvals[0];
  delete approval.assignment;
  approval.status = 'rejected';
  approval.decisions = [{ userId: 'self', decision: 'reject', at: 22 }];
  const result = helper.timeline([f.entry], messages)[0];
  assert.equal(result.index, 2);
  assert.match(result.html, /data-acceptance-operation/);
  assert.doesNotMatch(result.html, /data-tfd-approval-action/);
});

test('an owner reopens the original operation card offline at its saved message', async () => {
  const f = fixture(), disk = new Map();
  f.window.localStorage = { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value) };
  let reads = 0, scope = 'owner-one';
  const entry = { taskId: 'requirement', task: { title: 'Saved task' } };
  const trace = { task: { ...entry.task, id: entry.taskId, reviewedAt: 40 }, approvals: [
    { id: 'review', action: 'review', status: 'approved', createdAt: 25,
      decisions: [{ userId: 'one', decision: 'approve', note: 'Verified evidence' }] },
  ] };
  f.window.SoduWorkAPI = { taskStorageKey: () => scope, clientAuthSnapshot: () => ({ user: { id: 'one' } }),
    taskTrace: async () => { reads++; return { trace }; } };
  f.window.TaskTraceApproval = { html() { throw Error('History cannot mount an approval form'); } };
  const messages = [{ role: 'user', sentAt: 10 }, { role: 'assistant', sentAt: 20, taskOutputKey: 'output-id' },
    { role: 'user', sentAt: 30 }];
  f.ctx._sessionId = 'on-device';
  f.ctx._collabTasks = new Map([[entry.taskId, entry]]);
  f.ctx._snap = { messages, execution: { requirementPreview: true }, history: { pageRevision: 'complete' },
    requirementDeliveryReceipts: { tasks: { requirement: [{}] } } };
  const helper = f.create();
  assert.equal(helper.timeline([entry], messages).length, 0);
  helper.timeline([entry], messages);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  const live = helper.timeline([{ ...entry, trace }], messages)[0];
  helper.reset();
  f.window.SoduWorkAPI.taskTrace = async () => { reads++; throw Error('offline'); };
  const restored = helper.timeline([entry], messages)[0];
  assert.equal(restored.index, live.index);
  for (const html of [live.html, restored.html]) {
    assert.match(html, /data-acceptance-operation="review"/);
    assert.match(html, /Verified evidence/);
    assert.doesNotMatch(html, /data-acceptance-result-action/);
  }
  assert.equal(helper.timeline([entry], messages.slice(2), 0, { history: { messageStart: 2 } }, true).length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2, 'an offline refresh preserves the saved decision');
  scope = 'owner-two';
  assert.equal(helper.timeline([entry], messages, 0, f.ctx._snap, true).length, 0);
});

test('a still-pending review gets its original controls only after the owner trace resolves', async () => {
  const runtime = await require('./fixtures/acceptance-analysis-runtime.cjs').create({ cwd: __dirname });
  await runtime.run();
  const f = fixture(), { review } = runtime;
  const snapshot = runtime.acc.snapshot();
  f.ctx._snap = { ...snapshot, execution: { requirementPreview: true } };
  f.ctx._sessionId = 'review-chat';
  const entry = { taskId: review.task.id, task: { title: 'Pending' } };
  f.ctx._collabTasks = new Map([[entry.taskId, entry]]);
  f.window.TaskTraceApproval = { html: () => '' };
  f.window.SoduWorkAPI = { taskStorageKey: () => 'owner', taskTrace: async () => ({
    task: { ...review.task, canReview: true }, approvals: [
      { id: review.approvalId, action: 'review', status: 'pending', artifactVersionId: review.artifactVersionId },
    ],
  }) };
  const helper = f.create(), text = snapshot.messages.at(-1).blocks[0].text;
  assert.doesNotMatch(helper.html(text, '2:0', 2), /data-acceptance-result-action/);
  helper.timeline([entry], snapshot.messages);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(helper.html(text, '2:0', 2), /data-acceptance-result-action="approve"/);
  assert.doesNotMatch(helper.html(text, '2:0', 2, snapshot, true), /data-acceptance-result-action/);
});

test('an earlier rejection cannot suppress a new unanalysed review when a passive chat reopens', async () => {
  const f = selfReviewFixture(), helper = f.create(), messages = nativeTurnMessages();
  const disk = new Map();
  f.window.localStorage = { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value) };
  f.window.SoduWorkAPI = { taskStorageKey: () => 'owner' };
  const old = f.entry.trace.approvals[0];
  old.status = 'rejected';
  old.myDecision = { decision: 'reject', note: 'Try again' };
  f.ctx._snap = { messages };
  helper.timeline([f.entry], messages);
  helper.reset();
  const entry = { taskId: 'task', passive: true };
  f.ctx._collabTasks = new Map([['task', entry]]);
  const next = { ...old, id: 'new-review', status: 'pending', myDecision: null };
  const other = { ...next, id: 'other-chat', confirmation: { lockedArtifact: {sourceRef:'conversation:another'} } };
  let reads = 0;
  f.window.SoduWorkAPI.taskTrace = async () => {
    reads++;
    return { task: { ...f.entry.task, id:'task' }, approvals: [old,next,other] };
  };
  helper.timeline([entry], messages);
  helper.timeline([entry], messages);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  const cards = helper.timeline([entry], messages);
  assert.equal(cards.length, 2);
  assert.match(cards[0].html, /已退回修改/);
  assert.match(cards[1].key, /new-review/);
});

function savedAutoReview() {
  const f = selfReviewFixture(), disk = new Map(), messages = nativeTurnMessages();
  f.window.localStorage = { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value) };
  const task = { ...f.entry.task, id: 'task', canReview: true };
  const review = { ...f.entry.trace.approvals[0], artifactVersionId: 'frozen' };
  f.window.SoduWorkAPI = { taskStorageKey: () => 'owner', taskTrace: async () => ({ task, approvals: [review] }) };
  f.ctx._snap = { messages, status: 'failed' };
  f.window.ChatAcceptanceResults.rememberHandoff({ sessionId: f.ctx._sessionId, taskId: task.id,
    approvalId: review.id, artifactVersionId: review.artifactVersionId, mode: 'auto' });
  // A rendered handoff is stored as a result, without the old pending flag.
  f.create().timeline([{ ...f.entry, task, trace: { approvals: [review] } }], messages);
  const entry = { taskId: task.id, passive: true };
  f.ctx._collabTasks = new Map([[task.id, entry]]);
  const helper = f.create();
  const render = () => helper.timeline([entry], messages).map(card => card.html).join('');
  return { ...f, entry, task, review, render, helper };
}

test('active auto drafts and running reviews hide the old operation across sidebar refreshes', async () => {
  const f = savedAutoReview();
  f.ctx._snap.status = 'idle';
  f.ctx._sessionOptions = { taskRef: 'task', approvalId: 'review', acceptanceMode: 'auto', acceptanceExecutionSession: true };
  assert.equal(f.render(), '');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.render(), '');
  f.helper.reset();
  f.ctx._sessionOptions = {};
  f.ctx._snap.status = 'streaming';
  assert.equal(f.render(), '');
  f.ctx._snap.status = 'failed';
  assert.match(f.render(), /data-acceptance-reopen/);
});

test('only a matching native auto result replaces the delivery receipt, including after reopening', async () => {
  for (const decision of ['approve', 'reject']) {
    const f = savedAutoReview();
    f.review.status = decision === 'approve' ? 'approved' : 'rejected';
    f.review.myDecision = { decision, note: 'Personal receipt' };
    f.ctx._snap.status = 'idle';
    const text = decision === 'approve' ? '【验收确认卡】' : '【验收退回卡】';
    const result = { role: 'assistant', taskId: 'task', done: true,
      taskOutputKey: 'acceptance-result:frozen:' + decision, blocks: [{ kind: 'text', text }] };
    f.ctx._snap.messages.push({role:'user', sentAt:40}, result);
    assert.equal(f.render(), '');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.render(), '');
    assert.match(f.helper.html(text, '3:0'), /自动验收审核结果/);
    const older = f.ctx._snap.messages.slice(0, 2);
    const live = f.ctx._snap;
    f.ctx._snap = { messages: live.messages.slice(2), history: { messageStart: 2 } };
    assert.equal(f.helper.timeline([f.entry], older, 0, { messages: older }, true).length, 0,
      'paging back to the delivery must not duplicate the live result');
    f.ctx._snap = live;
    f.helper.reset();
    assert.equal(f.render(), '');
    result.taskId = 'other';
    assert.match(f.render(), /Personal receipt/);
    result.taskId = 'task';
    result.taskOutputKey = 'acceptance-result:other:' + decision;
    assert.match(f.render(), /Personal receipt/);
  }
});

test('review refreshes coalesce and late responses cannot overwrite a newer visit', async () => {
  for (const stale of [null, {status:403}, {status:500}, {status:200}]) {
    const f = savedAutoReview(), reads = [];
    const current = f.window.SoduWorkAPI.taskTrace;
    f.window.SoduWorkAPI.taskTrace = () => new Promise((resolve, reject) => reads.push({resolve, reject}));
    f.render(); f.render();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 1);
    f.helper.reset();
    f.render();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 2);
    reads[1].resolve(await current());
    await new Promise(resolve => setImmediate(resolve));
    assert.match(f.render(), /data-acceptance-reopen/);
    if (stale?.status === 200) reads[0].resolve({task:{id:'task',reviewedAt:42},approvals:[]});
    else if (stale) reads[0].reject(stale);
    else reads[0].resolve(null);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(f.render(), /data-acceptance-reopen/);
  }
});

test('a wrapped access denial retires the stored handoff while transient errors remain retryable', async () => {
  for (const error of [{status:403}, {statusCode:404}, {response:{status:410}}, {status:503}, null, {ok:false}]) {
    const f = savedAutoReview();
    f.window.SoduWorkAPI.taskTrace = async () => {
      if (error?.status === 403 || error?.response) throw error;
      return error;
    };
    f.render();
    await new Promise(resolve => setImmediate(resolve));
    if ([403,404,410].includes(error?.status || error?.statusCode || error?.response?.status))
      assert.equal(f.render(), '', JSON.stringify(error));
    else assert.match(f.render(), /data-review-retry/);
  }
});

test('history and requirement previews restore a pending auto draft only after a fresh trace', async () => {
  for (const preview of [false, true]) {
    const f = savedAutoReview();
    if (preview) {
      f.entry.passive = false;
      f.ctx._snap.localReplica = true;
      f.ctx._snap.execution = { requirementPreview: true };
    }
    assert.match(f.render(), /正在核对审批权限与证据/);
    assert.doesNotMatch(f.render(), /data-acceptance-reopen|Pending/);
    await new Promise(resolve => setImmediate(resolve));
    const html = f.render();
    assert.match(html, /data-acceptance-reopen="task"/);
    assert.match(html, /data-acceptance-reopen-mode="auto"/);
    assert.doesNotMatch(html, /Pending|data-acceptance-result-action/);
  }
});

test('a personal decision replaces a saved draft and remains read-only when reopened offline', async () => {
  const f = savedAutoReview();
  f.review.status = 'approved';
  f.review.myDecision = { decision: 'approve', note: 'Evidence verified' };
  f.task.reviewedAt = 30;
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.render(), /Evidence verified/);
  f.helper.reset();
  f.window.SoduWorkAPI.taskTrace = async () => { throw Error('offline'); };
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  const html = f.render();
  assert.match(html, /Evidence verified/);
  assert.doesNotMatch(html, /data-acceptance-reopen|data-review-retry|Pending/);
});

test('a saved draft stays hidden on historical pages and local replicas without a requirement preview', async () => {
  const f = savedAutoReview();
  let reads = 0;
  f.window.SoduWorkAPI.taskTrace = async () => { reads++; };
  assert.equal(f.helper.timeline([f.entry], f.ctx._snap.messages, 0, f.ctx._snap, true).length, 0);
  f.ctx._snap.localReplica = true;
  assert.equal(f.render(), '');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 0);
});

test('completed, denied and replaced reviews cannot revive a cached draft on the next open', async () => {
  for (const change of ['reviewedAt', 'reviewed_at', 'denied', 'forbidden', 'version', 'other-chat']) {
    const f = savedAutoReview();
    if (change.startsWith('reviewed')) f.task[change] = 30;
    if (change === 'denied') f.task.canReview = false;
    if (change === 'forbidden') f.window.SoduWorkAPI.taskTrace = async () => { throw Object.assign(Error('Denied'), { status: 403 }); };
    if (change === 'version') f.review.artifactVersionId = 'new';
    if (change === 'other-chat') f.review.confirmation = { lockedArtifact: { sourceRef: 'conversation:other' } };
    f.render();
    await new Promise(resolve => setImmediate(resolve));
    const html = f.render();
    assert.doesNotMatch(html, /data-acceptance-reopen|已打开自动验收会话|待验收/, change);
    if (change === 'version') assert.match(html, /Pending/);
    else assert.equal(html, '', change);
    f.helper.reset();
    delete f.entry.trace;
    f.window.SoduWorkAPI.taskTrace = async () => { throw Error('offline'); };
    assert.doesNotMatch(f.render(), /已打开自动验收会话/, change);
    await new Promise(resolve => setImmediate(resolve));
    if (change !== 'version') assert.equal(f.render(), '', change);
  }
});

test('a saved auto draft can reload after a temporary trace error without restoring the original form', async () => {
  const f = savedAutoReview(), events = {};
  const load = f.window.SoduWorkAPI.taskTrace;
  f.window.SoduWorkAPI.taskTrace = async () => { throw Error('offline'); };
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.render(), /data-review-retry="task"/);
  f.helper.bind({ dataset: {}, addEventListener: (name, fn) => { events[name] = fn; } });
  f.window.SoduWorkAPI.taskTrace = load;
  events.click({ target: { closest: selector => selector === '[data-review-retry]' ? { dataset: { reviewRetry: 'task' } } : null } });
  f.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.render(), /data-acceptance-reopen="task"/);
});

test('a cached pending position permits retry on transient failure and disappears on denied access', async () => {
  const f = selfReviewFixture(), helper = f.create(), messages = nativeTurnMessages(), disk = new Map();
  f.window.localStorage = { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value) };
  f.window.SoduWorkAPI = { taskStorageKey: () => 'owner', taskTrace: async () => { throw Error('offline'); } };
  f.ctx._snap = { messages, execution: { requirementPreview:true } };
  helper.timeline([f.entry], messages);
  helper.reset();
  const entry = { taskId: 'task' };
  f.ctx._collabTasks = new Map([['task', entry]]);
  const render = () => helper.timeline([entry], messages);
  assert.match(render()[0].html, /正在核对审批权限与证据/);
  await new Promise(resolve => setImmediate(resolve));
  const offline = render()[0].html;
  assert.match(offline, /data-review-retry="task"/);
  assert.doesNotMatch(offline, /data-tfd-approval-action/);
  const events = {};
  helper.bind({ dataset:{}, addEventListener: (name, fn) => { events[name] = fn; } });
  f.window.SoduWorkAPI.taskTrace = async () => { throw Object.assign(Error('Denied'), { status:403 }); };
  events.click({ target:{ closest: selector => selector === '[data-review-retry]' ? {dataset:{reviewRetry:'task'}} : null } });
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().length, 0);
  helper.reset();
  assert.equal(render().length, 0);
});

test('the same preview revision can acquire a new Hub review after a recorded approval', async () => {
  const runtime = await require('./fixtures/acceptance-analysis-runtime.cjs').create({ cwd: __dirname });
  await runtime.run();
  const f = fixture(), { review } = runtime, helper = f.create();
  const messages = runtime.acc.snapshot().messages;
  f.ctx._snap = { messages, history: { pageRevision:'unchanged' }, execution:{ requirementPreview:true } };
  f.ctx._sessionId = 'review-chat';
  f.ctx._sessionOptions = { taskRef:review.task.id };
  f.ctx._collabEntryStatus = () => 'completed';
  const entry = { taskId:review.task.id }, disk = new Map();
  f.ctx._collabTasks = new Map([[entry.taskId,entry]]);
  f.window.localStorage = { getItem:key => disk.get(key), setItem:(key,value) => disk.set(key,value) };
  const prior = { id:review.approvalId, action:'review', status:'approved', myDecision:{decision:'approve'} };
  let trace = { task:{...review.task, reviewedAt:50}, approvals:[prior] };
  f.window.SoduWorkAPI = { taskStorageKey:() => 'owner', taskTrace:async () => trace };
  f.window.TaskTraceApproval = { html:() => 'Pending' };
  helper.timeline([entry],messages);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(helper.timeline([entry],messages)[0].html, /已确认验收/);
  helper.reset();
  const pending = { id:'next-review', action:'review', status:'pending', artifactVersionId:'next-delivery' };
  trace = { task:{...review.task, reviewedAt:null}, approvals:[prior,pending] };
  helper.timeline([entry],messages);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(entry.trace?.approvals.some(row => row.id === 'next-review'));
  assert.ok(helper.timeline([entry],messages).some(row => row.key.includes('next-review') && row.html.includes('Pending')));
});

test('cold draft restore keeps the review guard scoped to its account and releases it on clear', () => {
  const storage = new Map();
  function open(owner, options = {}) {
    const window = {SoduWorkAPI:{taskStorageKey:()=>owner},localStorage:{
      getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)}};
    const ctx = {_sessionId:'chat',_conversationDrafts:new Map(),_draftStorageKey:'drafts',_sessionOptions:options};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../components/panels/chat-draft-recovery.js'),'utf8'),
      {window,setTimeout,clearTimeout});
    return {ctx,api:window.ChatDraftRecovery.create(ctx)};
  }
  const first = open('owner',{acceptanceExecutionSession:true,acceptanceMode:'auto',taskRef:'task',
    approvalId:'review',acceptanceArtifactVersionId:'fixed'});
  first.api._rememberConversationText('chat','Reviewer edits without the template title');
  first.api._flushConversationDrafts();
  assert.equal(open('other').api._conversationDraftText('chat'),'');
  const restored = open('owner');
  assert.match(restored.api._conversationDraftText('chat'),/Reviewer edits/);
  assert.equal(restored.ctx._conversationDrafts.get('chat').review.version,'fixed');
  restored.api._rememberConversationText('chat','');
  restored.api._rememberConversationText('chat','Ordinary message');
  restored.api._flushConversationDrafts();
  const next = open('owner');
  assert.equal(next.api._conversationDraftText('chat'),'Ordinary message');
  assert.equal(next.ctx._conversationDrafts.get('chat').review,undefined);
});

test('reopen restores only the current account and frozen review from a mixed history', async () => {
  const f = selfReviewFixture(), disk = new Map(), calls = [];
  let owner = 'owner';
  f.window.SoduWorkAPI = { taskStorageKey: () => owner };
  f.window.localStorage = { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value) };
  f.entry.task.id = 'task';
  f.ctx._collabTasks = new Map([['task', f.entry]]);
  const review = f.entry.trace.approvals[0];
  review.artifactVersionId = 'fixed';
  const key = 'owner:review-history:native-chat';
  disk.set(key, JSON.stringify({ handoffs: [null], rows: [null, 2, {}, { taskId: 'task', id: 'review',
    result: { handoff: true, decision: 'auto', artifactVersionId: 'fixed', acceptanceAttachmentIds: [null] } }] }));
  assert.equal(f.create().pendingApprovals(f.entry).length, 1);
  assert.ok(f.window.ChatAcceptanceResults.rememberHandoff({sessionId: 'native-chat', taskId: 'task',
    approvalId: 'review', mode: 'auto', artifactVersionId: 'fixed',
    acceptanceInstruction: 'Check totals', acceptanceAttachmentIds: ['file']}));
  const helper = f.create(), events = {};
  assert.equal(helper.pendingApprovals(f.entry).length, 0);
  f.window.TaskTraceApproval.openAcceptance = async (_, opts) => calls.push(opts);
  helper.bind({ dataset: {}, addEventListener: (name, fn) => { events[name] = fn; } });
  const button = { dataset: { acceptanceReopen: 'task', acceptanceReopenApproval: 'review',
    acceptanceReopenVersion: 'fixed' }, hasAttribute: () => true, isConnected: true };
  const click = () => events.click({ preventDefault() {}, target: { closest: () => button } });
  click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].acceptanceInstruction, 'Check totals');
  assert.deepEqual(Array.from(calls[0].acceptanceAttachmentIds), ['file']);
  assert.equal(calls[0].expectedArtifactVersionId, 'fixed');
  button.dataset.acceptanceReopenVersion = 'stale';
  click();
  assert.equal(calls.length, 1);
  button.dataset.acceptanceReopenVersion = 'fixed';
  owner = 'other';
  click();
  owner = 'owner';
  review.artifactVersionId = 'replacement';
  click();
  review.artifactVersionId = 'fixed';
  review.myDecision = { decision: 'approve' };
  click();
  assert.equal(calls.length, 1);
});

test('a delayed handoff cannot overwrite a recorded Hub decision', () => {
  const f = selfReviewFixture();
  const history = JSON.stringify({ rows: [{ taskId: 'task', id: 'review', result: { decision: 'approve' } }] });
  f.window.SoduWorkAPI = { taskStorageKey: () => 'owner' };
  let writes = 0;
  f.window.localStorage = { getItem: () => history, setItem: () => writes++ };
  assert.equal(f.window.ChatAcceptanceResults.rememberHandoff({ sessionId: 'native-chat',
    taskId: 'task', approvalId: 'review', mode: 'auto', artifactVersionId: 'fixed' }), false);
  assert.equal(writes, 0);
});
