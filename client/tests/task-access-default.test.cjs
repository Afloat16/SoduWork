'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { withTaskAccessDefault, supportsBotSession } = require('../main/pi-session/task-access');

test('bot sessions stay on the selected adapter while changing supported writable modes', () => {
  const session = (adapterId, changes) => ({ adapterId, snapshot: () => ({
    accessControl: { supported: true, modes: ['standard', 'full'] }, accessPolicy: { mode: 'standard' }, ...changes,
  }) });
  for (const id of ['pi', 'codex-harness', 'qwen']) {
    for (const mode of ['standard', 'full']) assert.equal(supportsBotSession(session(id, {
      accessPolicy: { mode }, nextAccessPolicy: { mode: mode === 'full' ? 'standard' : 'full' },
    }), id), true);
  }
  for (const id of ['cursor', 'freehand', 'unknown']) assert.equal(supportsBotSession(session(id), id), false);
  assert.equal(supportsBotSession(session('pi'), 'qwen'), false);
  for (const changes of [{ adapterId: 'qwen' }, { nextAccessPolicy: { mode: 'readonly' } },
    { accessPolicy: { mode: 'full' }, accessControl: { supported: true, modes: ['standard'] } },
    { accessPolicy: { mode: 'readonly' } }, { accessControl: { supported: false } }, { accessControl: null }])
    assert.equal(supportsBotSession(session('pi', changes), 'pi'), false);
});

test('new task conversations use standard access on each supported runtime', () => {
  for (const adapterId of ['pi', 'opencode', 'codex-harness', 'qwen', 'codex', 'dsh']) {
    const source = { taskRef: 'new-task', taskSession: true, adapterId };
    assert.equal(withTaskAccessDefault(source).accessMode, 'standard', adapterId);
    assert.equal(source.accessMode, undefined);
  }
});

test('a readonly task cannot gain standard access through the task fallback', () => {
  for (const adapterId of ['pi', 'qwen', 'cursor']) {
    const source = { taskRef: 'new-task', taskSession: true, adapterId, mode: 'readonly' };
    assert.equal(withTaskAccessDefault(source).accessMode, 'readonly', adapterId);
    assert.equal(source.accessMode, undefined);
  }
});

test('history, ordinary callers and explicit policies retain their existing semantics', () => {
  for (const source of [
    { taskRef: 't', taskSession: true, chatId: 'history' }, {},
    ...['readonly','full','standard'].map(accessMode=>({taskRef:'t',taskSession:true,accessMode})),
    ...['unknown-runtime'].map(adapterId=>({taskRef:'t',taskSession:true,adapterId})),
  ]) assert.equal(withTaskAccessDefault(source), source);
});
