'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { create } = require('../main/conversation/cloud-journal-rows.cjs');

function message(taskOutputKey, text, role = 'assistant', taskId = 'task') {
  return { kind: 'message', role, taskOutputKey, text, taskId };
}

function delta(taskOutputKey, text, taskId = 'task') {
  return { kind: 'runtime', taskOutputKey, taskId, item: { kind: 'cloud-text-delta', text } };
}

test('matched cloud fragments upgrade in place, keeping unreplayed turns and tool order', () => {
  const journal = create();
  const older = message('task:task:older-ref:1', 'Previous reply');
  const first = message('task:task:current-ref:1', '列表');
  const tool = { kind: 'tool', event: { type: 'tool_execution_start', toolCallId: 'check' } };
  const second = message('task:task:current-ref:3', '。');
  const fresh = delta('task:task:current-ref:1', '列表');
  const last = delta('task:task:current-ref:3', '。');

  assert.deepEqual(journal.append([older, first, tool, second]), { appended: [older, first, tool, second], rebuild: false });
  assert.deepEqual(journal.append([fresh, last]), { appended: [fresh, last], rebuild: true });
  assert.deepEqual([...journal.rows], [older, fresh, tool, last]);
  assert.deepEqual(journal.append([first, last, tool]), { appended: [], rebuild: false });
});

test('cloud replay only supersedes an assistant fragment with the same event key and task', () => {
  const journal = create();
  const user = message('user', 'Prompt', 'user');
  const unkeyed = message(undefined, 'Original paragraph');
  const withoutKey = delta(undefined, 'Different event');
  const otherTask = message('same-key', 'Other task', 'assistant', 'other-task');
  const text = message('text', 'Original paragraph');
  const usage = { kind: 'runtime', taskId: 'task', taskOutputKey: 'text', item: { kind: 'usage' } };

  journal.append([user, unkeyed, otherTask, text]);
  assert.deepEqual(journal.append([delta('user', 'unrelated'), withoutKey, delta('same-key', 'wrong task'), usage]),
    { appended: [withoutKey], rebuild: false });
  assert.deepEqual([...journal.rows], [user, unkeyed, otherTask, text, withoutKey]);
});

test('cloud journal waits for a durable write before publishing replacements', () => {
  const journal = create();
  const legacy = message('answer', 'old');
  const replacement = delta('answer', 'new');
  journal.append([legacy]);

  const uncommitted = journal.plan([replacement]);
  assert.deepEqual(uncommitted.appended, [replacement]);
  assert.equal(uncommitted.rebuild, true);
  assert.deepEqual([...journal.rows], [legacy]);

  journal.plan([replacement]).commit();
  assert.deepEqual([...journal.rows], [replacement]);
  assert.deepEqual(journal.append([legacy, replacement]), { appended: [], rebuild: false });
});

test('cloud journal reduces duplicate revisions in a single replay batch', () => {
  const journal = create();
  const legacy = message('answer', 'old');
  const newer = delta('answer', 'new');
  const followUp = message('next-user', 'Follow-up', 'user');

  assert.deepEqual(journal.append([legacy, followUp, newer, legacy, newer]),
    { appended: [newer, followUp], rebuild: false });
  assert.deepEqual([...journal.rows], [newer, followUp]);
});
