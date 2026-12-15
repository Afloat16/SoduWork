'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const history = require('../main/conversation/controlled-only-requirement-history.cjs');
const access = require('../main/conversation/history-access');
const { runnerRefForDispatch } = require('../main/agent-runtime/runner-adapter');
const { scope } = require('../main/platform-connections/runtime.cjs');
const { journalPath } = require('../main/conversation/task-output-journal');
const { window } = require('../main/conversation/requirement-history-preview.cjs');

function identity(uid) {
  const at = Math.floor(Date.now() / 1000);
  return { hub: 'https://fixture.invalid', clientId: 'device',
    session: Buffer.from(JSON.stringify({ typ: 'device', uid, cid: 'device', iat: at - 10, exp: at + 3600 }))
      .toString('base64url') + '.' + 'a'.repeat(64) };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-controlled-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root };
  const user = identity('account-a');
  const taskId = 'requirement-a';
  const nativeDispatchId = 'chat:chat-host:codex';
  const id = runnerRefForDispatch(nativeDispatchId);
  const key = crypto.createHash('sha256').update(id).digest('hex');
  const row = { id, nativeDispatchId, adapterId: 'codex', nativeSessionStarted: false, title: '',
    taskId, taskBindings: [{ taskId }], count: 3, state: 'idle',
    creator: { account: 'account-a', hub: user.hub }, historyProtection: 'account' };
  const outputId = 'task:' + taskId + ':worker:call:one';
  const sourceAgent = { agentId: 'qwen', runId: 'worker' };
  const rows = [
    { after: 0, kind: 'message', role: 'user', text: 'Start the requirement', taskId, sentAt: 100 },
    { after: 0, kind: 'tool', taskId, event: { type: 'tool_execution_start', toolCallId: outputId,
      toolName: 'read', args: { path: 'check.txt' }, sourceAgent, at: 200 } },
    { after: 0, kind: 'tool', taskId, event: { type: 'tool_execution_end', toolCallId: outputId,
      result: { content: [{ type: 'text', text: 'verified' }] }, sourceAgent, at: 300 } },
    { after: 0, kind: 'message', role: 'assistant', text: 'Delivered', taskId, sourceAgent,
      taskOutputKey: 'task:' + taskId + ':worker:2', completedAt: 400 },
  ];
  const writeRecord = (directory, data) => {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
    const file = path.join(root, directory, key + '.json');
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const owner = scope(user);
  const partition = writeRecord('requirement-chat-partitions', { version: 1, logicalId: id,
    ordinaryId: 'rq-ordinary-' + key, owner, hub: user.hub });
  writeRecord('session-memory-bindings', { version: 1, owner, ids: [], historyProtection: 'account' });
  const file = journalPath(app, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = values => fs.writeFileSync(file, values.map(value => JSON.stringify(value) + '\n').join(''));
  write(rows);
  const captured = access.actor(app, user);
  let current = captured;
  return { app, row, root, file, partition, write, rows, user, outputId,
    actor(next) { current = access.actor(app, next); },
    open: (value = row) => history.open({ app, row: value, captured, currentActor: () => current }) };
}

test('replays an owner-bound journal for an unstarted Runner host with the original tool and engine order', t => {
  const f = fixture(t), opened = f.open();
  assert.ok(opened);
  assert.deepEqual(opened.body.snapshot.messages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual(opened.body.snapshot.messages[1].sourceAgent, { agentId: 'qwen', runId: 'worker' });
  assert.equal(opened.body.snapshot.tools[0].id, f.outputId);
  assert.equal(opened.body.snapshot.tools[0].after, 0);
  assert.equal(opened.body.snapshot.tools[0].result, 'verified');
  assert.equal(window(opened.body, 1).items[0].blocks[0].text, 'Delivered');
  assert.equal(window(opened.body, 1, 1).items[0].historyTools[0].id, f.outputId);
  opened.verify();
  f.write([...f.rows, { ...f.rows.at(-1), text: 'Amended' }]);
  assert.throws(() => opened.verify(), { code: 'REQUIREMENT_PREVIEW_CHANGED' });
});

test('rejects foreign tasks, evidence of native execution and unowned or changed archives', t => {
  const f = fixture(t);
  assert.equal(f.open({ ...f.row, nativeSessionStarted: true }), null);
  assert.equal(f.open({ ...f.row, nativeDispatchId: 'chat:chat-other:codex' }), null);
  const native = path.join(f.root, 'runner', 'data', 'local-runs', f.row.id);
  fs.mkdirSync(native, { recursive: true });
  assert.equal(f.open(), null);
  fs.rmdirSync(native);
  f.write([...f.rows, { ...f.rows[0], after: 1 }]);
  assert.equal(f.open(), null);
  f.write([...f.rows, { ...f.rows[0], taskId: 'unbound' }]);
  assert.equal(f.open(), null);
  f.write(f.rows);
  const opened = f.open();
  f.actor(identity('account-b'));
  assert.throws(() => opened.verify(), /原账号/);
  assert.throws(() => f.open(), /原账号/);
  f.actor(f.user);
  fs.unlinkSync(f.partition);
  assert.equal(f.open(), null);
});
