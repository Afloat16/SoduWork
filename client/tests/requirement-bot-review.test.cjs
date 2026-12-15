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

const source = fs.readFileSync(require.resolve('../components/requirements/requirement-bot-review.js'), 'utf8');
function fixture(t) {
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
  const opened = [], sent = [], released = [], writes = [], listeners = {};
  const app = { getPath: () => cwd };
  const handle = { cwd, sessionId: 'review-chat', adapterId: 'pi', taskRef: task.id };
  const request = async (_identity, route, body) => {
    if (!body) { assert.equal(route, '/tasks/ticket/acceptance-context'); return packet; }
    writes.push({ route, body });
    return { ok: true, verdict: 'pending', closed: false };
  };
  const sessions = {
    async open(options) {
      opened.push(options);
      const selection = await acceptance.attach(app, handle, { ...options, resumed: false }, identity);
      return { ok: true, ref: 'ref', sessionId: handle.sessionId, adapterId: 'pi', acceptanceSession: selection,
        snapshot: { accessPolicy: { mode: options.accessMode } } };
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
  const window = { crypto, SoduWorkAPI: { getAcceptanceContext: async () => packet },
    soduWorkAPI: { conversationSession: sessions, accessPreferences: { get: async () => preference } },
    addEventListener: (name, fn) => { listeners[name] = fn; } };
  vm.runInNewContext(source, { window });
  return { bot: window.RequirementBotReview, task, packet, preference, sessions, opened, sent, released, writes,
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

test('a repository-free review opens one isolated Pi session and only a complete report can cast a vote', async t => {
  const f = fixture(t);
  const start = f.bot.run(f.task);
  assert.equal(f.bot.run(f.task), start);
  const reply = await start;
  assert.ok(reply.ok, reply.reason);
  assert.equal(reply.sessionId, 'review-chat');
  assert.equal(f.opened.length, 1);
  assert.equal(f.opened[0].accessMode, 'standard');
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

test('read-only devices, lost rights, human gates, and changed versions stop before a session opens', async t => {
  for (const change of [{ canDecide: false }, { criteria: [] }, { approvalId: 'new-approval' },
    { artifactVersionId: 'new-version' }, { requirementVersion: 8 }, { requirementTimelineRevision: '' },
    { readiness: { canApprove: false } }, { readiness: { canApprove: true, requiresHumanConfirmation: true } }]) {
    const f = fixture(t);
    Object.assign(f.packet, change);
    assert.equal((await f.bot.run(f.task)).ok, false);
    assert.equal(f.opened.length, 0);
  }
  const f = fixture(t);
  f.preference.mode = 'readonly';
  assert.equal((await f.bot.run(f.task)).ok, false);
  assert.equal(f.opened.length, 0);
});

test('account changes, a paused queue, and stale delivery bindings never start an unguarded turn', async t => {
  for (const phase of ['account', 'pause', 'binding', 'timeline', 'artifact', 'ack']) {
    const f = fixture(t);
    let current = true;
    const open = f.sessions.open;
    f.sessions.open = async options => {
      const reply = await open(options);
      if (phase === 'account') f.listeners['soduwork-data-scope-changed']();
      if (phase === 'pause') current = false;
      if (phase === 'binding') reply.acceptanceSession = null;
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
