
'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), os = require('node:os');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, getRunnerSessionDetails } = require('../main/agent-runtime/runner-adapter');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test('verified Kimi cleanup is a stopped turn while its real tool failure stays visible', async t => {
  const reason = '后台工具收尾超过时限，本轮已停止；工具回执已保存，可以继续对话。';
  const rows = [
    { seq: 1, kind: 'do', callId: 'cleanup-call', tool: 'Bash', arguments: { command: 'sleep 120' } },
    { seq: 2, kind: 'out', callId: 'cleanup-call', tool: 'Bash', text: 'SoduWork prompt cleanup deadline', isError: true },
  ];
  for (const [adapterId, status, text, expected] of [
    ['kimi', 'stopped', reason, 'aborted'],
    ['kimi', 'failed', reason, 'unreachable'],
    ['kimi', 'stopped', 'Actual provider error', 'unreachable'],
    ['dsh', 'stopped', reason, 'unreachable'],
  ]) {
    const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime(adapterId),
      modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
      runnerRuntime: { async rpc(op) {
        return op === 'job.session' ? { ok: true, data: { status, error: text,
          failureKind: 'tool_cleanup_deadline', items: rows } } : { ok: true, data: { ok: true } };
      } },
    });
    const session = await adapter.resumeSession({ native: { runner: { openOptions: {
      cwd: os.tmpdir(), resumePath: 'typed-cleanup-' + adapterId + '-' + status + '-' + expected } } } });
    t.after(() => session.dispose());
    const handle = getRunnerSessionDetails(session).handle;
    for (let n = 0; n < 300 && handle.snapshot().tools.length < 1; n++) await delay(10);
    const snapshot = handle.snapshot();
    assert.equal(snapshot.status, expected);
    assert.equal(snapshot.statusText, text);
    assert.equal(snapshot.tools[0].state, 'error');
    assert.equal(snapshot.tools[0].isError, true);
    assert.equal(snapshot.execution.recoveryRequired, false);
  }
});
test('a real native failure supersedes an earlier model-error preview cancellation', async t => {
  const rows = [
    { seq: 1, kind: 'do', callId: 'same-call', tool: 'Write' },
    { seq: 2, kind: 'out', callId: 'same-call', tool: 'Write', state: 'cancelled',
      cancelReason: 'model-error', isError: false },
    { seq: 3, kind: 'out', callId: 'same-call', tool: 'Write', text: 'Actual native failure', isError: true },
  ];
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime('dsh'),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      return op === 'job.session' ? { ok: true, data: { status: 'done', items: rows } } : { ok: true, data: { ok: true } };
    } },
  });
  const session = await adapter.resumeSession({ native: { runner: { openOptions: {
    cwd: os.tmpdir(), resumePath: 'model-error-actual-failure' } } } });
  t.after(() => session.dispose());
  const handle = getRunnerSessionDetails(session).handle;
  for (let n = 0; n < 300 && handle.snapshot().tools[0]?.state !== 'error'; n++) await delay(10);
  const tool = handle.snapshot().tools[0];
  assert.equal(tool.state, 'error');
  assert.equal(tool.isError, true);
  assert.equal(tool.cancelReason, undefined);
  assert.equal(tool.result, 'Actual native failure');
});
for (const adapterId of ['qwen', 'opencode', 'codex-harness', 'dsh'])
for (const reason of ['access-change', 'output-limit', 'model-error']) test(adapterId + ' preserves ' + reason + ' as neutral across live and archived projection', async t => {
  let phase = 0;
  const rows = [
    { seq: 1, kind: 'user', text: 'fixture' },
    { seq: 2, kind: 'do', callId: 'withdrawn', tool: 'Run command', arguments: { command: 'fixture' } },
    { seq: 3, kind: 'out', callId: 'withdrawn', tool: 'stderr', text: 'Original permission response',
      state: 'cancelled', cancelReason: reason, isError: false },
    { seq: 4, kind: 'do', callId: 'failed', tool: 'Run command', arguments: { command: 'fixture' } },
    { seq: 5, kind: 'out', callId: 'failed', text: 'Genuine failure', isError: true,
      state: 'cancelled', cancelReason: reason }
  ];
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec: catalog.runtime(adapterId),
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'fixture' } }) },
    runnerRuntime: { async rpc(op) {
      if (op === 'job.session') return { ok: true, data: { status: phase ? 'done' : 'running', items: rows } };
      return { ok: true, data: { ok: true } };
    } }
  });
  const options = { native: { runner: { openOptions: { cwd: os.tmpdir(), resumePath: 'access-cancel-' + adapterId + '-' + reason } } } };
  const sessions = [];
  t.after(async () => { for (const session of sessions) await session.dispose(); });
  for (phase = 0; phase < 2; phase++) {
    const session = await adapter.resumeSession(options); sessions.push(session);
    const handle = getRunnerSessionDetails(session).handle;
    for (let n = 0; n < 300 && handle.snapshot().tools.length < 2; n++) await delay(10);
    const [cancelled, failed] = handle.snapshot().tools;
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.cancelReason, reason);
    assert.equal(cancelled.isError, false);
    assert.equal(cancelled.result, 'Original permission response');
    assert.equal(failed.state, 'error');
    assert.equal(failed.isError, true);
    assert.equal(failed.cancelReason, undefined);
    await session.dispose();
  }
});
