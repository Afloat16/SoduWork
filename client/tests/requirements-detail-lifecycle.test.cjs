'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('./renderer-source.cjs');
const path = require('node:path');
const Requirements = require('../core/requirements.js');
const TaskSync = require('../core/task-sync.js');
const source = fs.readFileSync(path.join(__dirname, '../components/requirements/requirements-detail.js'), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => {resolve = r;}); return {promise, resolve}; };
const task = id => ({id, title: 'Requirement ' + id, status: 'todo', triageStage: 'ready',
  canViewExecution: true, canEditRequirement: false});

test('cached detail is read-only while Hub is delayed and close aborts its request', async () => {
  const pending = deferred(); let signal;
  const f = fixture({ getTask: (_id, options) => { signal = options.signal; return pending.promise; } });
  f.context.AbortController = AbortController;
  f.context.Store = { taskState: 'ready', tasks: [{ ...task('a'), title: '<Cached title>', canEditRequirement: true }] };
  const opening = f.api.open('a');
  const content = f.active().querySelector('.rq-detail-content');
  assert.match(content.innerHTML, /Cached title/);
  assert.doesNotMatch(content.innerHTML, /data-rq-edit|data-rq-execute|data-rq-accept/);
  f.api.close();
  assert.equal(signal.aborted, true);
  pending.resolve(task('a')); await opening;
  assert.equal(f.active(), undefined);
});
function fixture(overrides = {}) {
  const roots = [], calls = [], events = {};
  class Node {
    constructor() { this.children = new Map(); this.appended = []; this.listeners = {}; this.dataset = {}; this.isConnected = true; this.html = ''; this.classList = {toggle() {}}; }
    set innerHTML(value) { this.html = value; this.children.clear(); }
    get innerHTML() { return this.html; }
    querySelector(selector) {
      if (selector === '[data-rq-trace]' && !this.html.includes('data-rq-trace')) return null;
      if (selector === '[data-rq-approval-card]' && !this.children.get('.rq-detail-content')?.html.includes('data-rq-approval-card')) return null;
      if (selector === '[data-rq-extension-error]' && !this.children.has(selector)) return null;
      if (!this.children.has(selector)) this.children.set(selector, new Node());
      return this.children.get(selector);
    }
    querySelectorAll() { return []; }
    replaceChildren(...items) { this.appended = items; }
    append(...items) { this.appended.push(...items); }
    prepend(...items) { this.appended.unshift(...items); }
    addEventListener(type, handler) { this.listeners[type] = handler; }
    setAttribute() {}
    focus() {}
    remove() { this.isConnected = false; }
  }
  const context = {Requirements, TaskSync, crypto: require('node:crypto').webcrypto, document: {activeElement: null, querySelectorAll: () => [],
    createElement: () => new Node(), body: {appendChild: node => roots.push(node)}},
    addEventListener: (name, fn) => {const previous = events[name]; events[name] = event => {previous?.(event); fn(event);};},
    SoduWorkAPI: {getTask: async id => task(id), listAttachments: async () => [], getTaskEvents: async () => [], getTaskComments: async () => [],
      attachmentUrl: file => '/authorized/' + file.id, ...overrides},
    RequirementsBoard: {context: () => ({}), refresh: async () => {}},
    TaskExecutionJourney: {mount: (node, options) => calls.push(['mount', options]),
      unmount: () => calls.push(['unmount'])},
    soduWorkAPI: {downloadAttachment: async file => {calls.push(['download', file]); return {ok: true};}},
    ConversationAttachments: {openTaskAttachment: async file => calls.push(['preview', file])},
    petSay: message => calls.push(['notice', message]), detailId: null,
  };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/task-trace-view.js'), 'utf8'), context);
  Object.assign(context.TaskExecutionJourney, {mount: (node, options) => calls.push(['mount', options]), unmount: () => calls.push(['unmount'])});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/requirements/requirement-fields.js'), 'utf8'), context);
  vm.runInNewContext(source, context);
  const active = () => roots.filter(node => node.isConnected).at(-1);
  const click = (selector, dataset) => active().listeners.click({target: {closest: query =>
    query.split(',').includes(selector) ? {dataset, hasAttribute: name => selector === '[' + name + ']'} : null}});
  return {context, api: context.RequirementsDetail, calls, events, active, roots, click,
    content: () => active().querySelector('.rq-detail-content')};
}

test('notification detail loads pending approvals without requiring the board to have opened', async () => {
 const f=fixture({getTask:async id=>({...task(id),status:'doing',canReview:true})});
 let loaded=false;
 f.context.TaskApprovalInbox={refresh:async()=>{loaded=true;}};
 f.context.RequirementsBoard.context=()=>({approvals:new Map(loaded ? [['a',
  {id:'review-a',taskId:'a',action:'review',status:'pending'}]] : [])});
 f.context.TaskTraceApproval={html:rows=>'current-review:'+rows[0].id,bind(){}};
 await f.api.open('a');
 assert.equal(loaded,true);
 assert.match(f.content().innerHTML,/current-review:review-a/);
});

function companionCards(f) {
  const revealed = [];
  f.context.TaskTraceApproval = {
    html: rows => 'Pending ' + rows[0].id,
    bind(slot, state) {
      slot.scrollIntoView = () => revealed.push(slot);
      const card = slot.querySelector('[data-tfd-approval-id]');
      card.hidden = !state.directApi;
      f.authorize = details => {
        state.opts.onApprovalDetails?.(state.trace.approvals[0].id, details);
        card.hidden = !details?.assignment;
      };
    },
  };
  return revealed;
}

test('companion links reveal only the current authorized review, once the hidden card is ready', async () => {
  const approvals = deferred();
  const f = fixture({ getTask: async id => ({ ...task(id), status: 'doing', canReview: true }) });
  f.context.TaskApprovalInbox = { refresh: () => approvals.promise };
  f.context.RequirementsBoard.context = () => ({
    approvals: new Map([['a', { id: 'review-a', action: 'review', status: 'pending' }]]),
  });
  const revealed = companionCards(f);
  const opening = f.api.open('a', { focusApproval: true });
  await new Promise(setImmediate);
  assert.equal(revealed.length, 0);
  approvals.resolve();
  await opening;
  assert.equal(revealed.length, 0);
  f.authorize({ assignment: {} });
  await Promise.resolve();
  assert.deepEqual(revealed, [f.active().querySelector('[data-rq-approval-card]')]);
  await f.api.refresh('a');
  await f.api.open('a');
  f.authorize({ assignment: {} });
  await f.api.open('a', { focusApproval: true });
  f.authorize(null);
  await f.api.open('a', { focusApproval: true });
  const late = f.authorize;
  await f.api.open('already-resolved', { focusApproval: true });
  late({ assignment: {} });
  assert.doesNotMatch(f.content().innerHTML, /data-rq-approval-card|rqLoadRetry/);
  f.context.TaskApprovalInbox.refresh = async () => { throw Error('offline'); };
  await f.api.open('a', { focusApproval: true });
  f.authorize({ assignment: {} });
  await Promise.resolve();
  assert.match(f.active().querySelector('[data-rq-error]').textContent, /验收状态暂时无法读取/);
  assert.equal(revealed.length, 1);
});

test('a task refresh transfers companion navigation only to the same pending review', async () => {
  const target = { focusApproval: true, reviewRequestId: 'gate', reviewArtifactId: 'v1' };
  const row = { ...task('a'), status: 'doing', canReview: true, reviewRequestId: 'gate', reviewArtifactId: 'v1' };
  const approval = { id: 'gate', action: 'review', artifactVersionId: 'v1' };
  const f = fixture({ getTask: async () => ({ ...row }) });
  f.context.RequirementsBoard.context = () => ({ approvals: new Map([['a', approval]]) });
  const revealed = companionCards(f);
  const allowed = { assignment: {}, artifactVersionId: 'v1' };
  await f.api.open('a', target);
  const first = f.authorize;
  await f.api.refresh('a');
  first(null);
  first(allowed);
  await Promise.resolve();
  assert.equal(revealed.length, 0, 'the superseded response neither scrolls nor cancels the current card');
  f.authorize(allowed);
  await Promise.resolve();
  assert.equal(revealed.length, 1);
  await f.api.refresh('a');
  f.authorize(allowed);
  await Promise.resolve();
  assert.equal(revealed.length, 1, 'a later refresh preserves the reading position');

  for (const change of [{ reviewRequestId: 'other' }, { reviewArtifactId: 'v2' }, { canReview: false }]) {
    await f.api.open('a', target);
    Object.assign(row, change);
    await f.api.refresh('a');
    f.authorize(allowed);
    Object.assign(row, { reviewRequestId: 'gate', reviewArtifactId: 'v1', canReview: true });
    await f.api.refresh('a');
    f.authorize(allowed);
    await Promise.resolve();
    assert.equal(revealed.length, 1, 'a changed target cancels the original click');
  }
  for (const details of [null, { ...allowed, myDecision: 'approved' }, { ...allowed, artifactVersionId: 'v2' }]) {
    await f.api.open('a', target);
    f.authorize(details);
    await f.api.refresh('a');
    f.authorize(allowed);
    await Promise.resolve();
    assert.equal(revealed.length, 1, 'denied, decided or superseded assignments cancel navigation');
  }
  await f.api.open('a', { ...target, reviewRequestId: 'previous' });
  f.authorize(allowed);
  await f.api.open('a', { ...target, reviewArtifactId: 'v0' });
  f.authorize(allowed);
  await f.api.open('a', { focusApproval: true, reviewRequestId: 'direct:a' });
  f.authorize(allowed);
  await Promise.resolve();
  assert.equal(revealed.length, 1, 'a stale companion link must not scroll to a different review');
});

test('a late inbox record reveals only the requested review after verifying assignment', async () => {
  const row = { ...task('a'), status: 'done', requirementStage: 'reviewing', canReview: true,
    reviewRequestId: 'gate', reviewArtifactId: 'v1' };
  const f = fixture({ getTask: async () => ({ ...row }) });
  const approvals = new Map();
  f.context.RequirementsBoard.context = () => ({ approvals });
  const revealed = companionCards(f);
  for (const id of ['obsolete', 'gate']) {
    approvals.clear();
    await f.api.open('a', { focusApproval: true, reviewRequestId: 'gate', reviewArtifactId: 'v1' });
    assert.doesNotMatch(f.content().innerHTML, /data-rq-approval-card/, 'do not offer direct acceptance while waiting for the inbox');
    approvals.set('a', { id, action: 'review', artifactVersionId: 'v1' });
    f.events['soduwork-approvals-changed']();
    await new Promise(setImmediate);
    assert.equal(revealed.length, 0);
    f.authorize({ assignment: {}, artifactVersionId: 'v1' });
    await Promise.resolve();
    assert.equal(revealed.length, id === 'gate' ? 1 : 0);
  }
});

test('companion navigation reveals a creator-direct review without waiting for a Hub approval', async () => {
  const f = fixture({ getTask: async id => ({ ...task(id), status: 'done', canReview: true, requirementStage: 'delivered' }) });
  const revealed = companionCards(f);
  await f.api.open('a', { focusApproval: true, reviewRequestId: 'direct:a' });
  assert.equal(revealed.length, 1);
  await f.api.open('a', { focusApproval: true, reviewRequestId: 'prior-formal-review' });
  assert.equal(revealed.length, 1, 'a formal review shortcut cannot fall through to creator-direct review');
});

test('closing a notification drawer while approvals load prevents late resurrection', async () => {
 const f=fixture(), pending=deferred();
 f.context.TaskApprovalInbox={refresh:()=>pending.promise};
 const opening=f.api.open('a');
 f.api.close(true);
 pending.resolve();await opening;
 assert.equal(f.active(),undefined);
});

test('notification approval read failure remains visible alongside requirement facts', async () => {
 const f=fixture();
 f.context.TaskApprovalInbox={refresh:async()=>{throw Error('offline');}};
 await f.api.open('a');
 assert.match(f.content().innerHTML,/Requirement a/);
 assert.match(f.active().querySelector('[data-rq-error]').textContent,/验收状态暂时无法读取/);
});

test('the existing task-update bridge refreshes a notification drawer without changing its approval id', async () => {
 let value={...task('a'),status:'doing'};
 const f=fixture({getTask:async()=>value});
 await f.api.open('a');
 value={...value,workRouting:{executionSubmissionMode:'manual',conversationTurn:{state:'completed'}}};
 f.context.document.querySelector=()=>f.active();
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../components/panels/panels-detail.js'),'utf8'),f.context);
 await f.context.refreshOpenDetail('a');
 assert.match(f.content().innerHTML,/待提交验收/);
});

test('acceptance summary export uses the displayed requirement version and reports native results beside its action', async () => {
  const f = fixture({ getTask: async id => ({ ...task(id), requirementVersion: 4 }) });
  const pending = deferred(), calls = [];
  f.context.soduWorkAPI.exportAcceptanceSummary = input => { calls.push(input); return pending.promise; };
  await f.api.open('export-task');
  assert.match(f.content().innerHTML, /data-rq-export-summary/);
  f.click('[data-rq-export-summary]'); f.click('[data-rq-export-summary]');
  assert.equal(calls.length, 1); assert.equal(calls[0].taskId, 'export-task'); assert.equal(calls[0].requirementVersion, 4);
  assert.equal(f.active().querySelector('[data-rq-export-summary]').disabled, true);
  pending.resolve({ ok: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.active().querySelector('[data-rq-export-status]').textContent, '验收摘要已保存');
  assert.equal(f.active().querySelector('[data-rq-export-summary]').disabled, false);
});

test('acceptance summary cannot be exported from a requirement-only view', async () => {
  const f = fixture({ getTask: async id => ({ ...task(id), canViewExecution: false }) });
  f.context.soduWorkAPI.exportAcceptanceSummary = () => { throw Error('must not export'); };
  await f.api.open('restricted');
  assert.doesNotMatch(f.content().innerHTML, /data-rq-export-summary/);
  f.click('[data-rq-export-summary]');
});

test('an assigned review-only reader sees the pending approval without requesting execution materials', async () => {
  let materialReads = 0;
  const f = fixture({getTask:async id=>({...task(id),status:'doing',requirementStage:'reviewing',canViewExecution:false,canReview:true}),
    listAttachments:async()=>{materialReads++;return [];}});
  f.context.RequirementsBoard.context=()=>({approvals:new Map([['restricted',{id:'gate',action:'review',status:'pending'}]])});
  f.context.TaskTraceApproval={html:rows=>'Assigned approval '+rows[0].id, bind(){}};
  await f.api.open('restricted');
  assert.match(f.content().innerHTML, /Assigned approval gate/);
  assert.doesNotMatch(f.content().innerHTML, /rq-detail-materials|data-rq-execution|data-rq-export-summary/);
  assert.equal(materialReads, 0);
});

test('summary export pins the visible approval and suppresses receipts after a same-task version refresh', async () => {
  let version = 4;
  const f = fixture({ getTask: async id => ({ ...task(id), requirementVersion: version }) });
  const pending = deferred(); let sent;
  f.context.RequirementsBoard.context = () => ({ approvals: new Map([['export-task',
    { id: 'review', taskId: 'export-task', action: 'review', status: 'pending', artifactVersionId: 'fixed-artifact' }]]) });
  f.context.soduWorkAPI.exportAcceptanceSummary = input => { sent = input; return pending.promise; };
  await f.api.open('export-task'); f.click('[data-rq-export-summary]');
  assert.equal(sent.requirementVersion, 4);
  assert.equal(sent.artifactVersionId, 'fixed-artifact');
  version = 5; await f.api.refresh('export-task');
  pending.resolve({ ok: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.active().querySelector('[data-rq-export-status]').textContent, '');
  assert.equal(f.active().querySelector('[data-rq-export-summary]').disabled, false);
});

test('canceled, failed and stale exports preserve the current detail and permit retry', async () => {
  const f = fixture();
  await f.api.open('first');
  f.context.soduWorkAPI.exportAcceptanceSummary = async () => ({ ok: false, reason: 'Version changed' });
  f.click('[data-rq-export-summary]'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.active().querySelector('[data-rq-export-status]').textContent, 'Version changed');
  f.context.soduWorkAPI.exportAcceptanceSummary = async () => ({ ok: false, canceled: true });
  f.click('[data-rq-export-summary]'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.active().querySelector('[data-rq-export-status]').textContent, '');
  const pending = deferred(); f.context.soduWorkAPI.exportAcceptanceSummary = () => pending.promise;
  f.click('[data-rq-export-summary]'); await f.api.open('second');
  const current = f.active().querySelector('[data-rq-export-status]'); current.textContent = 'current';
  pending.resolve({ ok: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(current.textContent, 'current');
});

test('intake details offer preparation instead of execution and show the real delivery state', async () => {
  const f = fixture({getTask: async id => ({...task(id),triageStage:'intake',canEditRequirement:true})});
  await f.api.open('intake');
  const footer = f.active().querySelector('.rq-detail-footer').innerHTML;
  assert.match(footer, /data-rq-ready/);
  assert.doesNotMatch(footer, /data-rq-chat|data-rq-assign/);
  assert.match(f.content().innerHTML, /尚未开始/);
  assert.doesNotMatch(f.content().innerHTML, /rq-delivery-state is-active/);
});

test('delivery badge follows execution evidence even before the task stage catches up', async () => {
  const cases = [
    [{ai:{state:'running'}}, '处理中'],
    [{ai:{state:'dispatching'}}, '处理中'],
    [{ai:{state:'failed'}}, '执行异常'],
    [{maintenanceBlocked:true}, '处理中'],
    [{workRouting:{conversationTurn:{state:'queued'}}}, '处理中'],
    [{requirementStage:'reviewing',ai:{state:'running'}}, '待验收'],
    [{archivedAt:1,ai:{state:'running'}}, '已归档'],
    [{}, '尚未开始'],
  ];
  for (const [fields, expected] of cases) {
    const f = fixture({getTask:async id => ({...task(id),...fields})});
    await f.api.open('state');
    const badge = f.content().innerHTML.match(/class="rq-delivery-state ([^"]+)"[^>]*>([^<]+)</);
    assert.ok(badge, JSON.stringify(fields));
    assert.equal(badge[2], expected, JSON.stringify(fields));
    if (expected === '尚未开始' || expected === '已归档') assert.equal(badge[1], 'is-idle');
  }
});

test('only the latest requirement response can populate the single drawer', async () => {
  const a = deferred(), b = deferred();
  const f = fixture({getTask: id => id === 'a' ? a.promise : b.promise});
  const first = f.api.open('a'), second = f.api.open('b');
  b.resolve(task('b')); await second;
  a.resolve(task('a')); await first;
  assert.equal(f.roots.filter(node => node.isConnected).length, 1);
  assert.equal(f.content().dataset.taskId, 'b');
  assert.match(f.content().innerHTML, /Requirement b/);
  assert.doesNotMatch(f.content().innerHTML, /Requirement a/);
});

test('live refresh preserves the drawer and scroll while updating lifecycle actions', async () => {
  let value = {...task('live'), canEditRequirement:true};
  const f = fixture({getTask:async()=>({...value})});
  await f.api.open('live');
  const drawer = f.active(), content = f.content(); content.scrollTop = 240;
  value = {...value,status:'done',canEditRequirement:false,myRoles:['assignee']};
  await f.api.refresh('live');
  assert.equal(f.active(), drawer);
  assert.equal(f.content().scrollTop, 240);
  assert.match(f.content().innerHTML,/待验收/);
  assert.doesNotMatch(drawer.querySelector('.rq-detail-footer').innerHTML,/data-rq-edit|data-rq-chat/);
});

test('late live refresh cannot overwrite another drawer or a newer response', async () => {
  const stale = deferred(); let reads = 0;
  const f = fixture({getTask:async id => ++reads === 2 ? stale.promise : {...task(id), title:'Latest ' + id}});
  await f.api.open('a'); const update = f.api.refresh('a');
  const latest = f.api.refresh('a');
  stale.resolve({...task('a'),title:'Stale'}); await Promise.all([update, latest]);
  assert.match(f.content().innerHTML,/Latest a/); assert.doesNotMatch(f.content().innerHTML,/Stale/);
  const late = deferred(); f.context.SoduWorkAPI.getTask = id => id === 'a' ? late.promise : Promise.resolve(task(id));
  const pending = f.api.refresh('a'); await f.api.open('b'); late.resolve(task('a')); await pending;
  assert.match(f.content().innerHTML,/Requirement b/);
});

test('execution starting during editing keeps the draft and blocks writes', async () => {
  let value = {...task('draft'),canEditRequirement:true}; const writes = [];
  const f = fixture({getTask:async()=>({...value}),patchTask:async(...args)=>writes.push(args)});
  await f.api.open('draft'); const form = editForm(f,'draft',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value = 'Keep my draft';
  const button = {disabled:false}; f.active().querySelectorAll = () => [button];
  value = {...value,status:'doing',canEditRequirement:false,requirementEditBlockReason:'需求已开始执行'};
  await f.api.refresh('draft');
  assert.equal(form.elements.note.value,'Keep my draft'); assert.equal(button.disabled,true);
  assert.match(f.active().querySelector('[data-rq-error]').textContent,/已开始执行/);
  assert.match(f.active().querySelector('[data-rq-header-meta]').textContent,/进行中/);
  assert.equal(f.active().querySelector('[form="rqEditForm"][type="submit"]').textContent,'不可编辑');
  f.active().listeners.submit({preventDefault(){},target:form}); await new Promise(setImmediate);
  assert.equal(writes.length,0);
  f.click('[data-rq-edit-cancel]'); assert.equal(f.active().querySelector('[data-rq-confirm]').hidden,false);
});

test('locked definitions retain separately authorized review and material operations', async () => {
  const f = fixture({getTask:async id=>({...task(id),status:'doing',canEditRequirement:false,
    canSubmitReview:true,canManageRequirementMaterials:true}),submitTaskReview:async()=>({ok:true})});
  await f.api.open('manual');
  assert.match(f.active().querySelector('.rq-detail-footer').innerHTML,/data-rq-submit-review>提交验收/);
  assert.doesNotMatch(f.content().innerHTML,/data-rq-submit-review/);
  assert.match(f.content().innerHTML,/data-rq-add-files/);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML,/data-rq-edit/);
  f.click('[data-rq-submit-review]'); await new Promise(setImmediate);
  assert.ok(f.calls.some(row=>row[0]==='notice' && /已提交验收/.test(row[1])));
});

test('approved office work closes only the version offered by the Hub, without dispatch or review', async () => {
  const response = deferred(), requested = [];
  const f = fixture({
    getTask: async id => ({...task(id), status: 'doing', reviewedAt: 100, projectId: 'office',
      canContinueExecution: true, canSubmitReview: true, reviewedOfficeArtifactId: 'frozen-v1',
      workRouting: {outputContract: {kind: 'office-artifact'}}}),
    completeReviewedTask: (...args) => { requested.push(args); return response.promise; },
  });
  await f.api.open('article');
  assert.match(f.content().innerHTML, /已验收 · 待办结/);
  const footer = f.active().querySelector('.rq-detail-footer').innerHTML;
  assert.match(footer, /data-rq-complete-reviewed="frozen-v1">办结需求/);
  assert.match(footer, /data-rq-chat/);
  assert.doesNotMatch(footer, /data-rq-submit-review/);
  assert.deepEqual(requested, []);
  f.click('[data-rq-complete-reviewed]', {rqCompleteReviewed:'older'});
  await new Promise(setImmediate);
  assert.deepEqual(requested, []);
  f.click('[data-rq-complete-reviewed]', {rqCompleteReviewed:'frozen-v1'});
  f.click('[data-rq-complete-reviewed]', {rqCompleteReviewed:'frozen-v1'});
  assert.deepEqual(requested, [['article', 'frozen-v1']]);
  response.resolve({ id: 'article', status: 'done' });
  await new Promise(setImmediate);
  assert.equal(f.active(), undefined);
  assert.ok(f.calls.some(row => row[0] === 'notice' && row[1] === '需求已办结'));
});

test('a rejected office completion stays open, and refreshed authority removes the action', async () => {
  let id = 'v1';
  const f = fixture({
    getTask: async key => ({...task(key), status: 'doing', reviewedAt: 100,
      canContinueExecution: true, reviewedOfficeArtifactId: id}),
    completeReviewedTask: async () => { id = ''; throw Object.assign(Error('stale'), { status: 409 }); },
  });
  await f.api.open('article');
  f.click('[data-rq-complete-reviewed]', {rqCompleteReviewed:'v1'});
  await new Promise(setImmediate);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-complete-reviewed/);
  assert.ok(!f.calls.some(row => row[0] === 'notice'));
  assert.equal(f.active().querySelector('[data-rq-error]').textContent, 'stale');
  const listRow = {status:'doing', reviewedAt:100, canSubmitReview:true, workRouting:{
    outputContract:{kind:'office-artifact'}, conversationTurn:{executor:'native',state:'completed'}}};
  assert.equal(Requirements.canSubmitReview(listRow), false);
  assert.equal(Requirements.canCompleteReviewed(listRow), false);
  assert.equal(Requirements.canSubmitReview({...listRow, actualEnd:100}), true);
  assert.equal(Requirements.canSubmitReview({...listRow, reviewSubmission:{ok:true}}), true);
  const manual = {...listRow, workRouting:{...listRow.workRouting, executionSubmissionMode:'manual'}};
  assert.equal(Requirements.canSubmitReview(manual), true);
  const nextTurn = fixture({getTask: async key => ({...task(key), ...manual, reviewSubmission:{ok:true, candidates:[]}})});
  await nextTurn.api.open('follow-up');
  assert.match(nextTurn.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-submit-review/);
  const ready = {status:'doing', reviewedAt:100, reviewedOfficeArtifactId:'v1', canContinueExecution:true};
  for (const change of [{readOnly:true}, {canContinueExecution:false}, {archivedAt:123}, {status:'done'},
    {maintenanceBlocked:true}, {workRouting:{reworkPending:{}}}, {canViewExecution:false}, {ai:{state:'running'}}])
    assert.equal(Requirements.canCompleteReviewed({...ready, ...change}), false);
});

test('no-delivery work exposes manual submission in More even with a stale auto mode', async () => {
  const f = fixture({getTask: async id => ({...task(id), status: 'doing',
    canSubmitReview: true, workRouting: {executionSubmissionMode: 'auto'},
  }), submitTaskReview: async () => ({ok: true})});
  await f.api.open('manual-no-output');
  assert.match(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-submit-review>提交验收/);
});

test('a completed manual turn shows waiting for submission rather than processing', async () => {
  const f = fixture({getTask: async id => ({...task(id), status:'doing', requirementStage:'delivering',
    canSubmitReview:true, workRouting:{executionSubmissionMode:'manual', conversationTurn:{state:'completed'}},
  })});
  await f.api.open('manual-completed');
  assert.match(f.content().innerHTML, /待提交验收/);
});

test('a stopped or failed native turn shows the terminal receipt and links the executor to the local chat', async () => {
  for (const [state, issue, label] of [
    ['cancelled', undefined, '已停止'],
    ['cancelled', {code:'capture_pending', reason:'Obsolete sync hint'}, '已停止'],
    ['failed', undefined, '执行失败'],
    ['failed', {code:'capture_failed', reason:'Inspect the file'}, '交付受阻'],
  ]) {
    const value = {...task('interrupted'), status:'doing', ownerClientId:'local', canContinueExecution:true,
      workRouting:{conversationTurn:{executor:'native',state,deliveryIssue:issue}}};
    const f = fixture({getTask:async()=>value,clientId:'local'});
    const opened = [];
    f.context.openTaskConversation = (...args) => opened.push(args);
    await f.api.open(value.id);
    const html = f.content().innerHTML;
    assert.match(html, new RegExp('rq-delivery-state is-stalled">' + label));
    assert.match(html, /rq-delivery-actions"><button type="button" data-rq-chat>/);
    assert.doesNotMatch(html, /data-rq-approval-card|Obsolete sync hint/);
    assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-chat/);
    f.click('[data-rq-chat]'); await new Promise(setImmediate);
    assert.equal(opened[0][0], value.id);
    assert.equal(opened[0][2].source, 'requirement');
    assert.equal(opened[0][2].navigation, true);
  }
});

test('an interrupted turn cannot replace a later review or expose another device’s recovery link', async () => {
  const value = {...task('shared'), status:'doing', ownerClientId:'owner', canContinueExecution:true,
    workRouting:{conversationTurn:{executor:'native',state:'cancelled'}}};
  const f = fixture({getTask:async()=>value,clientId:'other'});
  await f.api.open(value.id);
  assert.match(f.content().innerHTML, /rq-delivery-state is-stalled">已停止/);
  assert.doesNotMatch(f.content().innerHTML, /data-rq-chat|data-rq-approval-card/);
  value.requirementStage = 'reviewing'; await f.api.refresh(value.id);
  assert.match(f.content().innerHTML, /rq-delivery-state is-ready">待验收/);
  assert.doesNotMatch(f.content().innerHTML, /rq-delivery-state is-stalled/);
  delete value.requirementStage;
  value.workRouting.conversationTurn = {executor:'native',state:'running'};
  await f.api.refresh(value.id);
  assert.match(f.content().innerHTML, /rq-delivery-state is-active">处理中/);
});

test('completed delivery shows submission, synchronization or blocked state to every execution viewer', async () => {
  for (const [mode, issue, expected] of [
    ['manual', undefined, '待提交验收'],
    ['auto', undefined, '交付待处理'],
    ['auto', {code:'sync_pending',reason:'Waiting for server receipt'}, '成果待同步'],
    ['auto', {code:'invalid_primary',reason:'Primary file failed validation <unsafe>'}, '交付受阻'],
  ]) {
    const value = {...task('delivery'), status:'doing', canSubmitReview:false,
      workRouting:{executionSubmissionMode:mode,conversationTurn:{state:'completed',deliveryIssue:issue}}};
    const f = fixture({getTask:async()=>value});
    await f.api.open('delivery');
    assert.match(f.content().innerHTML, new RegExp('rq-delivery-state [^" ]+">' + expected));
    assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-submit-review/);
    if (issue) {
      assert.match(f.content().innerHTML, new RegExp(issue.reason.replace('<unsafe>', '&lt;unsafe&gt;')));
      assert.equal(Requirements.blocked(value), issue.code !== 'sync_pending');
    }
    assert.equal(Requirements.nextStep(value).text, Requirements.deliveryProgress(value)?.guidance || issue?.reason || expected);
    value.requirementStage = 'reviewing';
    await f.api.refresh('delivery');
    assert.match(f.content().innerHTML, /rq-delivery-state is-ready">待验收/);
  }
});

test('unavailable creator blocks acceptance visibly without granting another viewer review', async () => {
  const value = {...task('review'), status:'doing', requirementStage:'reviewing', canReview:false,
    workRouting:{conversationTurn:{state:'completed', deliveryIssue:{code:'review_unassigned',reason:'Restore the creator account to continue acceptance'}}}};
  const f = fixture({getTask:async()=>value});
  await f.api.open('review');
  assert.match(f.content().innerHTML, /rq-delivery-state is-stalled">验收受阻/);
  assert.match(f.content().innerHTML, /Restore the creator account/);
  assert.match(f.content().innerHTML, /role="status">请恢复需求创建人账号后重试验收/);
  assert.equal(Requirements.blocked(value), true);
  assert.doesNotMatch(f.content().innerHTML, /data-rq-approval-card/);
});

test('an existing review takes precedence over a completed manual receipt before stage refresh', async () => {
  const value = {...task('review'), status:'doing', canSubmitReview:false, canReview:false,
    workRouting:{executionSubmissionMode:'manual', conversationTurn:{state:'completed'}}};
  const f = fixture({getTask:async()=>value});
  f.context.RequirementsBoard.context = () => ({approvals:new Map([['review',
    {id:'pending',action:'review',status:'pending',taskId:'review'}]])});
  await f.api.open('review');
  assert.match(f.content().innerHTML, /rq-delivery-state is-ready">待验收/);
  assert.doesNotMatch(f.content().innerHTML, /待提交验收/);
});

test('contract kind without deliverables still exposes manual completion', async () => {
  const f = fixture({getTask: async id => ({...task(id), status: 'doing',
    canSubmitReview: true,
    workRouting: {executionSubmissionMode: 'auto', outputContract: {kind: 'office-artifact'}},
  }), submitTaskReview: async () => ({ok: true})});
  await f.api.open('kind-only-contract');
  assert.match(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-submit-review>提交验收/);
});

function submitReviewClick(f, button = {disabled: false, isConnected: true}) {
  f.active().listeners.click({target: {closest: selector =>
    selector.split(',').includes('[data-rq-submit-review]') ? button : null}});
  return button;
}

test('review preflight names the recipient and blocks submission until Hub finds one', async () => {
  let submits = 0;
  const row = {...task('unassigned'), status:'doing', canSubmitReview:true,
    reviewSubmission:{ok:false, candidates:[], reason:'创建人 <Ada> 已停用，请联系管理员。', canAssign:false}};
  const f = fixture({getTask:async()=>row, submitTaskReview:async()=>{submits++; return {ok:true};}});
  await f.api.open(row.id);
  assert.match(f.content().innerHTML, /创建人 &lt;Ada&gt; 已停用/);
  assert.doesNotMatch(f.content().innerHTML, /data-rq-review-picker/);
  assert.match(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-submit-review[^>]*disabled/);
  submitReviewClick(f);
  await new Promise(setImmediate);
  assert.equal(submits, 0);
  row.reviewSubmission = {ok:true, candidates:[{userId:'bob', userName:'<Bob>'}], reason:'', canAssign:true};
  await f.api.refresh(row.id);
  assert.match(f.content().innerHTML, /&lt;Bob&gt;/);
  assert.match(f.content().innerHTML, /data-rq-review-picker/);
  submitReviewClick(f);
  await new Promise(setImmediate);
  assert.equal(submits, 1);
});

for (const already of [false, true]) test(`manual review ${already ? 'retry receipt' : 'success'} closes its drawer before board refresh`, async () => {
  const receipt = deferred(), refreshed = deferred(), submissions = [], reads = [];
  const f = fixture({getTask: async id => { reads.push(id); return {...task(id), status: 'doing', canSubmitReview: true}; },
    submitTaskReview: (...args) => { submissions.push(args); return receipt.promise; }});
  let refreshes = 0;
  f.context.RequirementsBoard.refresh = () => { refreshes++; return refreshed.promise; };
  await f.api.open('submitted');
  const button = submitReviewClick(f);
  submitReviewClick(f, button);
  await new Promise(setImmediate);
  assert.equal(button.disabled, true);
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].slice(0, 3), ['submitted', '', task('submitted').requirementVersion]);
  assert.equal(submissions[0][3](), true);
  receipt.resolve({ok: true, already});
  await new Promise(setImmediate);
  assert.equal(submissions[0][3](), false);
  assert.equal(f.active(), undefined, 'the successful receipt closes the submitted requirement immediately');
  assert.equal(refreshes, 1);
  assert.ok(f.calls.some(row => row[0] === 'notice' && (already ? /已经在待验收/ : /已提交验收/).test(row[1])));
  await f.api.open('next');
  const next = f.active();
  refreshed.resolve();
  await new Promise(setImmediate);
  assert.equal(f.active(), next, 'a late board refresh must not reopen or replace another requirement');
  assert.deepEqual(reads, ['submitted', 'next']);
});

test('board refresh failure cannot turn accepted manual submission into a retryable failure', async () => {
  const f = fixture({getTask: async id => ({...task(id), status: 'doing', canSubmitReview: true}),
    submitTaskReview: async () => ({ok: true})});
  f.context.RequirementsBoard.refresh = async () => { throw new Error('List unavailable'); };
  await f.api.open('accepted');
  submitReviewClick(f);
  await new Promise(setImmediate);
  assert.equal(f.active(), undefined);
  assert.ok(f.calls.some(row => row[0] === 'notice' && /已提交验收/.test(row[1])));
});

for (const changed of ['close', 'requirement', 'identity']) test(`a stale manual review receipt cannot affect the drawer after ${changed}`, async () => {
  const receipt = deferred(); let refreshes = 0;
  const f = fixture({getTask: async id => ({...task(id), status: 'doing', canSubmitReview: true}),
    submitTaskReview: () => receipt.promise});
  f.context.RequirementsBoard.refresh = async () => { refreshes++; };
  await f.api.open('submitted');
  submitReviewClick(f);
  await new Promise(setImmediate);
  if (changed === 'close') f.api.close(true);
  else if (changed === 'identity') f.events['soduwork-data-scope-changed']();
  else await f.api.open('next');
  const current = f.active();
  receipt.resolve({ok: true});
  await new Promise(setImmediate);
  assert.equal(f.active(), current);
  assert.equal(refreshes, 0);
  assert.equal(f.calls.filter(row => row[0] === 'notice').length, 0);
});

for (const failure of ['asynchronous', 'synchronous', 'business']) test(`manual review ${failure} failure retains details and permits one retry`, async () => {
  let attempts = 0;
  const f = fixture({getTask: async id => ({...task(id), status: 'doing', canSubmitReview: true}),
    submitTaskReview: () => {
      if (++attempts > 1) return Promise.resolve({ok: true});
      const error = new Error('Submission unavailable');
      if (failure === 'synchronous') throw error;
      if (failure === 'business') return {ok: false, reason: error.message};
      return Promise.reject(error);
    }});
  await f.api.open('retry');
  const drawer = f.active(), content = f.content().innerHTML, button = {disabled: false, isConnected: true};
  assert.doesNotThrow(() => submitReviewClick(f, button));
  await new Promise(setImmediate);
  assert.equal(f.active(), drawer);
  assert.equal(f.content().innerHTML, content);
  assert.equal(button.disabled, false);
  assert.match(drawer.querySelector('[data-rq-error]').textContent, /Submission unavailable/);
  submitReviewClick(f, button);
  submitReviewClick(f, button);
  await new Promise(setImmediate);
  assert.equal(attempts, 2);
  assert.equal(f.active(), undefined);
});

test('live updates do not replace the optimistic version of an open editing draft', async () => {
  let value = {...task('versioned'),canEditRequirement:true,requirementVersion:3}; const writes = [];
  const f = fixture({getTask:async()=>({...value}),patchTask:async(_id,patch)=>{writes.push(patch); return {};}});
  await f.api.open('versioned'); const form = editForm(f,'versioned',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value = 'My change';
  value = {...value,requirementVersion:4,note:'Concurrent edit'};
  await f.api.refresh('versioned');
  f.active().listeners.submit({preventDefault(){},target:form}); await new Promise(setImmediate);
  assert.equal(writes.length,1); assert.equal(writes[0].requirementVersion,3);
});

test('a rejected save cannot unlock a draft after execution starts during the request', async () => {
  let value = {...task('race'),canEditRequirement:true}; let rejectPatch;
  const pending = new Promise((_resolve,reject)=>{rejectPatch=reject;});
  const f = fixture({getTask:async()=>({...value}),patchTask:()=>pending});
  await f.api.open('race'); const form = editForm(f,'race',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value = 'Draft';
  const save = {disabled:false,hasAttribute:()=>false}; f.active().querySelectorAll = () => [save];
  f.active().listeners.submit({preventDefault(){},target:form});
  value = {...value,status:'doing',canEditRequirement:false}; await f.api.refresh('race');
  rejectPatch(Object.assign(new Error('需求已进入执行'),{status:409})); await new Promise(setImmediate);
  assert.equal(save.disabled,true); assert.equal(form.elements.note.value,'Draft');
});

test('a task update during material upload is presented when the upload settles', async () => {
  let value = {...task('upload'),canEditRequirement:true,canManageRequirementMaterials:true};
  const upload = deferred();
  const f = fixture({getTask:async()=>({...value}),uploadAttachment:()=>upload.promise});
  await f.api.open('upload');
  f.active().listeners.change({target:{id:'rqFileInput',files:[{name:'evidence.md'}],value:'file'}});
  value = {...value,status:'doing',canEditRequirement:false}; await f.api.refresh('upload');
  upload.resolve({ok:true}); await new Promise(setImmediate); await new Promise(setImmediate);
  assert.match(f.active().querySelector('[data-rq-header-meta]').textContent,/进行中/);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML,/data-rq-edit/);
  assert.match(f.content().innerHTML,/data-rq-add-files/);
});

test('详情验收卡传入任务标识，并向验收人展示独立会话入口', async () => {
  const f = fixture({getTask: async id => ({...task(id), status: 'done', createdBy: 'me'})});
  f.context.__teamCap = {meId: 'me'};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/task-trace-approval.js'), 'utf8'), f.context);
  await f.api.open('review-task');
  assert.match(f.content().innerHTML, /data-tfd-acceptance-mode/);
  assert.match(f.content().innerHTML, /data-tfd-acceptance-session/);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-acceptance/);
});

test('creator-direct acceptance uses the Hub capability when local team state is late', async () => {
  const f = fixture({getTask: async id => ({...task(id), status: 'done', createdBy: 'me', canReview: true})});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/task-trace-approval.js'), 'utf8'), f.context);
  await f.api.open('review-capability');
  assert.match(f.content().innerHTML, /data-tfd-acceptance-mode/);
});

test('a pending review on a doing task restores both acceptance modes only for its reviewer', async () => {
  for (const canReview of [true,false]) {
    const f = fixture({getTask:async id=>({...task(id),status:'doing',requirementStage:'reviewing',canReview})});
    f.context.RequirementsBoard.context = ()=>({approvals:new Map([['pending-review',{
      id:'review-ticket',taskId:'pending-review',action:'review',status:'pending',
    }]])});
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../components/panels/task-trace-approval.js'),'utf8'),f.context);
    await f.api.open('pending-review');
    const html = f.content().innerHTML;
    if (canReview) {
      for (const label of ['手动验收','自动验收','在会话中分析','退回修改','确认验收','打开自动验收草稿']) assert.ok(html.includes(label),label);
    } else assert.doesNotMatch(html,/data-tfd-acceptance-mode|data-tfd-acceptance-session/);
  }
});

test('ready tasks have no incomplete take-over shortcut and busy tasks cannot submit review', async () => {
  for (const fields of [{status:'todo'}, {status:'doing',maintenanceBlocked:true},
    {status:'doing',canSubmitReview:false},{status:'doing',workRouting:{conversationTurn:{state:'running'}}}]) {
    const f = fixture({getTask:async id=>({...task(id),canSubmitReview:true,...fields})});
    await f.api.open('permission-check');
    const html = f.active().querySelector('.rq-detail-footer').innerHTML;
    assert.doesNotMatch(html,/我来处理|data-rq-submit-review/);
  }
});

test('an approval arriving after task details restores its card without repeated draft resets', async () => {
  let reads = 0;
  const approvals = new Map();
  const f = fixture({getTask:async id=>{reads++;return {...task(id),status:'doing',requirementStage:'reviewing',canReview:true};}});
  f.context.RequirementsBoard.context = ()=>({approvals});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../components/panels/task-trace-approval.js'),'utf8'),f.context);
  await f.api.open('late-ticket');
  assert.doesNotMatch(f.content().innerHTML,/data-tfd-approval-action/,'A pending ticket must not fall back to direct acceptance');
  approvals.set('late-ticket',{id:'new-review',taskId:'late-ticket',action:'review',status:'pending'});
   f.events['soduwork-approvals-changed']();await new Promise(setImmediate);
  assert.match(f.content().innerHTML,/data-tfd-acceptance-mode/);
  const after = reads;
   f.events['soduwork-approvals-changed']();await new Promise(setImmediate);
  assert.equal(reads,after,'Unchanged inbox updates must preserve the approval draft');
});

test('验收动作关闭需求详情后，刷新回调不会把抽屉重新打开', async () => {
  let bound;
  const f = fixture({getTask: async id => ({...task(id), status: 'done', createdBy: 'me'})});
  f.context.__teamCap = {meId: 'me'};
  f.context.TaskTraceApproval = {
    html: () => '<button data-tfd-acceptance-session="1">在会话中分析</button>',
    bind: (_slot, state) => { bound = state; },
  };
  await f.api.open('review-close');
  assert.ok(bound?.opts?.onAcceptanceClosed);
  bound.opts.onAcceptanceClosed();
  await bound.refresh(true);
  assert.equal(f.active(), undefined);
});

test('closing or changing identity prevents a pending drawer load from returning', async () => {
  for (const action of ['close', 'identity']) {
    const pending = deferred(), f = fixture({getTask: () => pending.promise});
    const request = f.api.open('a');
    if (action === 'close') f.api.close(); else f.events['soduwork-data-scope-changed']();
    pending.resolve(task('a')); await request;
    assert.equal(f.active(), undefined, action);
  }
});

test('late materials cannot overwrite the next requirement', async () => {
  const pending = deferred();
  const f = fixture({listAttachments: id => id === 'a' ? pending.promise : Promise.resolve([{id: 'b-file', filename: 'B report'}])});
  const first = f.api.open('a'); await new Promise(r => setImmediate(r));
  await f.api.open('b');
  pending.resolve([{id: 'a-file', filename: 'Private A report'}]); await first;
  assert.match(f.active().querySelector('#rqAttachments').innerHTML, /B report/);
  assert.doesNotMatch(f.active().querySelector('#rqAttachments').innerHTML, /Private A/);
});

test('rework reference files stay outside the delivery material list', async () => {
  const f = fixture({listAttachments: async () => [
    {id: 'delivery', filename: '交付说明.md', role: 'output', size: 1200},
    {id: 'rework', filename: '交付说明.md', role: 'rework_input', size: 900},
  ]});
  await f.api.open('rework-materials');
  const html = f.active().querySelector('#rqAttachments').innerHTML;
  assert.match(html, /rq-material-rework/);
  assert.match(html, /仅供返修使用，不计入交付产物/);
  assert.match(html, /data-rq-file-id="rework"/);
  assert.match(html, /data-rq-file-id="delivery"/);
});

test('material groups preserve filenames and supporting files do not trigger automatic archives', async () => {
  const f = fixture({listAttachments: async () => [
    {id: 'input', filename: '需求说明.md', role: 'input', size: 120},
    {id: 'evidence', filename: '验收截图.png', role: 'verification', size: 240},
    {id: 'output-a', filename: 'index.html', role: 'output', sourceRef: 'conversation:current', size: 320},
    {id: 'output-b', filename: 'style.css', role: 'output', category: 'supporting', sourceRef: 'conversation:current', size: 180},
    {id: 'output-c', filename: 'app.js', role: 'output', category: 'supporting', sourceRef: 'conversation:current', size: 460},
    {id: 'rework', filename: '返修说明.md', role: 'rework_input', size: 90},
  ]});
  await f.api.open('material-groups');
  const html = f.active().querySelector('#rqAttachments').innerHTML;
  for (const [group, label] of [['input', '需求资料'], ['evidence', '过程证据'], ['output', '交付物'], ['rework', '返修参考资料']]) {
    const match = html.match(new RegExp('<details[^>]*data-rq-material-group="' + group + '"[^>]*>'));
    assert.ok(match, group + ' group must be collapsible');
    assert.doesNotMatch(match[0], /\bopen(?:\s|=|>)/, group + ' group is collapsed by default');
    assert.match(html, new RegExp(label));
  }
  assert.doesNotMatch(html, /data-rq-bundle-download/);
  assert.doesNotMatch(html, /自动压缩包\.zip/);
  for (const id of ['a', 'b', 'c']) assert.ok(html.includes('data-rq-file-id="output-' + id + '"'));
  assert.match(html, /交付物 · 3 份/);
});

test('a late preview screenshot stays with evidence and cannot displace the delivered files', async () => {
  const f = fixture({listAttachments: async () => [
    {id: 'site', filename: 'index.html', role: 'output', sourceRef: 'delivery', evidenceMeta: {round: 1}},
    {id: 'requested', filename: 'poster.png', role: 'output', sourceRef: 'delivery', evidenceMeta: {round: 1, category: 'primary'}},
    {id: 'same-batch', filename: 'frame.png', role: 'output', sourceRef: 'delivery', evidenceMeta: {round: 2, kind: 'screen-capture'}},
    {id: 'late', filename: 'proof.png', role: 'output', sourceRef: 'later', evidenceMeta: {round: 3, kind: 'deploy_screenshot', category: 'primary'}},
  ]});
  await f.api.open('screenshot-evidence');
  const html = f.active().querySelector('#rqAttachments').innerHTML;
  const evidence = html.match(/data-rq-material-group="evidence"[^]*?<\/details>/)?.[0];
  const output = html.match(/data-rq-material-group="output"[^]*?<\/details>/)?.[0];
  assert.match(evidence, /frame\.png/); assert.match(evidence, /proof\.png/);
  assert.match(output, /index\.html/); assert.match(output, /poster\.png/);
  assert.doesNotMatch(output, /frame\.png|proof\.png/);
});

test('history is escaped and read-only; trace opens lazily and unmounts on collapse', async () => {
  const f = fixture({getTask: async id => ({...task(id), progress: [{text: '<img onerror=alert(1)>', at: 0}]})});
  await f.api.open('a');
  assert.match(f.content().innerHTML, /&lt;img onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(f.content().innerHTML, /contenteditable|dthread|replyInput|<img onerror/);
  assert.equal(f.calls.filter(row => row[0] === 'mount').length, 0);
  const journey = {};
  const target = {open: true, matches: query => query === '[data-rq-execution]', querySelector: () => journey};
  f.active().listeners.toggle({target});
  assert.equal(f.calls.at(-1)[1].taskId, 'a'); assert.equal(f.calls.at(-1)[1].compact, true);
  for (const key of ['suppressInlineApproval', 'suppressTimeline', 'force']) assert.equal(f.calls.at(-1)[1][key], true, key);
  target.open = false; f.active().listeners.toggle({target});
  assert.equal(f.calls.at(-1)[0], 'unmount');
  target.open = true; f.active().listeners.toggle({target});
  assert.equal(f.calls.filter(row => row[0] === 'mount').length, 2);
  for (const key of ['suppressInlineApproval', 'suppressTimeline', 'force']) assert.equal(f.calls.at(-1)[1][key], true, 'reopen: ' + key);
});

test('execution-restricted viewers cannot mount evidence even from a forged toggle', async () => {
  const f = fixture({getTask: async id => ({...task(id), canViewExecution: false})});
  await f.api.open('a');
  assert.doesNotMatch(f.content().innerHTML, /data-rq-execution|data-rq-chat|data-rq-comments/);
  f.active().listeners.toggle({target: {open: true, matches: query => query === '[data-rq-execution]',
    querySelector: () => ({})}});
  assert.equal(f.calls.filter(row => row[0] === 'mount').length, 0);
});

test('shared requirement editors can edit the source without an unauthorized execution deadline field', async () => {
  const f = fixture({getTask: async id => ({...task(id), readOnly: true,
    canEditRequirement: true, canViewExecution: false})});
  await f.api.open('shared');
  assert.match(f.content().innerHTML, /rq-detail-overview/);
  assert.doesNotMatch(f.content().innerHTML, /id="rqEditForm"/);
  f.click('[data-rq-edit]');
  assert.match(f.content().innerHTML, /id="rqEditForm"/);
  assert.match(f.content().innerHTML, /name="title"/);
  assert.doesNotMatch(f.content().innerHTML, /name="due"/);
});

test('editing is explicit and cancelling returns to the readable source without writing', async () => {
  let writes = 0;
  const f = fixture({getTask: async id => ({...task(id), canEditRequirement: true,
    note: '<original>', acceptanceCriteria: ['Visible criterion']}), patchTask: async () => {writes++;}});
  await f.api.open('editable');
  assert.match(f.content().innerHTML, /&lt;original&gt;/);
  assert.match(f.content().innerHTML, /Visible criterion/);
  f.click('[data-rq-edit]'); assert.match(f.content().innerHTML, /rqEditForm/);
  f.click('[data-rq-edit-cancel]');
  assert.doesNotMatch(f.content().innerHTML, /rqEditForm/);
  assert.equal(writes, 0);
});

test('styled discard dialog preserves unsaved fields when the user declines discarding', async () => {
  const f = fixture({getTask: async id => ({...task(id), canEditRequirement: true,
    note: 'Saved background', kind: 'requirement', priority: 'normal', acceptanceCriteria: []})});
  await f.api.open('editable'); f.click('[data-rq-edit]');
  f.active().querySelector('#rqEditForm').elements = {
    title: {value:'Requirement editable'}, note: {value:'Unsaved draft'},
    kind: {value:'requirement'}, priority: {value:'normal'}, acceptance:{value:''},
  };
  const drawer = f.active(); f.click('[data-rq-edit-cancel]');
  assert.equal(drawer.querySelector('[data-rq-confirm]').hidden, false);
  f.click('[data-rq-confirm-cancel]'); await new Promise(r => setImmediate(r));
  assert.match(f.content().innerHTML, /rqEditForm/);
  const closing = f.api.close(); assert.equal(typeof closing?.then, 'function');
  assert.equal(drawer.querySelector('[data-rq-confirm]').hidden, false);
  f.click('[data-rq-confirm-cancel]'); assert.equal(await closing, false); assert.equal(f.active(), drawer);
  assert.equal(drawer.querySelector('#rqEditForm').elements.note.value, 'Unsaved draft');
  f.click('[data-rq-edit-cancel]'); f.click('[data-rq-confirm-discard]'); await new Promise(r => setImmediate(r));
  assert.doesNotMatch(f.content().innerHTML, /rqEditForm/);assert.match(f.content().innerHTML, /Saved background/);
});

test('low-frequency collaboration and plugin evidence opens from the More menu', async () => {
  const comments = deferred();
  const f = fixture({getTask: async id => task(id), getTaskComments: () => comments.promise});
  f.context.PluginUIHost = {contributions: async () => [{title: '插件信息'}], openContribution: async () => {}};
  await f.api.open('evidence');
  assert.doesNotMatch(f.content().innerHTML, /data-rq-comments|data-rq-extensions/);
  assert.match(f.active().querySelector('.rq-detail-footer').innerHTML, /更多/);
  f.click('[data-rq-comments-open]');
  assert.equal(f.active().querySelector('[data-rq-evidence-modal]').hidden, false);
  comments.resolve([{authorName: '成员', body: '反馈', createdAt: 0}]); await new Promise(r => setImmediate(r));
  assert.match(f.active().querySelector('[data-rq-comment-list]').innerHTML, /反馈/);
  f.click('[data-rq-evidence-close]'); assert.equal(f.active().querySelector('[data-rq-evidence-modal]').hidden, true);
  f.click('[data-rq-extensions-open]'); assert.equal(f.active().querySelector('[data-rq-evidence-modal]').hidden, false);
  assert.equal(f.active().querySelector('[data-rq-evidence-modal]').dataset.panel, 'extensions');
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  f.context.PluginUIHost.openContribution = async () => { throw new Error('插件打开失败'); };
  const extensionList = f.active().querySelector('[data-rq-extension-list]');
  assert.equal(extensionList.appended.length, 1);
  await extensionList.appended.find(item => item.onclick)?.onclick();
  assert.match(extensionList.appended.find(item => Object.hasOwn(item.dataset, 'rqExtensionError'))?.textContent, /打开插件扩展失败/);
});

test('activity combines discussion and task history and retries only failed reads', async () => {
  let broken = true;
  const f = fixture({getTaskEvents: async () => [{kind: 'release.candidate', at: 10}],
    getTaskComments: async () => {if (broken) throw Error('Offline'); return [{body: 'Newest discussion', createdAt: 20}];}});
  await f.api.open('activity'); f.click('[data-rq-comments-open]'); await new Promise(setImmediate);
  const node = f.active().querySelector('[data-rq-comment-list]');
  assert.match(node.innerHTML, /交付版本已生成/); assert.match(node.innerHTML, /部分记录未能加载/);
  assert.doesNotMatch(node.innerHTML, /暂无活动记录/);
  broken = false; f.click('[data-rq-activity-retry]'); await new Promise(setImmediate);
  assert.match(node.innerHTML, /Newest discussion/); assert.doesNotMatch(node.innerHTML, /部分记录未能加载/);
  assert.ok(node.innerHTML.indexOf('Newest discussion') < node.innerHTML.indexOf('交付版本已生成'));
});

test('empty activity and missing plugin contributions have explicit explanations', async () => {
  const f = fixture(); await f.api.open('empty'); f.click('[data-rq-comments-open]'); await new Promise(setImmediate);
  assert.match(f.active().querySelector('[data-rq-comment-list]').innerHTML, /暂无活动记录/);
  f.click('[data-rq-extensions-open]');
  assert.match(f.active().querySelector('[data-rq-extension-list]').textContent, /不影响执行与验收/);
  f.context.PluginUIHost = {contributions: async () => []}; f.click('[data-rq-extensions-open]'); await new Promise(setImmediate);
  assert.match(f.active().querySelector('[data-rq-extension-list]').textContent, /不影响执行与验收/);
});

test('an unavailable history is not presented as no activity when discussion is empty', async () => {
  const f = fixture({getTaskEvents: async () => null});
  await f.api.open('unavailable'); f.click('[data-rq-comments-open]'); await new Promise(setImmediate);
  const html = f.active().querySelector('[data-rq-comment-list]').innerHTML;
  assert.match(html, /部分记录未能加载/); assert.match(html, /data-rq-activity-retry/);
  assert.doesNotMatch(html, /暂无活动记录/);
});

test('late activity cannot populate another task, closed dialog or account', async () => {
  for (const change of ['task', 'close', 'account']) {
    const pending = deferred(); const f = fixture({getTaskEvents: () => pending.promise});
    await f.api.open('old'); f.click('[data-rq-comments-open]');
    const node = f.active().querySelector('[data-rq-comment-list]');
    if (change === 'task') await f.api.open('new');
    if (change === 'close') f.click('[data-rq-evidence-close]');
    if (change === 'account') f.events['soduwork-data-scope-changed']();
    pending.resolve([{kind: 'created', detail: {note: 'Late secret'}}]); await new Promise(setImmediate);
    assert.doesNotMatch(node.innerHTML, /Late secret/);
  }
});

test('revoking execution visibility closes evidence and invalidates pending activity', async () => {
  const pending = deferred(); let visible = true;
  const f = fixture({getTask: async id => ({...task(id), canViewExecution: visible}), getTaskEvents: () => pending.promise});
  await f.api.open('restricted'); f.click('[data-rq-comments-open]');
  visible = false; await f.api.refresh('restricted');
  assert.equal(f.active().querySelector('[data-rq-evidence-modal]').hidden, true);
  pending.resolve([{kind: 'created', detail: {note: 'Revoked detail'}}]); await new Promise(setImmediate);
  assert.doesNotMatch(f.active().querySelector('[data-rq-comment-list]').innerHTML, /Revoked detail/);
});

test('automation uses fresh authorized requirements and opens the exact existing schedule', async () => {
  let value = {...task('a'), canEditRequirement: true, title: 'Opened snapshot', requirementVersion: 7};
  const writes = [];
  const f = fixture({getTask: async () => value, patchTask: async (...args) => writes.push(args)}), seeds = [], routes = [];
  f.context.WorkAutomationSheet = {open: async seed => seeds.push(seed)};
  f.context.openSchedulesEntry = options => routes.push(options);
  await f.api.open('a');
  value = {...value, title: 'Updated by teammate', acceptanceCriteria: ['Fresh criterion']};
  f.click('[data-rq-automation]'); await new Promise(setImmediate);
  assert.equal(seeds[0].proposal.title, value.title);
  assert.deepEqual(Array.from(seeds[0].proposal.acceptance), ['Fresh criterion']);
  assert.equal(seeds[0].proposal.enabled, false);
  assert.deepEqual(JSON.parse(JSON.stringify(seeds[0].sourceRequirement)), {
    id: 'a', title: 'Updated by teammate', requirementVersion: 7,
  });
  await seeds[0].onCreated?.({id: 'new-independent-draft'});
  assert.deepEqual(writes, []);
  await f.api.open('a'); value = {...value, automationScheduleId: 'schedule-existing'};
  f.click('[data-rq-automation]'); await new Promise(setImmediate);
  assert.equal(routes[0].scheduleId, 'schedule-existing'); assert.equal(seeds.length, 1);
});

test('archived requirements cannot open a new automation draft', async () => {
  let value = {...task('a'), canManageRequirementAutomation: true};
  const f = fixture({getTask: async () => value}); let launched = 0;
  f.context.WorkAutomationSheet = {open: async () => {launched++;}};
  await f.api.open('a');
  value = {...value, archivedAt: Date.now()};
  f.click('[data-rq-automation]'); await new Promise(setImmediate);
  assert.equal(launched, 0);
  assert.match(f.active().querySelector('[data-rq-error]').textContent, /无法管理.*自动化/);
  await f.api.open('a');
  assert.doesNotMatch(f.content().innerHTML + f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-automation/);
});

test('archived requirements retain authorized viewing of an existing automation without writes', async () => {
  const calls = [], value = {...task('a'), archivedAt: Date.now(), canManageRequirementAutomation: true,
    automationScheduleId: 'existing-automation'};
  const f = fixture({getTask: async () => value, patchTask: async () => calls.push('patch'),
    createSchedule: async () => calls.push('create')});
  f.context.WorkAutomationSheet = {open: async () => calls.push('draft')};
  f.context.openSchedulesEntry = options => calls.push(options);
  await f.api.open('a');
  assert.match(f.content().innerHTML + f.active().querySelector('.rq-detail-footer').innerHTML, /查看自动化/);
  f.click('[data-rq-automation]'); await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{scheduleId: 'existing-automation'}]);
});

test('automation rechecks revoked edit permission and ignores a late response after account change', async () => {
  const pending = deferred(); let reads = 0, launches = 0;
  const f = fixture({getTask: async id => ++reads === 1 ? {...task(id), canEditRequirement: true} : pending.promise});
  f.context.WorkAutomationSheet = {open: async () => {launches++;}};
  await f.api.open('a'); f.click('[data-rq-automation]');
  f.events['soduwork-data-scope-changed'](); pending.resolve({...task('a'), canEditRequirement: true});
  await new Promise(setImmediate); assert.equal(launches, 0);
  const revoked = fixture({getTask: async id => ({...task(id), canEditRequirement: ++reads === 3})});
  revoked.context.WorkAutomationSheet = f.context.WorkAutomationSheet;
  await revoked.api.open('a'); revoked.click('[data-rq-automation]'); await new Promise(setImmediate);
  assert.equal(launches, 0); assert.match(revoked.active().querySelector('[data-rq-error]').textContent, /无法管理.*自动化/);
});

test('material actions resolve the listed attachment and use narrow authenticated commands', async () => {
  const f = fixture({listAttachments: async () => [{id: 'file', filename: 'report.md'}]});
  await f.api.open('a');
  f.click('[data-rq-file]', {rqFile: 'file'});
  f.click('[data-rq-download]', {rqDownload: 'file'});
  f.click('[data-rq-download]', {rqDownload: 'forged'});
  await new Promise(r => setImmediate(r));
  for (const kind of ['preview', 'download']) {
    const rows = f.calls.filter(row => row[0] === kind);
    assert.equal(rows.length, 1); assert.equal(rows[0][1].url, '/authorized/file');
  }
});

function downloadRow(f, id) {
  const status = {textContent:'',hidden:true}, button = {disabled:false, attributes:{},
    setAttribute(name,value) { this.attributes[name] = value; }};
  const row = {dataset:{rqFileId:id},querySelector: selector => selector === '[data-rq-download]' ? button : status};
  f.active().querySelectorAll = selector => selector === '.rq-material' ? [row] : [];
  return {status,button};
}

test('attachment downloads expose row feedback and reject repeat clicks while saving', async () => {
  const pending = deferred(), f = fixture({listAttachments:async()=>[{id:'file',filename:'完整产出-review.zip',role:'output'}]});
  let downloads = 0;
  f.context.soduWorkAPI.downloadAttachment = async () => { downloads++; return pending.promise; };
  await f.api.open('review');
  assert.match(f.active().querySelector('#rqAttachments').innerHTML, /data-rq-download-status role="status" aria-live="polite"/);
  const row = downloadRow(f, 'file');
  f.click('[data-rq-download]',{rqDownload:'file'});
  f.click('[data-rq-download]',{rqDownload:'file'});
  assert.equal(downloads,1);assert.equal(row.button.disabled,true);
  assert.equal(row.button.attributes['aria-busy'],'true');
  assert.equal(row.status.hidden,false);assert.match(row.status.textContent,/正在准备下载/);
  pending.resolve({ok:true});await new Promise(setImmediate);
  assert.match(row.status.textContent,/文件已保存/);assert.equal(row.button.disabled,false);
  assert.equal(row.button.attributes['aria-busy'],'false');
});

test('failed attachment downloads retain visible errors, retry, and clear canceled saves', async () => {
  const f = fixture({listAttachments:async()=>[{id:'file',filename:'report.txt'}]});
  let attempt = 0;
  f.context.soduWorkAPI.downloadAttachment = async () => {
    if (++attempt === 1) throw Error("Error invoking remote method 'attachment-download': Error: 源文件已丢失，请恢复后重试");
    if (attempt === 2) return {ok:true};
    return {ok:false,canceled:true};
  };
  await f.api.open('review');const row = downloadRow(f,'file');
  f.click('[data-rq-download]',{rqDownload:'file'});await new Promise(setImmediate);
  assert.equal(row.status.textContent,'源文件已丢失，请恢复后重试');assert.equal(row.status.hidden,false);
  assert.equal(row.button.disabled,false);
  f.click('[data-rq-download]',{rqDownload:'file'});
  assert.doesNotMatch(row.status.textContent,/已丢失/);
  await new Promise(setImmediate);assert.match(row.status.textContent,/文件已保存/);
  f.click('[data-rq-download]',{rqDownload:'file'});await new Promise(setImmediate);
  assert.equal(row.status.textContent,'');assert.equal(row.status.hidden,true);assert.equal(row.button.disabled,false);
});

test('live material refresh keeps pending downloads disabled and updates the current row', async () => {
  const pending = deferred(), f = fixture({listAttachments:async()=>[{id:'file',filename:'report.md'}]});
  f.context.soduWorkAPI.downloadAttachment = () => pending.promise;
  await f.api.open('review');downloadRow(f,'file');f.click('[data-rq-download]',{rqDownload:'file'});
  await f.api.refresh('review');
  const html = f.active().querySelector('#rqAttachments').innerHTML;
  assert.match(html,/data-rq-download="file"[^>]*disabled/);assert.match(html,/正在准备下载/);
  const replacement = downloadRow(f,'file');pending.resolve({ok:true});await new Promise(setImmediate);
  assert.match(replacement.status.textContent,/文件已保存/);assert.equal(replacement.button.disabled,false);
});

test('late attachment download results cannot update another drawer or account', async () => {
  for (const switchAccount of [false,true]) {
    const pending = deferred(), f = fixture({listAttachments:async()=>[{id:'file',filename:'report.md'}]});
    f.context.soduWorkAPI.downloadAttachment = () => pending.promise;
    await f.api.open('old');downloadRow(f,'file');f.click('[data-rq-download]',{rqDownload:'file'});
    if (switchAccount) f.events['soduwork-data-scope-changed']();
    await f.api.open('new');const row = downloadRow(f,'file');
    pending.resolve({ok:true});await new Promise(setImmediate);
    assert.equal(row.status.textContent,'');assert.equal(row.status.hidden,true);
    assert.doesNotMatch(f.active().querySelector('[data-rq-error]').textContent || '',/文件已保存/);
  }
});

test('attachment downloads require an explicit save receipt before reporting success', async () => {
  for (const result of [undefined,{ok:false,reason:'磁盘空间不足'}]) {
    const f = fixture({listAttachments:async()=>[{id:'file',filename:'report.md'}]});
    f.context.soduWorkAPI.downloadAttachment = async () => result;
    await f.api.open('review');const row = downloadRow(f,'file');
    f.click('[data-rq-download]',{rqDownload:'file'});await new Promise(setImmediate);
    assert.equal(row.status.textContent,result?.reason || '下载未完成');assert.equal(row.status.hidden,false);
    assert.equal(row.button.disabled,false);
  }
});

test('missing requirements show an escaped error and a working retry action', async () => {
  let available = false;
  const f = fixture({getTask: async id => {
    if (!available) throw new Error('<server unavailable>');
    return task(id);
  }});
  await f.api.open('a');
  assert.match(f.content().innerHTML, /role="alert"/);
  assert.match(f.content().innerHTML, /&lt;server unavailable&gt;/);
  assert.match(f.content().innerHTML, /rqLoadRetry/);
  available = true;
  await f.active().querySelector('#rqLoadRetry').onclick();
  assert.match(f.content().innerHTML, /Requirement a/);
  assert.equal(f.roots.filter(node => node.isConnected).length, 1);
});

test('closing a loaded requirement suspends only its plugin input before removing the drawer', async () => {
  const f = fixture(), calls = [];
  f.context.TaskPluginInput = {resume: id => calls.push(['resume', id]), suspend: id => {
    assert.ok(f.active(), 'attached surface must close before its host disappears');
    calls.push(['suspend', id]);
  }};
  await f.api.open('a'); f.api.close();
  assert.deepEqual(calls, [['resume', 'a'], ['suspend', 'a']]);
  assert.equal(f.active(), undefined);
});

test('待开始详情隐藏执行会话，陈旧入口也不能打开已有会话', async () => {
  for (const fields of [{triageStage: undefined}, {triageStage: 'ready'},
    {triageStage: 'intake', requirementStage: 'ready'}, {ai: {state: 'failed'}}, {ai: {state: 'running'}}]) {
    const f = fixture({clientId: 'device-mine', getTask: async id => ({...task(id), ...fields,
      ownerClientId: 'device-mine', workRouting: {conversationTurn: {conversationId: 'existing-chat', state: 'done'}}})});
    let opened = 0;
    f.context.openTaskConversation = async () => { opened++; };
    await f.api.open('waiting');
    assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-chat/, JSON.stringify(fields));
    f.click('[data-rq-chat]');
    await new Promise(setImmediate);
    assert.equal(opened, 0);
  }
});

test('execution conversation remains available locally except while delivery awaits review', async () => {
  for (const fields of [{status: 'doing'}, {status: 'paused'}, {requirementStage: 'reviewing'},
    {status: 'done'}, {status: 'done', reviewedAt: 1}]) {
    for (const canViewExecution of [true, false]) {
      const f = fixture({clientId: 'device-mine', getTask: async id => ({...task(id), ...fields, canViewExecution,
        ownerClientId: 'device-mine', workRouting: {conversationTurn: {conversationId: 'existing-chat', state: 'done'}}})});
      await f.api.open('linked');
      const footer = f.active().querySelector('.rq-detail-footer').innerHTML;
      if (canViewExecution && Requirements.stage({...task('linked'),...fields}) !== 'reviewing') assert.match(footer, /data-rq-chat/, JSON.stringify(fields));
      else assert.doesNotMatch(footer, /data-rq-chat/, JSON.stringify(fields));
    }
  }
});

test('the conversation entry only renders on the device that executed the requirement', async () => {
  // Hide execution-conversation links on devices without the local archive.
  const remote = fixture({getTask: async id => ({...task(id), status: 'doing', ownerClientId: 'device-other'}),
    clientId: 'device-mine'});
  await remote.api.open('a');
  const footer = node => node.querySelector('.rq-detail-footer').innerHTML;
  assert.doesNotMatch(footer(remote.active()), /data-rq-chat/);

  // Keep the link on the execution device.
  const mine = fixture({getTask: async id => ({...task(id), status: 'doing', ownerClientId: 'device-mine'}),
    clientId: 'device-mine'});
  await mine.api.open('a');
  assert.match(footer(mine.active()), /data-rq-chat/);

  // Preserve legacy visibility for requirements without device ownership.
  const shared = fixture({getTask: async id => ({...task(id), status: 'doing', ownerClientId: ''}),
    clientId: 'device-mine'});
  await shared.api.open('a');
  assert.match(footer(shared.active()), /data-rq-chat/);
});

test('started requirements hide editing even when an older capability snapshot allows it', async () => {
  for (const status of ['doing', 'paused', 'reviewing', 'done', 'cancel']) {
    const f = fixture({getTask: async id => ({...task(id), canEditRequirement: true, readOnly: true, status})});
    await f.api.open('running');
    const footer = f.active().querySelector('.rq-detail-footer').innerHTML;
    assert.doesNotMatch(footer, /data-rq-edit/);
    f.click('[data-rq-edit]');
    assert.doesNotMatch(f.content().innerHTML, /id="rqEditForm"/);
    assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /type="submit" form="rqEditForm"/);
  }
  // Retain editing before execution starts.
  const before = fixture({getTask: async id => ({...task(id), canEditRequirement: true, status: 'todo'})});
  await before.api.open('editable');
  assert.match(before.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-edit/);
});

test('completed requirement tags remain visible and escaped but cannot be edited', async () => {
  const f = fixture({getTask: async id => ({...task(id), readOnly: true, canEditRequirement: true,
    status: 'done', reviewedAt: 1, tags: ['需求标签', '<img src=x>'], ownerClientId: 'other-device'})});
  await f.api.open('tagged');
  assert.match(f.content().innerHTML, /data-rq-detail-tags/);
  assert.match(f.content().innerHTML, /需求标签/);
  assert.match(f.content().innerHTML, /&lt;img src=x&gt;/);
  f.click('[data-rq-edit]');
  assert.doesNotMatch(f.content().innerHTML, /id="rqTagsInput"/);
});

test('详情隐藏尚未结束流程的归档删除，陈旧点击也不发送操作', async () => {
  for (const archivedAt of [null, 1]) {
    const f = fixture({getTask: async id => ({...task(id), readOnly: true, canEditRequirement: true,
      canArchiveRequirement: true, canDeleteRequirement: true, ownerClientId: 'other-device', archivedAt,
      maintenanceBlocked: true, maintenanceBlockReason: '关联流程尚未结束，请结束流程后再操作'})});
    let mutations = 0;
    f.context.RequirementsBoard.maintain = async () => {mutations++; return true;};
    await f.api.open('blocked');
    const footer = f.active().querySelector('.rq-detail-footer').innerHTML;
    assert.doesNotMatch(footer, /data-rq-delete/);
    if (archivedAt) {
      assert.match(footer, /data-rq-archive disabled/);
      assert.match(footer, /关联流程尚未结束/);
    } else assert.doesNotMatch(footer, /data-rq-archive/);
    f.click('[data-rq-delete]'); f.click('[data-rq-archive]');
    assert.equal(mutations, 0);
  }
});

test('详情归档和删除均经过统一维护入口并完成后更新抽屉', async () => {
  for (const action of ['archive', 'restore', 'delete']) {
    const item = {...task('maintained'), canEditRequirement: true, readOnly: true,
      archivedAt: action === 'restore' ? 1 : null, maintenanceBlocked: false};
    const f = fixture({getTask: async () => ({...item})});
    f.context.RequirementsBoard.maintain = async (id, value) => {
      f.calls.push(['maintain', id, value]); item.archivedAt = value === 'archive' ? 1 : null; return true;
    };
    await f.api.open(item.id);
    f.click(action === 'delete' ? '[data-rq-delete]' : '[data-rq-archive]');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.find(row => row[0] === 'maintain'), ['maintain', item.id, action]);
    if (action === 'delete') assert.equal(f.active(), undefined);
    else assert.ok(f.active());
  }
});

test('delivery badge distinguishes accepted-but-stalled from fully closed', async () => {
  // Distinguish accepted review from final task closure when completion gates remain unresolved.
  const stalled = fixture({getTask: async id => ({...task(id), status: 'doing',
    reviewedAt: 1730000000000})});
  await stalled.api.open('stalled');
  assert.match(stalled.content().innerHTML, /已验收 · 办结受阻/);

  const closed = fixture({getTask: async id => ({...task(id), status: 'done',
    reviewedAt: 1730000000000})});
  await closed.api.open('closed');
  const closedHtml = closed.content().innerHTML;
  assert.match(closedHtml, /已验收/);
  assert.doesNotMatch(closedHtml, /办结受阻/);
});

test('pending rework feedback is rendered as a visible card', async () => {
  const f = fixture({getTask: async id => ({...task(id), status: 'doing', canContinueExecution: true,
    workRouting: {reworkPending: {feedback: '驳回：地图边界穿帮', error: '这个本地会话已经不在了'}}})});
  await f.api.open('rework');
  const html = f.content().innerHTML;
  assert.match(html, /返修待处理/);
  assert.match(html, /地图边界穿帮/);
  assert.match(html, /这个本地会话已经不在了/);
  assert.match(html, /data-rq-rework>/);
  assert.match(html, /继续修正/);
  assert.doesNotMatch(html, /data-rq-rework-resume|data-rq-rework-new/);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML, /data-rq-chat/);
});

test('authorized executor can continue rework from a permitted device', async () => {
  const calls = [];
  const f = fixture({clientId: 'device-other', getTask: async id => ({...task(id), status: 'doing', canContinueExecution: true,
    ownerClientId: 'device-owner', workRouting: {reworkPending: {feedback: '修正文案'}}})});
  f.context.openTaskConversation = (...args) => { calls.push(args); return Promise.resolve(true); };
  await f.api.open('remote-rework');
  f.click('[data-rq-rework]');
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].source, 'rework');
  assert.equal(calls[0][2].forceNew, false);
  assert.equal(calls[0][2].reworkSession, true);
});

test('shared viewers and creators cannot invoke rework through a stale detail button', async () => {
  for (const permission of [false, undefined]) {
    const calls = [];
    const f = fixture({getTask: async id => ({...task(id), status: 'doing', canViewExecution: true,
      canContinueExecution: permission, workRouting: {reworkPending: {feedback: 'Revise the output'}}})});
    f.context.openTaskConversation = (...args) => { calls.push(args); return Promise.resolve(true); };
    await f.api.open('shared-rework');
    assert.doesNotMatch(f.content().innerHTML, /data-rq-rework>/);
    f.click('[data-rq-rework]');
    await new Promise(setImmediate);
    assert.equal(calls.length, 0);
  }
});

test('跨执行会话的同名产物按最新交付批次展示，旧批次进入过程留档', async () => {
  const f = fixture({listAttachments: async () => [
    {id: 'old', filename: '报告.md', role: 'output', sourceRef: 'conversation:old', createdAt: '2026-10-17T10:00:00Z', evidenceMeta: {round: 1, verification: {state: 'passed'}}},
    {id: 'new', filename: '报告.md', role: 'output', sourceRef: 'conversation:new', createdAt: '2026-10-18T10:00:00Z', evidenceMeta: {round: 1, verification: {state: 'passed'}}},
  ]});
  await f.api.open('versioned');
  const html = f.active().querySelector('#rqAttachments').innerHTML;
  const archive = html.indexOf('rq-material-archive');
  assert.ok(archive > 0);
  assert.ok(html.indexOf('data-rq-file-id="new"') < archive);
  assert.ok(html.indexOf('data-rq-file-id="old"') > archive);
});

test('project tasks show awaiting-merge as a legal intermediate state, not stalled', async () => {
  // Waiting for project merge or release is a valid post-review intermediate state.
  const project = fixture({getTask: async id => ({...task(id), status: 'doing',
    projectId: 'proj-1', reviewedAt: 1730000000000})});
  await project.api.open('proj');
  const projHtml = project.content().innerHTML;
  assert.match(projHtml, /已验收 · 待合并/);
  assert.doesNotMatch(projHtml, /办结受阻/);

  // A non-project task unable to close after review is genuinely blocked.
  const local = fixture({getTask: async id => ({...task(id), status: 'doing',
    reviewedAt: 1730000000000})});
  await local.api.open('local');
  assert.match(local.content().innerHTML, /已验收 · 办结受阻/);
});

// Model native select behavior: rebuilding options clears values that no longer exist.
function assigneeSelect(value, ids = [value]) {
  let current = value, available = ids, html = '';
  return {appended:[],append(...options){this.appended.push(...options);available.push(...options.map(option=>option.value));},
    get options(){return available.map(value=>({value}));},
    get value() {return current;}, set value(next) {current = available.includes(next) ? next : '';},
    get innerHTML() {return html;}, set innerHTML(next) {html = next; available = [...next.matchAll(/value="([^"]*)"/g)].map(match => match[1]); if (!available.includes(current)) current = available[0] || '';},
    get selectedOptions() {return [{textContent: current === 'sender' ? '原负责人' : '手选成员'}];}};
}
function editForm(f, id, select, values = {}) {
  const form = f.active().querySelector('#rqEditForm');
  form.elements = {title: {value:'Requirement ' + id}, note: {value:'Saved background'},
    kind: {value:'requirement'}, priority: {value:'normal'}, acceptance:{value:''},
    tags: {value:''}, assigneeUserId: select, ...values};
  f.active().children.set('[name="assigneeUserId"]', select);
  return form;
}

test('保存收到单条回执就结束，不等待全量刷新或重新请求详情', async () => {
  const saving = deferred(); let gets = 0, attachments = 0, writes = 0, boardRenders = 0;
  const base = {...task('fast-save'), canEditRequirement:true, requirementVersion:1,
    note:'Saved background', kind:'requirement', priority:'normal', tags:[], acceptanceCriteria:[],
    assigneeUserId:'sender', assigneeName:'原负责人', ownerClientId:'device', ai:{state:'idle',model:'fixture'}};
  const f = fixture({getTask: async () => {gets++; return base;},
    listAttachments: async () => {attachments++; return [];},
    patchTask: async () => {writes++; return saving.promise;}});
  f.context.RequirementsBoard.refresh = () => {assert.fail('保存不得等待全量刷新');};
  f.context.RequirementsBoard.render = () => {boardRenders++;};
  const accepted = [];
  f.context.Store = {acceptTaskSave: value => {
    const merged = TaskSync.mergeSaveReceipt(base, value); accepted.push(merged); return merged;
  }};
  await f.api.open('fast-save');
  f.click('[data-rq-edit]');
  const form = editForm(f, 'fast-save', assigneeSelect('sender'), {title:{value:'Saved title'}});
  f.active().listeners.submit({preventDefault(){}, target:form});
  await new Promise(setImmediate);
  assert.equal(writes, 1);
  assert.match(f.content().innerHTML, /rqEditForm/, '未确认保存时仍保留编辑内容');
  saving.resolve({...base, title:'Saved title', requirementVersion:2, ai:undefined, projectionPending:true});
  await new Promise(setImmediate);
  assert.doesNotMatch(f.content().innerHTML, /rqEditForm/);
  assert.match(f.content().innerHTML, /Saved title/);
  assert.equal(gets, 1); assert.equal(attachments, 1); assert.equal(boardRenders, 1);
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].ai, {state:'idle',model:'fixture'});
  assert.ok(f.calls.some(row => row[0] === 'notice' && row[1] === '需求已保存'));
});

test('missing directory member remains selected; saving only background does not clear the assignee', async () => {
  const directory = deferred(), writes = [];
  const f = fixture({getTask: async id => ({...task(id), canEditRequirement:true, note:'Saved background',
    kind:'requirement', priority:'normal', tags:[], acceptanceCriteria:[], assigneeUserId:'sender'}),
    listTeammates: () => directory.promise, patchTask: async (id, patch) => {writes.push({id, patch}); return {};}});
  await f.api.open('editable');
  const select = assigneeSelect('sender'), form = editForm(f, 'editable', select);
  f.click('[data-rq-edit]'); directory.resolve({mates:[{id:'other',name:'其他成员'}]});
  await new Promise(setImmediate);
  assert.equal(select.value, 'sender'); assert.match(select.innerHTML, /原负责人/);
  form.elements.note.value = 'Edited background';
  f.active().listeners.submit({preventDefault(){}, target:form}); await new Promise(setImmediate);
  assert.equal(writes.length, 1); assert.equal(writes[0].patch.note, 'Edited background');
  assert.equal(Object.hasOwn(writes[0].patch, 'assigneeUserId'), false);
});

test('late directory retains a user-selected or explicitly cleared assignee', async () => {
  for (const chosen of ['manual', '']) {
    const directory = deferred();
    const f = fixture({getTask: async id => ({...task(id),canEditRequirement:true,assigneeUserId:'sender'}),
      listTeammates: () => directory.promise});
    await f.api.open('a'); const select = assigneeSelect('sender', ['sender','manual','']); editForm(f,'a',select);
    f.click('[data-rq-edit]'); select.value = chosen;
    directory.resolve({mates:[{id:'other',name:'Other'}]}); await new Promise(setImmediate);
    assert.equal(select.value, chosen, 'late directory must keep the actual form selection');
    f.api.close(true);
  }
});

test('late member directory from an old requirement cannot mutate the next editing form', async () => {
  const directory = deferred(); let calls = 0;
  const f = fixture({getTask: async id => ({...task(id),canEditRequirement:true,assigneeUserId:id}),
    listTeammates: () => ++calls === 1 ? directory.promise : new Promise(()=>{})});
  await f.api.open('a'); editForm(f,'a',assigneeSelect('a')); f.click('[data-rq-edit]');
  f.api.close(true); await f.api.open('b');
  const select = assigneeSelect('b'); editForm(f,'b',select); f.click('[data-rq-edit]');
  directory.resolve({mates:[{id:'foreign',name:'Old directory'}]}); await new Promise(setImmediate);
  assert.equal(select.innerHTML, ''); assert.equal(select.value,'b');
});

test('untouched form defaults are not unsaved edits and reverting a draft removes the prompt', async () => {
  const f = fixture({getTask: async id => ({...task(id),canEditRequirement:true,note:'Saved background',assigneeUserId:null})});
  await f.api.open('a'); const form = editForm(f,'a',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value = 'Draft'; form.elements.note.value = 'Saved background';
  f.click('[data-rq-edit-cancel]');
  assert.doesNotMatch(f.content().innerHTML, /rqEditForm/);
  assert.notEqual(f.active().querySelector('[data-rq-confirm]').hidden, false);
});

test('imported visibility follows the explicit repository scope without rewriting its stored value', async () => {
  for (const [provider,visibilityScope,visibility,label,description] of [
    ['github','organization','organization','同公司可见','同公司成员可查看需求内容'],
    ['gitlab','repository','related','仓库成员可见','仓库成员可查看需求内容'],
  ]) {
    const writes = [];
    const base = {...task('imported'),origin:provider+'_issue',visibility,canEditRequirement:true,readOnly:false,
      requirementVersion:2,repositoryIssue:{provider,visibilityScope}};
    const f = fixture({getTask:async()=>base,patchTask:async(id,patch)=>{
      writes.push(patch);return {...base,...patch,requirementVersion:3};
    }});
    await f.api.open('imported');
    assert.ok(f.content().innerHTML.includes('<dd>'+label+'</dd>'));
    assert.ok(f.content().innerHTML.includes(description));
    const form = editForm(f,'imported',assigneeSelect(''));
    form.elements.visibility = {value:visibility,disabled:true};
    f.click('[data-rq-edit]');
    assert.match(f.content().innerHTML,/name="visibility"[^>]*disabled data-rq-locked/);
    assert.match(f.content().innerHTML,new RegExp('<option value="'+visibility+'" selected>'+label+'</option>'));
    form.elements.note.value = 'Updated background';
    f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
    assert.equal(writes.length,1);assert.equal(Object.hasOwn(writes[0],'visibility'),false);
    assert.ok(f.content().innerHTML.includes(description));
  }
});

test('visibility edits retain organization and related values while explaining the selected audience', async () => {
  for (const [before,after] of [['related','organization'],['organization','related']]) {
    const writes = [];
    const base = {...task('visibility'),origin:'gitlab_issue',repositoryIssue:{provider:'gitlab'},
      canEditRequirement:true,readOnly:false,requirementVersion:3,visibility:before};
    const f = fixture({getTask:async()=>base,patchTask:async(id,patch)=>{
      writes.push({id,patch});return {...base,...patch,requirementVersion:4};
    }});
    await f.api.open('visibility');
    assert.match(f.content().innerHTML,/同公司可见|仅相关人可见/);
    const form = editForm(f,'visibility',assigneeSelect(''));
    form.elements.visibility = {value:before};
    f.click('[data-rq-edit]');
    assert.match(f.content().innerHTML,/name="visibility"[^>]*aria-describedby="rqVisibilityHint"/);
    assert.match(f.content().innerHTML,/value="organization"[^>]*>同公司可见/);
    assert.doesNotMatch(f.content().innerHTML,/name="visibility"[^>]*disabled|仓库成员可见/);
    form.elements.visibility.value = after;
    f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
    assert.equal(writes.length,1);assert.equal(writes[0].patch.visibility,after);
    assert.equal(writes[0].patch.requirementVersion,3);
    const description = after === 'organization' ? '同公司成员可查看需求内容' : '仅相关人可查看需求内容';
    assert.ok(f.content().innerHTML.includes(description));
    assert.doesNotMatch(f.content().innerHTML,/团队可见/);
  }
});

test('saving reports progress, blocks duplicate submission and closes without discard after success', async () => {
  const pending = deferred(); let writes = 0, reads = 0, refreshes = 0;
  const f = fixture({getTask: async id => {reads++; return {...task(id),canEditRequirement:true};},
    patchTask: () => {writes++; return pending.promise;}});
  f.context.RequirementsBoard.refresh = async () => {refreshes++; await f.api.close();};
  const updates = []; f.context.Store = {applyServerEvent: event => updates.push(event)};
  await f.api.open('a'); const form = editForm(f,'a',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value = 'Changed';
  const drawer = f.active(), submit = () => drawer.listeners.submit({preventDefault(){},target:form});
  submit(); submit();
  assert.equal(writes,1);
  assert.equal(drawer.querySelector('[data-rq-save]').textContent,'正在保存…');
  assert.equal(f.api.close(),false);
  assert.notEqual(drawer.querySelector('[data-rq-confirm]').hidden,false);
  pending.resolve({...task('a'),canEditRequirement:true,note:'Changed',requirementVersion:2});
  await new Promise(setImmediate);
  assert.equal(reads,1); assert.equal(refreshes,0); assert.equal(updates.length,1);
  assert.match(f.content().innerHTML,/Changed/);
  assert.doesNotMatch(f.content().innerHTML,/id="rqEditForm"/);
  assert.equal(f.api.close(),true);
});

test('failed save preserves draft and restores save feedback, including conflict errors', async () => {
  for (const status of [409, 504]) {
    const f = fixture({getTask: async id => ({...task(id),canEditRequirement:true}),
      patchTask: async () => {throw Object.assign(new Error('需求已被同事更新'),{status});}});
    await f.api.open('a'); const form = editForm(f,'a',assigneeSelect(''));
    f.click('[data-rq-edit]'); form.elements.note.value = 'Keep draft';
    f.active().listeners.submit({preventDefault(){},target:form}); await new Promise(setImmediate);
    assert.equal(form.elements.note.value,'Keep draft');
    assert.equal(f.active().querySelector('[data-rq-save]').textContent,'保存修改');
    assert.ok(f.active().querySelector('[data-rq-error]').textContent);
    assert.notEqual(f.active().querySelector('[data-rq-confirm]').hidden,false);
  }
});

test('normal editing has no reload action; conflict recovery preserves edits and refreshes only untouched fields', async()=>{
  let latest={...task('project-edit'),canEditRequirement:true,readOnly:false,requirementVersion:2,
    title:'Requirement project-edit',note:'Saved background',priority:'normal',kind:'requirement',tags:[],acceptanceCriteria:[],visibility:'related'};
  const writes=[];
  const f=fixture({getTask:async()=>({...latest}),patchTask:async(id,patch)=>{
    writes.push(patch);
    if(writes.length===1)throw Object.assign(Error('需求已被同事更新'),{status:409});
    return {...latest,...patch,requirementVersion:4};
  }});
  await f.api.open('project-edit');
  f.context.Event=Event;
  let visibilityChange;
  f.context.RequirementFields.bindVisibility({addEventListener(_type,handler){visibilityChange=handler;},
    querySelector:selector=>f.active().querySelector(selector)});
  const visibility={value:'related',disabled:false,closest(){return this;},getAttribute(){return 'rqVisibilityHint';},
    hasAttribute(){return false;},dispatchEvent(){visibilityChange({target:this});}};
  const form=editForm(f,'project-edit',assigneeSelect(''),{visibility});
  f.click('[data-rq-edit]');assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML,/data-rq-reload/);
  visibility.dispatchEvent();
  assert.match(f.active().querySelector('#rqVisibilityHint').textContent,/仅相关人/);
  f.active().querySelectorAll=()=>[visibility];
  form.elements.note.value='Keep my unsaved change';
  f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  const actions=f.active().querySelector('.rq-edit-actions');assert.equal(actions.appended.length,1);
  latest={...latest,requirementVersion:3,title:'Remote title',note:'Remote background',priority:'high',tags:['remote'],visibility:'organization',
    assigneeUserId:'remote-user',assigneeName:'<Remote "owner">'};
  f.click('[data-rq-reload]');await new Promise(setImmediate);
  assert.equal(form.elements.note.value,'Keep my unsaved change');assert.equal(form.elements.title.value,'Remote title');
  assert.equal(form.elements.priority.value,'high');assert.equal(form.elements.tags.value,'["remote"]');
  assert.equal(visibility.value,'organization');assert.match(f.active().querySelector('#rqVisibilityHint').textContent,/同公司成员/);
  assert.equal(form.elements.assigneeUserId.value,'remote-user');
  assert.equal(form.elements.assigneeUserId.appended[0].textContent,'<Remote "owner">');
  assert.equal(form.elements.assigneeUserId.appended[0].innerHTML,'');
  assert.equal(writes.length,1,'reloading must not resubmit edits');
  assert.match(f.active().querySelector('[data-rq-error]').textContent,/未保存的修改已保留/);
  f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  assert.equal(writes[1].requirementVersion,3);assert.equal(writes[1].note,'Keep my unsaved change');
  assert.equal(Object.hasOwn(writes[1],'title'),false);assert.equal(Object.hasOwn(writes[1],'tags'),false);
  assert.equal(Object.hasOwn(writes[1],'visibility'),false);
  assert.equal(Object.hasOwn(writes[1],'assigneeUserId'),false);
});

test('conflict recovery cannot unlock an executed requirement or erase its unsaved draft',async()=>{
  let executed=false;
  const f=fixture({getTask:async id=>({...task(id),canEditRequirement:!executed,hasExecutionHistory:executed,requirementVersion:executed?3:2}),
    patchTask:async()=>{throw Object.assign(Error('需求已被同事更新'),{status:409});}});
  await f.api.open('a');const form=editForm(f,'a',assigneeSelect(''));f.click('[data-rq-edit]');
  form.elements.note.value='Keep this draft';f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  const save={disabled:false,hasAttribute:()=>false};f.active().querySelectorAll=()=>[save];
  executed=true;f.click('[data-rq-reload]');await new Promise(setImmediate);
  assert.equal(form.elements.note.value,'Keep this draft');assert.match(f.active().querySelector('[data-rq-error]').textContent,/未保存内容已保留/);
  assert.equal(save.disabled,true);
});

for(const sameVersion of [false,true])test('a late conflict-reload response cannot replace newer execution facts or unlock the draft: '+(sameVersion?'same version':'newer version'),async()=>{
  const pending=deferred();let reads=0;
  const base={...task('reload-race'),canEditRequirement:true,readOnly:false,requirementVersion:2};
  const f=fixture({getTask:async()=>{
    reads++;
    if(reads===1)return base;
    if(reads===2)return pending.promise;
    return {...base,requirementVersion:sameVersion?2:4,hasExecutionHistory:true,canEditRequirement:false};
  },patchTask:async()=>{throw Object.assign(Error('Version conflict'),{status:409});}});
  await f.api.open('reload-race');const form=editForm(f,'reload-race',assigneeSelect(''));f.click('[data-rq-edit]');
  form.elements.note.value='Keep the newer draft';f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  const save={disabled:false,hasAttribute:()=>false};f.active().querySelectorAll=()=>[save];
  f.click('[data-rq-reload]');await f.api.refresh('reload-race');
  assert.equal(save.disabled,true);
  pending.resolve({...base,requirementVersion:sameVersion?2:3});await new Promise(setImmediate);
  assert.equal(form.elements.note.value,'Keep the newer draft');assert.equal(save.disabled,true);
  assert.match(f.active().querySelector('[data-rq-error]').textContent,/未保存内容已保留/);
});

for(const sameVersion of [false,true])test('an earlier background response cannot replace an accepted conflict reload: '+(sameVersion?'same version':'newer version'),async()=>{
  const background=deferred();let reads=0;
  const base={...task('reverse-reload'),canEditRequirement:true,readOnly:false,requirementVersion:2};
  const executed={...base,requirementVersion:sameVersion?2:4,hasExecutionHistory:true,canEditRequirement:false};
  const f=fixture({getProjects:async()=>[],getTask:async()=>++reads===1?base:reads===2?background.promise:executed,
    patchTask:async()=>{throw Object.assign(Error('Version conflict'),{status:409});}});
  await f.api.open('reverse-reload');const form=editForm(f,'reverse-reload',assigneeSelect(''));f.click('[data-rq-edit]');
  form.elements.note.value='Keep reverse-order edits';f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  const refresh=f.api.refresh('reverse-reload');f.click('[data-rq-reload]');await new Promise(setImmediate);
  const select=f.active().querySelector('[data-rq-project-select]');assert.equal(select.disabled,true);
  background.resolve({...base,requirementVersion:sameVersion?2:3});await refresh;
  assert.equal(select.disabled,true);assert.equal(form.elements.note.value,'Keep reverse-order edits');
});

for(const sameVersion of [false,true])test('a later conflict-reload request may advance an earlier background snapshot: '+(sameVersion?'same version':'newer version'),async()=>{
  const background=deferred(),reload=deferred();let reads=0;
  const base={...task('ordered-reload'),canEditRequirement:true,readOnly:false,requirementVersion:2};
  const f=fixture({getProjects:async()=>[],getTask:async()=>++reads===1?base:reads===2?background.promise:reload.promise,
    patchTask:async()=>{throw Object.assign(Error('Version conflict'),{status:409});}});
  await f.api.open('ordered-reload');const form=editForm(f,'ordered-reload',assigneeSelect(''));f.click('[data-rq-edit]');
  form.elements.note.value='Keep ordered edits';f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  const refresh=f.api.refresh('ordered-reload');f.click('[data-rq-reload]');
  background.resolve({...base,requirementVersion:sameVersion?2:3});await refresh;
  reload.resolve({...base,requirementVersion:sameVersion?2:4,hasExecutionHistory:true,canEditRequirement:false});await new Promise(setImmediate);
  assert.equal(f.active().querySelector('[data-rq-project-select]').disabled,true);
  assert.equal(form.elements.note.value,'Keep ordered edits');assert.match(f.active().querySelector('[data-rq-error]').textContent,/未保存内容已保留/);
});

test('failed conflict recovery preserves edits and remains available for an explicit retry',async()=>{
  let reads=0;const writes=[];
  const base={...task('retry-reload'),canEditRequirement:true,readOnly:false,requirementVersion:2};
  const f=fixture({getTask:async()=>{
    reads++;if(reads===2)throw Error('Synthetic read failed');
    return reads===1?base:{...base,title:'Latest title',requirementVersion:3};
  },patchTask:async(_id,patch)=>{writes.push(patch);if(writes.length===1)throw Object.assign(Error('Version conflict'),{status:409});return {...base,...patch,requirementVersion:4};}});
  await f.api.open('retry-reload');const form=editForm(f,'retry-reload',assigneeSelect(''));f.click('[data-rq-edit]');
  form.elements.note.value='Keep retry edits';f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  f.click('[data-rq-reload]');await new Promise(setImmediate);
  assert.equal(form.elements.note.value,'Keep retry edits');assert.match(f.active().querySelector('[data-rq-error]').textContent,/Synthetic read failed/);
  f.click('[data-rq-reload]');await new Promise(setImmediate);assert.equal(reads,3);
  assert.equal(form.elements.note.value,'Keep retry edits');assert.equal(form.elements.title.value,'Latest title');assert.equal(writes.length,1);
  f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  assert.equal(writes[1].requirementVersion,3);assert.equal(writes[1].note,'Keep retry edits');
});

for(const switchedAccount of [false,true])test('pending conflict recovery cannot touch a replacement drawer: '+(switchedAccount?'account switch':'close'),async()=>{
  const pending=deferred();let oldReads=0;
  const f=fixture({getTask:async id=>id==='other'?task(id):++oldReads===1?{...task(id),canEditRequirement:true,requirementVersion:2}:pending.promise,
    patchTask:async()=>{throw Object.assign(Error('Version conflict'),{status:409});}});
  await f.api.open('old');const form=editForm(f,'old',assigneeSelect(''));f.click('[data-rq-edit]');
  form.elements.note.value='Old unsaved draft';f.active().listeners.submit({preventDefault(){},target:form});await new Promise(setImmediate);
  f.click('[data-rq-reload]');f.click('[data-rq-reload]');assert.equal(oldReads,2);
  if(switchedAccount)f.events['soduwork-data-scope-changed']();else f.api.close(true);
  await f.api.open('other');const drawer=f.active(),html=f.content().innerHTML;
  pending.resolve({...task('old'),canEditRequirement:true,requirementVersion:3});await new Promise(setImmediate);
  assert.equal(f.active(),drawer);assert.equal(f.content().innerHTML,html);assert.equal(form.elements.note.value,'Old unsaved draft');
});

test('save response after account change cannot update the store or reopen details', async () => {
  const pending = deferred(), updates = [];
  const f = fixture({getTask: async id => ({...task(id),canEditRequirement:true}),patchTask: () => pending.promise});
  f.context.Store = {applyServerEvent: event => updates.push(event)};
  await f.api.open('a'); const form = editForm(f,'a',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value = 'Old identity';
  f.active().listeners.submit({preventDefault(){},target:form});
  f.events['soduwork-data-scope-changed']();
  pending.resolve({...task('a'),note:'Old identity'}); await new Promise(setImmediate);
  assert.equal(updates.length,0); assert.equal(f.active(),undefined);
});

test('timed-out PATCH is confirmed by exact task read without retrying the write', async () => {
  let reads = 0, writes = 0;
  const confirmed = deferred();
  const f = fixture({getTask: async id => ++reads === 1 ? {...task(id),canEditRequirement:true,requirementVersion:1} : confirmed.promise,
    patchTask: async () => {writes++; throw new Error('请求超时');}});
  await f.api.open('a'); const form = editForm(f,'a',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value='Saved remotely';
  f.active().listeners.submit({preventDefault(){},target:form}); await new Promise(setImmediate);
  assert.equal(f.active().querySelector('[data-rq-save]').textContent,'正在确认保存结果…');
  const update = f.api.refresh('a');
  assert.match(f.content().innerHTML,/id="rqEditForm"/);
  confirmed.resolve({...task('a'),canEditRequirement:true,requirementVersion:2,note:'Saved remotely'});
  await update; await new Promise(setImmediate);
  assert.equal(writes,1); assert.equal(reads,4);
  assert.doesNotMatch(f.content().innerHTML,/id="rqEditForm"/);
  assert.ok(f.calls.some(row=>row[0]==='notice' && row[1]==='需求已保存'));
});

test('late background refresh after an unconfirmed timeout never prompts to discard the draft', async () => {
  const f = fixture({getTask: async id => ({...task(id),canEditRequirement:true,requirementVersion:1}),
    patchTask: async () => {throw new Error('请求超时');}});
  await f.api.open('a'); const form = editForm(f,'a',assigneeSelect(''));
  f.click('[data-rq-edit]'); form.elements.note.value='Keep this draft';
  f.active().listeners.submit({preventDefault(){},target:form}); await new Promise(setImmediate);
  await f.api.refresh('a');
  assert.equal(form.elements.note.value,'Keep this draft');
  assert.notEqual(f.active().querySelector('[data-rq-confirm]').hidden,false);
  assert.equal(f.active().querySelector('[data-rq-save]').textContent,'保存修改');
});

test('background refresh is coalesced and keeps the existing drawer without loading flashes', async () => {
  let reads=0, materialReads=0; const pending=deferred();
  const f=fixture({getTask: async id => ++reads===1 ? task(id) : pending.promise,
    listAttachments: async()=>{materialReads++;return [];}});
  await f.api.open('a'); const drawer=f.active(), content=f.content(); content.scrollTop=150;
  const first=f.api.refresh('a'), second=f.api.refresh('a');
  assert.equal(first,second); assert.equal(reads,2); assert.equal(materialReads,1);
  for (let index=0; index<20; index++) assert.equal(f.api.refresh('a'),first);
  assert.equal(reads,2, 'a burst cannot start parallel detail reads');
  assert.equal(f.active(),drawer); assert.doesNotMatch(content.innerHTML,/正在加载需求/);
  pending.resolve({...task('a'),note:'Updated remotely'}); await first;
  assert.equal(reads,3, 'the burst queues one latest read'); assert.equal(materialReads,2);
  assert.equal(f.active(),drawer); assert.equal(f.roots.length,1);
  assert.equal(content.scrollTop,150); assert.match(content.innerHTML,/Updated remotely/);
  assert.doesNotMatch(content.innerHTML,/正在加载需求/);
});

test('a save receipt invalidates earlier refreshes and preserves newer execution facts', async () => {
  const stale = deferred(); let reads=0;
  const base={...task('saved'),canEditRequirement:true,requirementVersion:1};
  const f=fixture({getTask:async()=>{
    reads++;
    if(reads===1)return base;
    if(reads===2)return stale.promise;
    return {...base,title:'Saved title',status:'doing',canEditRequirement:false,requirementVersion:3};
  },patchTask:async()=>({...base,title:'Saved title',requirementVersion:2})});
  await f.api.open('saved'); const update=f.api.refresh('saved');
  const form=editForm(f,'saved',assigneeSelect('')); f.click('[data-rq-edit]');
  form.elements.title.value='Saved title';
  f.active().listeners.submit({preventDefault(){},target:form}); await new Promise(setImmediate);
  assert.match(f.content().innerHTML,/Saved title/);
  stale.resolve({...base,title:'Stale response'}); await update;
  assert.equal(reads,3);
  assert.match(f.content().innerHTML,/Saved title/);
  assert.doesNotMatch(f.content().innerHTML,/Stale response/);
  assert.match(f.active().querySelector('[data-rq-header-meta]').textContent,/进行中/);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML,/data-rq-edit/);
});

for(const sameVersion of [false,true])test('an older save receipt cannot unlock execution facts already read by the drawer: '+(sameVersion?'same version':'newer version'), async () => {
  const pending=deferred();
  let value={...task('receipt-race'),canEditRequirement:true,requirementVersion:1};
  const f=fixture({getTask:async()=>({...value}),patchTask:()=>pending.promise});
  const accepted=[];
  f.context.tasks=[value];
  f.context.Store={acceptTaskSave:receipt=>{accepted.push(receipt);return receipt;}};
  await f.api.open('receipt-race');
  const form=editForm(f,'receipt-race',assigneeSelect('')); f.click('[data-rq-edit]');
  form.elements.note.value='Saved background'; form.elements.title.value='Saved title';
  f.active().listeners.submit({preventDefault(){},target:form});
  value={...value,title:'Saved title',status:'doing',canEditRequirement:false,requirementVersion:sameVersion?2:3};
  await f.api.refresh('receipt-race');
  pending.resolve({...value,status:'todo',canEditRequirement:true,requirementVersion:2});
  await new Promise(setImmediate);
  assert.match(f.active().querySelector('[data-rq-header-meta]').textContent,/进行中/);
  assert.doesNotMatch(f.active().querySelector('.rq-detail-footer').innerHTML,/data-rq-edit/);
  assert.equal(accepted.length,1); assert.equal(accepted[0].requirementVersion,sameVersion?2:3);
  assert.equal(accepted[0].canEditRequirement,false);
});

test('background refresh arriving after editing starts cannot replace the form', async()=>{
  let reads=0; const pending=deferred();
  const f=fixture({getTask:async id=>++reads===1?{...task(id),canEditRequirement:true}:pending.promise});
  await f.api.open('a'); const refresh=f.api.refresh('a');
  const form=editForm(f,'a',assigneeSelect('')); f.click('[data-rq-edit]'); form.elements.note.value='Keep draft';
  pending.resolve({...task('a'),note:'Remote value'}); await refresh;
  assert.equal(form.elements.note.value,'Keep draft');
  assert.match(f.content().innerHTML,/id="rqEditForm"/);
  assert.notEqual(f.active().querySelector('[data-rq-confirm]').hidden,false);
});

for (const count of [1,2,3,20]) test('requirement delivery preserves files and adds an archive only above two finals: '+count,async()=>{
  const f=fixture({listAttachments:async()=>[
    ...Array.from({length:count},(_,i)=>({id:'final-'+i,filename:'final-'+i+'.md',role:'output',sourceRef:'conversation:done',createdAt:10,evidenceMeta:{round:2}})),
    {id:'proof',filename:'proof.png',role:'verification',sourceRef:'verification:later',createdAt:20}
  ]});
  await f.api.open('threshold');const html=f.active().querySelector('#rqAttachments').innerHTML;
  assert.equal(html.includes('data-rq-bundle-download'),count>2);
  for (let i=0;i<count;i++) assert.ok(html.includes('data-rq-file-id="final-'+i+'"'));
  assert.ok(html.includes('data-rq-file-id="proof"'));
  assert.ok(!html.includes('历史轮次'));
});

test('stored Runner archives keep the same name as chat and never hide individual deliverables',async()=>{
  const f=fixture({listAttachments:async()=>[
    {id:'archive',filename:'完整产出-fixed.zip',role:'output',category:'primary'},
    {id:'final',filename:'Original-title.md',role:'output',category:'primary'},
    {id:'proof',filename:'verify.json',role:'output',category:'evidence'}
  ]});
  await f.api.open('same-names');
  const html=f.active().querySelector('#rqAttachments').innerHTML;
  assert.match(html,/完整产出-fixed\.zip/);assert.match(html,/Original-title\.md/);
  assert.doesNotMatch(html,/data-rq-bundle-download|Requirement same-names\.zip/);
  const output=html.split('data-rq-material-group="output"')[1];
  assert.doesNotMatch(output,/verify\.json/);
  assert.ok(output.indexOf('完整产出-fixed.zip')<output.indexOf('Original-title.md'));
});

test('archive downloads pin the displayed immutable delivery and reject a changed file set',async()=>{
  const downloads=[];
  let ids=['final-0','final-1'];
  const f=fixture({
    taskTrace:async()=>({delivery:{artifact:{id:'version-2'},manifest:{files:ids.map(id=>({id}))}}}),
    downloadArtifactsZip:async(...args)=>downloads.push(args)
  });
  await f.api.open('pinned');
  f.click('[data-rq-bundle-download]',{rqBundleIds:'["final-0","final-1"]'});
  await new Promise(setImmediate);
  assert.deepEqual(downloads,[['pinned','Requirement pinned','version-2']]);
  ids=['final-0','final-1','new-file'];
  f.click('[data-rq-bundle-download]',{rqBundleIds:'["final-0","final-1"]'});
  await new Promise(setImmediate);
  assert.equal(downloads.length,1);
  assert.match(f.active().querySelector('[data-rq-error]').textContent,/交付版本已变化/);
  assert.equal(f.active().querySelector('[data-rq-error]').hidden,false);
});

test('automatic bundle library actions use the same pinned files without deleting source attachments',async()=>{
  const saved=[];
  const f=fixture({taskTrace:async()=>({delivery:{artifact:{id:'v2'},manifest:{files:[{id:'a'},{id:'b'}]}}}),
    downloadArtifactsZip:async()=>({ok:true})});
  f.context.LibraryTransfer={saveOutput:async(ref,file)=>{saved.push(file);return true;}};
  await f.api.open('bundle');
  f.click('[data-rq-bundle-library]',{rqBundleIds:'["a","b"]'});
  await new Promise(setImmediate);
  assert.equal(saved.length,1); assert.equal(saved[0].artifactVersionId,'v2');
  assert.equal(saved[0].taskId,'bundle'); assert.equal(saved[0].deliveryBundle,true);
  assert.deepEqual(Array.from(saved[0].attachmentIds),['a','b']);
  f.click('[data-rq-bundle-library]',{rqBundleIds:'["old"]'});
  await new Promise(setImmediate);
  assert.equal(saved.length,1);
});

test('the automatic ZIP download is available without inflating the file count', async () => {
  const f = fixture({listAttachments: async () => ['a.csv', 'b.md', 'check.py'].map(filename => ({
    id: filename, filename, role: 'output', sourceRef: 'conversation:current',
  }))});
  await f.api.open('file-count');
  const html = f.active().querySelector('#rqAttachments').innerHTML;
  assert.match(html, /交付物 · 3 份/);
  assert.match(html, /data-rq-bundle-download/);
  assert.match(html, /data-rq-download="check\.py"/);
});
