'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const lifecycle = require('../main/pi-session/tool-lifecycle');
const { createTurnQueue } = require('../main/pi-session/turn-queue');

const cwd = os.tmpdir();
const expected = path.join(cwd, '验收报告-fixed.json');
const wrong = path.join(cwd, 'other', '验收报告-other.json');

test('the report guard follows only the active review, including failure and cancellation', async () => {
  const queue = createTurnQueue();
  const session = { cwd, agent: {} };
  lifecycle.install(session, () => queue.active()?.options.acceptanceReportPath);
  const write = (file, name = 'write') =>
    session.agent.beforeToolCall({ toolCall: { name }, args: { path: file, content: '{}' } });
  queue.add({ text: 'review', options: { acceptanceReportPath: expected } });
  queue.add({ text: 'second review', options: { acceptanceReportPath: wrong } });
  assert.equal(await write(wrong), undefined);
  const failed = await queue.run(queue.take(), async () => {
    assert.equal((await write(wrong)).block, true);
    assert.equal((await write(wrong, 'edit')).block, true);
    assert.equal(await write(expected), undefined);
    return { ok: false, reason: 'test failure' };
  });
  assert.equal(failed.reason, 'test failure');
  assert.equal(await write(wrong), undefined);
  queue.resume();
  const stopped = await queue.run(queue.take(), async () => {
    assert.equal((await write(expected)).block, true);
    assert.equal(await write(wrong), undefined);
    return { ok: true, cancelled: true };
  });
  assert.equal(stopped.cancelled, true);
  assert.equal(await write(expected), undefined);
});

test('report verification may discard output without bypassing normal permission checks', async () => {
  const seen = [];
  const session = { cwd, agent: { beforeToolCall: async context => { seen.push(context.args.command); } } };
  lifecycle.install(session, () => expected);
  const shell = command => session.agent.beforeToolCall({ toolCall: { name: 'bash' }, args: { command } });
  const validation = [
    'ls -la "' + expected + '" && python3 -c "import json; json.load(open(\'' + expected + '\'))"',
    'python3 -m json.tool "' + expected + '" > /dev/null 2>&1',
    'cat "' + expected + '" 2>/dev/null',
  ];
  for (const command of validation) assert.equal(await shell(command), undefined);
  for (const command of ['rm "' + expected + '"', 'echo {} > "' + wrong + '" 2>/dev/null',
    'cat "' + expected + '" >/dev/null && mv "' + expected + '" "' + wrong + '"']) {
    assert.equal((await shell(command)).block, true);
  }
  assert.deepEqual(seen, validation);
});
