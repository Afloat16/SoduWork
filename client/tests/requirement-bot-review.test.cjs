'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const acceptance = require('../main/conversation/acceptance-session');
const { prepare } = require('../main/pi-session/acceptance-turn');
const catalog = require('../main/agent-runtime/runtime-catalog');

const source = fs.readFileSync(require.resolve('../components/requirements/requirement-bot-review.js'), 'utf8');
const coordinator = fs.readFileSync(require.resolve('../components/requirements/requirement-bots.js'), 'utf8');
const panel = fs.readFileSync(require.resolve('../components/requirements/requirement-bot-panel.js'), 'utf8');
function fixture(t, receipt = { ok: true, verdict: 'pending', closed: false }) {
  const task = { id: 'ticket', status: 'doing', title: '检查报告', requirementStage: 'reviewing', canReview: true,
    reviewArtifactId: 'fixed-artifact', reviewRequestId: 'request', requirementVersion: 7 };
  const packet = { task, approvalId: task.reviewRequestId, artifactVersionId: task.reviewArtifactId,
    requirementVersion: 7, requirementTimelineRevision: 'a'.repeat(64),
    artifact: { id: 'fixed-artifact', kind: 'files' }, canDecide: true,
    readiness: { canApprove: true, requiresHumanConfirmation: false },
    criteria: [{ id: 'c1', label: '满足字数' }], attachmentIds: ['file-1'] };
  const preference = { ok: true, mode: 'full' };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-review-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const now = Math.floor(Date.now() / 1000);
  const identity = { clientId: 'desktop', hub: 'https://hub.example.test',
    session: Buffer.from(JSON.stringify({ typ: 'device', uid: 'reviewer', cid: 'desktop', iat: now - 1, exp: now + 600 }))
      .toString('base64url') + '.' + '0'.repeat(64) };
  const probes = [], opened = [], sent = [], released = [], writes = [], listeners = {};
  const app = { getPath: () => cwd };
  const handle = { cwd, sessionId: 'review-chat', adapterId: 'pi', taskRef: task.id };
  const request = async (_identity, route, body) => {
    if (!body) { assert.equal(route, '/tasks/ticket/acceptance-context'); return packet; }
    writes.push({ route, body });
    return receipt;
  };
  const sessions = {
    async probe(adapterId) {
      probes.push(adapterId);
      return { ok: true, accessControl: catalog.runtime(adapterId)?.accessControl };
    },
    async open(options) {
      opened.push(options);
      handle.adapterId = options.adapterId;
      const accessControl = catalog.runtime(handle.adapterId)?.accessControl;
      handle.snapshot = () => ({ accessPolicy: { mode: options.accessMode }, accessControl });
      const selection = await acceptance.attach(app, handle, { ...options, resumed: false }, identity);
      return { ok: true, ref: 'ref', sessionId: handle.sessionId, adapterId: handle.adapterId, acceptanceSession: selection,
        accessControl, snapshot: handle.snapshot() };
    },
    async send(ref, text, files, options) {
      const selected = acceptance.assertTask(handle, options.taskId);
      const turn = await prepare({ identity, taskId: options.taskId, turnId: options.submissionId,
        instruction: text, requested: selected, runtime: { handle }, request });
      sent.push({ ref, text, files, options, turn });
      return { ok: true, accepted: true };
    },
    async release(ref) { released.push(ref); },
  };
  const window = { crypto, Requirements: require('../core/requirements'),
    ChatPluginMentionModel: require('../components/panels/chat-plugin-mention-model'),
    SoduWorkAPI: { getAcceptanceContext: async () => packet,
    pluginCatalog: async () => ({ items:[{ pluginId:'checker', personal:true, name:'Checker' }] }),
    clientId: 'desktop', clientAuthSnapshot: () => ({ user: { id: 'reviewer' } }) },
    soduWorkAPI: { conversationSession: sessions, accessPreferences: { get: async () => preference } },
    addEventListener: (name, fn) => { listeners[name] = fn; } };
  vm.runInNewContext(coordinator, { window });
  vm.runInNewContext(source, { window });
  vm.runInNewContext(panel, { window });
  const status = (tasks, jobs = [], mode = 'review') => window.RequirementBotPanel.status(mode, tasks, jobs, 'pi');
  return { bot: window.RequirementBotReview, queue: window.RequirementBots,
    status, task, packet, preference, sessions, probes, opened, sent, released, writes,
    app, handle, identity, listeners };
}

test('only assigned formal reviews are eligible and IDs rotate with the ticket or artifact', t => {
  const { bot, task } = fixture(t);
  assert.ok(bot.eligible(task));
  assert.equal(bot.key(task), bot.key({ ...task, updatedAt: 92 }));
  assert.notEqual(bot.key(task), bot.key({ ...task, reviewRequestId: 'new-request' }));
  assert.notEqual(bot.key(task), bot.key({ ...task, reviewArtifactId: 'new-version' }));
  for (const change of [{ canReview: false }, { archivedAt: 1 }, { status: 'cancel' }, { reviewedAt: 20 },
    { requirementStage: 'delivered' }, { issueDeliveryAwaitingMerge: true }, { reviewRequestId: 'direct:ticket' },
    { reviewRequestId: '' }, { reviewArtifactId: '' }]) assert.equal(bot.eligible({ ...task, ...change }), false);
});

test('the enabled review panel distinguishes idle, unassigned, manual and merge gates without starting work', async t => {
  const { bot, task, opened, status } = fixture(t);
  const unassigned = { ...task, requirementStage: 'delivering', canReview: false,
    workRouting: { conversationTurn: { deliveryIssue: { code: 'review_unassigned' } } } };
  assert.match(status([]), /暂无分配给我的验收单/);
  assert.match(status([unassigned]), /未指定验收人/);
  assert.match(status([{ ...unassigned, reviewSubmission: { ok: true } }]), /暂无分配给我的验收单/);
  const merge = { ...task, issueDeliveryAwaitingMerge: true, canReview: false };
  assert.match(status([merge]), /合并审批/);
  assert.match(status([{ ...merge, reviewedAt: 42 }]), /合并审批/);
  assert.match((await bot.run(merge)).reason, /合并审批/);
  const direct = { ...task, status: 'done', requirementStage: 'delivered', reviewRequestId: '' };
  assert.match(status([direct]), /手动验收/);
  assert.equal(opened.length, 0);
});

test('review panel counts only live tickets, surfaces a blocked reason and never counts a send as completion', t => {
  const { status, task, queue } = fixture(t);
  const key = queue.keyFor('review', task);
  queue.reason = value => value === key ? '请先补充验收标准' : '';
  const job = { mode: 'review', key };
  assert.match(status([task]), /1 项待启动/);
  assert.match(status([task], [{ ...job, status: 'starting' }]), /启动中/);
  assert.match(status([task], [{ ...job, status: 'started' }]), /已发起 1 项/);
  assert.match(status([task], [{ ...job, status: 'blocked' }]), /补充验收标准/);
  assert.match(status([task], [{ ...job, status: 'canceled' }]), /已取消/);
  assert.match(status([{ ...task, reviewArtifactId: 'new-version' }], [{ ...job, status: 'blocked' }]), /1 项待启动/);
});

test('execution status distinguishes an empty queue from an unavailable runtime or project workflow', t => {
  const { status, queue } = fixture(t);
  const task = { id: 'claimed', claimedByMe: true, assigneeUserId: 'reviewer', ownerClientId: 'desktop',
    status: 'todo', requirementStage: 'ready', requirementVersion: 3, origin: 'github_issue',
    projectId: 'p', repoId: 'r', repositoryIssue: { catalogId: 'source' } };
  const key = queue.keyFor('execute', task);
  const job = { key, mode: 'execute', status: 'blocked' };
  assert.match(status([], [], 'execute'), /暂无.*认领/);
  assert.match(status([{ ...task, repoId: '' }], [], 'execute'), /交付方式/);
  assert.match(status([task], [], 'execute'), /待启动/);
  const pending = {...job, status:'waiting', preflightCode:'BRANCH_UNAVAILABLE', retryAt:Date.now()+30000};
  assert.match(status([task], [pending], 'execute'), /远端分支.*自动重试/);
  assert.match(status([task], [{...job,preflightCode:'ISSUE_CLOSED'}], 'execute'), /Issue 已关闭/);
  queue.reason = () => '所选底座未就绪，请检查安装和登录状态';
  assert.match(status([task], [job], 'execute'), /所选底座未就绪/);
  queue.reason = () => '';
  task.workRouting = { issueDelivery: { state: 'pending', detail: '项目尚未配置可运行的人工验收合并流程' } };
  assert.match(status([task], [job], 'execute'), /项目尚未配置/);
});

test('a manual-only artifact or changed merge gate is explained before opening a runtime', async t => {
  for (const [patch, expected] of [
    [{ artifact: { id: 'fixed-artifact', kind: 'manual', manifest: { manual: true } } }, /手动验收/],
    [{ task: { id: 'ticket', issueDeliveryAwaitingMerge: true } }, /合并审批/],
    [{ readiness: { canApprove: false, blockers: ['固定成果'] } }, /固定成果/],
  ]) {
    const f = fixture(t);
    Object.assign(f.packet, patch);
    assert.match((await f.bot.run(f.task)).reason, expected);
    assert.equal(f.opened.length, 0);
    assert.equal(f.writes.length, 0);
  }
});

test('a repository-free review opens one isolated Pi session and only a complete report can cast a vote', async t => {
  const f = fixture(t);
  f.preference.mode = 'readonly';
  const start = f.bot.run(f.task);
  assert.equal(f.bot.run(f.task), start);
  const reply = await start;
  assert.ok(reply.ok, reply.reason);
  assert.equal(reply.sessionId, 'review-chat');
  assert.equal(f.opened.length, 1);
  assert.deepEqual(f.probes, ['pi']);
  assert.equal(f.opened[0].adapterId, 'pi');
  assert.equal(f.opened[0].accessMode, 'full');
  assert.equal(f.opened[0].requirementBotMode, 'review');
  assert.equal(f.opened[0].cwd, undefined);
  assert.equal(f.opened[0].chatId, undefined);
  assert.deepEqual(f.released, ['ref']);
  assert.equal(f.sent.length, 1);
  const { turn } = f.sent[0];
  assert.deepEqual(turn.attachmentIds, ['file-1']);
  assert.equal(turn.acceptanceOnly, true);
  await turn.beforeTurn();
  assert.equal(f.writes.length, 0);
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', checks: [] }));
  await assert.rejects(turn.afterTurn('completed'));
  assert.equal(f.writes.length, 0);
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '计数通过',
    checks: [{ criterion: 'c1', result: 'pass', evidence: '复核摘要为 103 字' }] }));
  const result = await turn.afterTurn('completed');
  assert.equal(result.closed, false);
  await turn.afterTurn('completed');
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].route, '/tasks/ticket/auto-review');
  assert.equal(f.writes[0].body.artifactVersionId, f.task.reviewArtifactId);
  assert.equal(f.writes[0].body.requirementTimelineRevision, f.packet.requirementTimelineRevision);
  assert.equal(f.task.status, 'doing');
});

test('a Runner review keeps its selected adapter through restoration and the Hub report', async t => {
  const f = fixture(t, { ok: true, verdict: 'rejected', closed: false }), adapterId = 'codex-harness';
  const result = await f.bot.run(f.task, { adapterId, accessMode:'standard', pluginId:'checker' });
  assert.ok(result.ok, result.reason);
  assert.deepEqual(f.probes, [adapterId]);
  assert.equal(f.opened[0].adapterId, adapterId);
  assert.equal(f.opened[0].accessMode, 'standard');
  assert.equal(f.opened[0].requirementBotPluginId, 'checker');
  assert.deepEqual(structuredClone(f.sent[0].options.plugins), [{pluginId:'checker'}]);
  const restored = { sessionId: f.handle.sessionId };
  await acceptance.attach(f.app, restored, { resumed: true }, f.identity);
  assert.equal(restored.acceptanceSession.acceptanceAdapterId, adapterId);
  const { turn } = f.sent[0];
  await turn.beforeTurn();
  const snapshot = f.handle.snapshot();
  f.handle.snapshot = () => ({ ...snapshot, activePlugins: ['checker'] });
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'reject', summary: '字数不足', pluginId: 'from-report',
    checks: [{ criterion: 'c1', result: 'fail', evidence: '正文仅 20 字' }] }));
  assert.equal((await turn.afterTurn('completed')).verdict, 'rejected');
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].body.report.verdict, 'reject');
  assert.equal(f.writes[0].body.execution.agent, adapterId);
  assert.equal(f.writes[0].body.execution.pluginId, 'checker');
  assert.equal(f.writes[0].body.artifactVersionId, f.task.reviewArtifactId);
});

test('invalid, unavailable, unsupported and unauthenticated choices do not fall back to Pi', async t => {
  for (const adapterId of ['freehand', '', null, 'local:pi', 'nonexistent']) {
    const f = fixture(t);
    assert.equal((await f.bot.run(f.task, { adapterId })).ok, false);
    assert.equal(f.opened.length, 0);
    assert.equal(f.probes.includes('pi'), false);
  }
  for (const change of [{ ok: false }, { authStatus: 'unknown' }, { state: 'unauthed' },
    { accessControl: null }, { accessControl: { supported: true, modes: ['full'] } }]) {
    const f = fixture(t), probe = f.sessions.probe;
    f.sessions.probe = async id => ({ ...await probe(id), ...change });
    assert.equal((await f.bot.run(f.task, { adapterId: 'qwen' })).ok, false);
    assert.equal(f.opened.length, 0);
  }
});

test('an authorized switch between standard and full permits submission of the same fixed review', async t => {
  for (const mode of ['standard','full']) {
    const f = fixture(t);
    const reply = await f.bot.run(f.task, { accessMode:mode });
    assert.ok(reply.ok, reply.reason);
    const { turn } = f.sent[0];
    const view = f.handle.snapshot();
    view.nextAccessPolicy = {mode: mode === 'full' ? 'standard' : 'full'};
    f.handle.snapshot = () => view;
    await turn.beforeTurn();
    view.accessPolicy = view.nextAccessPolicy;
    delete view.nextAccessPolicy;
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict:'approve', summary:'通过',
      checks:[{criterion:'c1',result:'pass',evidence:'复核摘要为 103 字'}] }));
    await turn.afterTurn('completed');
    assert.equal(f.writes.length,1);
  }
});

test('runtime drift or readonly access invalidates unattended authorization before execution and report submission', async t => {
  for (const state of ['adapter', 'policy', 'pending', 'unsupported']) {
    const f = fixture(t);
    const result = await f.bot.run(f.task, { adapterId: 'qwen' });
    assert.ok(result.ok, result.reason);
    const { turn } = f.sent[0];
    const view = f.handle.snapshot();
    if (state === 'adapter') f.handle.adapterId = 'pi';
    if (state === 'policy') view.accessPolicy.mode = 'readonly';
    if (state === 'pending') view.nextAccessPolicy = { mode: 'readonly' };
    if (state === 'unsupported') view.accessControl = { supported: false };
    f.handle.snapshot = () => view;
    await assert.rejects(turn.beforeTurn(), /验收底座或权限已变化/);
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '通过',
      checks: [{ criterion: 'c1', result: 'pass', evidence: '复核摘要为 103 字' }] }));
    await assert.rejects(turn.afterTurn('completed'), /验收底座或权限已变化/);
    assert.equal(f.writes.length, 0);
  }
});

test('a code review never starts a merge and keeps the fixed version when restored', async t => {
  const f = fixture(t);
  Object.assign(f.task, { projectId: 'p', repoId: 'r' });
  f.packet.artifact.kind = 'code';
  f.packet.attachmentIds = [];
  const result = await f.bot.run(f.task);
  assert.equal(result.ok, true, result.reason);
  assert.equal(f.opened[0].repoId, undefined);
  const restored = { sessionId: f.handle.sessionId };
  await acceptance.attach(f.app, restored, { resumed: true }, f.identity);
  assert.equal(restored.acceptanceSession.acceptanceArtifactId, f.task.reviewArtifactId);
  await assert.rejects(acceptance.attach(f.app, restored, { resumed: true, acceptanceArtifactId: 'v2' }, f.identity));
  f.task.issueDeliveryAwaitingMerge = true;
  await assert.rejects(f.sent[0].turn.beforeTurn());
  assert.equal(f.writes.length, 0);
});

test('assigned Issue reviews use Hub criteria and report the actual merge, delivery or voting gate', async t => {
  for (const [state, receipt, expected] of [
    ['candidate', { verdict: 'approved', closed: false, taskBlocked: {
      reason: '验收已通过，但成果还满足不了办结门禁，任务暂不办结', blockers: [{ code: 'merge_pending', title: '代码尚未合并' }] } }, /代码尚未合并/],
    ['merged', { verdict: 'approved', closed: false, taskBlocked: {
      reason: '验收已通过，任务等待项目工作流的下一步', blockers: [] } }, /等待项目工作流/],
    ['merged', { verdict: 'approved', closed: true }, /验收通过，任务状态已更新/],
    ['candidate', { verdict: 'pending', closed: false }, /等待其余验收人确认/],
  ]) {
    const f = fixture(t, { ok: true, ...receipt }), messages = [];
    f.handle.appendTaskMessage = (_role, message) => messages.push(message);
    Object.assign(f.task, { origin: 'github_issue', projectId: 'p', repoId: 'r', acceptanceCriteria: [] });
    const commit = 'b'.repeat(40);
    const ref = { kind: 'commit', ref: 'artifact:fixed-artifact:commit', fingerprint: commit };
    Object.assign(f.packet, {
      artifact: { id: f.task.reviewArtifactId, kind: 'code', state, commit,
        manifest: state === 'merged' ? { mergeCommit: 'd'.repeat(40) } : {} },
      attachmentIds: [], attachments: [], evidenceRefOptions: [ref],
      criteria: [{ id: 'criterion-1', label: '文档包含示例' }],
      evidence: [{ kind: 'commit', id: ref.ref, value: commit, verification: { state: 'passed' } }],
    });
    const reply = await f.bot.run(f.task);
    assert.ok(reply.ok, reply.reason);
    const { turn } = f.sent[0];
    assert.ok(turn.text.includes(commit));
    assert.match(turn.text, /文档包含示例/);
    await turn.beforeTurn();
    assert.equal(f.writes.length, 0);
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核对变更',
      checks: [{ criterion: 'criterion-1', result: 'pass', evidence: 'README 第 2 行为完整示例', evidenceRefs: [ref] }] }));
    await turn.afterTurn('completed');
    assert.deepEqual(f.writes.map(row => row.route), ['/tasks/ticket/auto-review']);
    assert.equal(f.writes[0].body.approvalId, f.task.reviewRequestId);
    assert.deepEqual(f.writes[0].body.report.checks[0].evidenceRefs, [ref]);
    assert.match(messages[0], expected);
    if (receipt.verdict !== 'pending') assert.doesNotMatch(messages[0], /等待其余验收人确认/);
  }
});

test('invalid bot permission, lost rights, human gates, and changed versions stop before a session opens', async t => {
  for (const change of [{ canDecide: false }, { criteria: [] }, { approvalId: 'new-approval' },
    { artifactVersionId: 'new-version' }, { requirementVersion: 8 }, { requirementTimelineRevision: '' },
    { readiness: { canApprove: false } }, { readiness: { canApprove: true, requiresHumanConfirmation: true } }]) {
    const f = fixture(t);
    Object.assign(f.packet, change);
    assert.equal((await f.bot.run(f.task)).ok, false);
    assert.equal(f.opened.length, 0);
  }
  const f = fixture(t);
  assert.equal((await f.bot.run(f.task, {accessMode:'readonly'})).ok, false);
  assert.equal(f.opened.length, 0);
});

test('account changes, a paused queue, and stale delivery bindings never start an unguarded turn', async t => {
  for (const phase of ['account', 'pause', 'binding', 'timeline', 'artifact', 'ack', 'adapter', 'reused']) {
    const f = fixture(t);
    let current = true;
    const open = f.sessions.open;
    f.sessions.open = async options => {
      const reply = await open(options);
      if (phase === 'account') f.listeners['soduwork-data-scope-changed']();
      if (phase === 'pause') current = false;
      if (phase === 'binding') reply.acceptanceSession = null;
      if (phase === 'adapter') reply.adapterId = 'qwen';
      if (phase === 'reused') reply.resumed = true;
      if (phase === 'timeline') f.packet.requirementTimelineRevision = 'b'.repeat(64);
      if (phase === 'artifact') f.packet.artifactVersionId = 'other';
      return reply;
    };
    if (phase === 'ack') f.sessions.send = async () => ({ ok: false, accepted: false, reason: 'offline' });
    assert.equal((await f.bot.run(f.task, { isCurrent: () => current })).ok, false, phase);
    assert.equal(f.sent.length, 0, phase);
    assert.deepEqual(f.released, ['ref']);
    assert.equal(f.writes.length, 0, phase);
  }
});
