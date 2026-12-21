'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { create, fields, pluginAuthorization } = require('../main/pi-session/event-publication');
const { createStreamScheduler, STREAM_FLUSH_MS } = require('../main/pi-session/event-publication');

test('stream transport coalesces the latest state within one frame and cancels stale deltas on settlement', () => {
  const timers = new Map(), sent = [], delays = [];
  let id = 0;
  const scheduler = createStreamScheduler((context, event, snapshot) => sent.push([context, event.kind, snapshot]), {
    setTimer(fn, delay) { const key = ++id; timers.set(key, fn); delays.push(delay); return key; },
    clearTimer(key) { timers.delete(key); },
  });
  for (let i = 0; i < 1000; i++) scheduler.push('chat', { kind: 'block' }, i, 'owner');
  assert.deepEqual(delays, [STREAM_FLUSH_MS]); assert.equal(STREAM_FLUSH_MS, 16);
  assert.equal(sent.length, 0); timers.get(1)();
  assert.deepEqual(sent, [['owner', 'block', 999]]);
  scheduler.push('chat', { kind: 'block' }, 1000, 'owner');
  scheduler.push('chat', { kind: 'settled' }, 1001, 'owner');
  assert.equal(timers.has(2), false);
  assert.deepEqual(sent.at(-1), ['owner', 'settled', 1001]);
  scheduler.push('other', { kind: 'block' }, 1, 'other'); scheduler.clear();
  assert.equal(timers.has(3), false);
});

test('a structural burst transports one snapshot and all ordered event metadata', async () => {
  const calls = [], snapshot = { messages: ['synthetic'] }, context = {};
  const publisher = create((...args) => calls.push(args));
  for (const kind of ['tool', 'tool', 'ui', 'error', 'settled']) publisher.push('chat', { kind }, snapshot, context);
  assert.equal(calls.length, 0);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], context);
  assert.equal(calls[0][2], snapshot);
  assert.deepEqual(calls[0][1].map(event => event.kind), ['tool', 'tool', 'ui', 'error', 'settled']);
});

test('different snapshots and sessions remain separate, preserving state order', async () => {
  const calls = [], waiting = {}, done = {};
  const publisher = create((context, events, snapshot) => calls.push([context, events[0].kind, snapshot]));
  publisher.push('a', { kind: 'ui' }, waiting, 'a');
  publisher.push('a', { kind: 'settled' }, done, 'a');
  publisher.push('b', { kind: 'tool' }, done, 'b');
  await Promise.resolve();
  assert.deepEqual(calls, [['a', 'ui', waiting], ['a', 'settled', done], ['b', 'tool', done]]);
});

test('capture runs once per snapshot before mutable session state advances', async () => {
  let current = 'waiting', captures = 0;
  const calls = [], waiting = {}, done = {};
  const publisher = create((context, events) => calls.push([context, events.map(event => event.kind)]), {
    capture() { captures++; return current; },
  });
  publisher.push('a', { kind: 'ui' }, waiting, {});
  publisher.push('a', { kind: 'tool' }, waiting, {});
  current = 'done';
  publisher.push('a', { kind: 'settled' }, done, {});
  await Promise.resolve();
  assert.equal(captures, 2);
  assert.deepEqual(calls, [['waiting', ['ui', 'tool']], ['done', ['settled']]]);
});

test('flushing before an ownership change preserves the original recipient', async () => {
  let owner = 'first'; const calls = [];
  const publisher = create((_context, events) => calls.push([owner, events[0].kind]));
  publisher.push('a', { kind: 'tool' }, {}, {});
  publisher.flush('a'); owner = 'second';
  publisher.push('a', { kind: 'settled' }, {}, {});
  await Promise.resolve();
  assert.deepEqual(calls, [['first', 'tool'], ['second', 'settled']]);
});

test('closing a session or quitting cancels queued transport without losing a reopened session', async () => {
  const calls = [], publisher = create((_context, events) => calls.push(events[0].kind));
  publisher.push('a', { kind: 'old' }, {}, {}); publisher.cancel('a');
  publisher.push('a', { kind: 'new' }, {}, {});
  await Promise.resolve(); assert.deepEqual(calls, ['new']);
  publisher.push('b', { kind: 'late' }, {}, {}); publisher.clear();
  await Promise.resolve(); assert.deepEqual(calls, ['new']);
});

test('batch metadata preserves errors/submissions but never copies provider blocks or private fields', () => {
  const event = { kind: 'error', reason: 'synthetic failure', failureKind: 'skill-selection', retrySafe: true,
    submissionId: 'draft', block: { text: 'private provider data' }, token: 'private token' };
  const snapshot = { execution: { turnQueue: { activeTaskId: 'task' } } };
  assert.deepEqual(fields(event, true, snapshot), { kind: 'error', reason: 'synthetic failure',
    failureKind: 'skill-selection', retrySafe: true, submissionId: 'draft', taskId: 'task' });
  assert.deepEqual(fields(event, false, snapshot), { kind: 'error', reason: 'synthetic failure',
    failureKind: '', retrySafe: false, submissionId: '', taskId: 'task' });
});

test('plugin authorization metadata crosses IPC without private grant details', () => {
  const event = { kind: 'error', reason: 'missing capability', failureKind: 'plugin-grant', retrySafe: true,
    pluginAuthorization: { missing: ['browser'], missingMcp: ['calendar'],
      readOnlyConflicts: ['repository'], unsupported: ['secret-runtime'],
      grant: 'private-ticket' } };
  assert.deepEqual(fields(event, true, {}), { kind: 'error', reason: 'missing capability',
    failureKind: 'plugin-grant', retrySafe: true, submissionId: '', taskId: '',
    pluginAuthorization: { missing: ['browser'], missingMcp: ['calendar'],
      readOnlyConflicts: ['repository'], unsupported: ['secret-runtime'] } });
});

test('a failed publication does not crash the microtask or block another session', async () => {
  const received = [], publisher = create(context => { if (context === 'closed') throw Error('closed window'); received.push(context); });
  publisher.push('a', { kind: 'tool' }, {}, 'closed');
  publisher.push('b', { kind: 'settled' }, {}, 'open');
  await Promise.resolve(); assert.deepEqual(received, ['open']);
});


test('quota metadata crosses single and batched IPC only to the owning conversation view', () => {
  const quota = { enabled: true, exceeded: true, reason: 'model_exhausted', models: [{ model: 'fixture', remaining: 0 }] };
  const event = { kind: 'error', reason: 'Allowance unavailable', code: 'TOKEN_QUOTA_EXCEEDED', quota, token: 'provider-private' };
  assert.deepEqual(fields(event, true, {}).quota, quota);
  assert.equal(fields(event, true, {}).code, 'TOKEN_QUOTA_EXCEEDED');
  assert.equal(fields(event, false, {}).quota, undefined);
  assert.equal(fields(event, false, {}).code, undefined);
  assert.equal(fields(event, true, {}).token, undefined);
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../main/pi-session/ipc'), 'utf8');
  const context = { require: () => require('../core/token-quota'), eventPublication: { fields },
    conversationTitles: { decorate: () => null }, _contextSnapshot: (_handle, snapshot) => snapshot, _app: {} };
  vm.runInNewContext(source.slice(source.indexOf('function _send('), source.indexOf('function _publish(')), context);
  for (const full of [true, false]) {
    let sent;
    context._send({isDestroyed: () => false, webContents: {send: (_channel, value) => {sent=value;}}},
      {ref:'fixture'}, {...event, batch:[event]}, {}, full);
    assert.equal(sent.code, full ? event.code : undefined);
    assert.equal(sent.quota, full ? quota : undefined);
    assert.equal(sent.events[0].quota, full ? quota : undefined);
    assert.doesNotMatch(JSON.stringify(sent), /provider-private/);
  }
});

test('pi-session IPC forwards only bounded plugin authorization metadata', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../main/pi-session/ipc'), 'utf8');
  const context = { require: () => require('../core/token-quota'),
    eventPublication: { fields, pluginAuthorization },
    conversationTitles: { decorate: () => null }, _contextSnapshot: (_handle, snapshot) => snapshot, _app: {} };
  vm.runInNewContext(source.slice(source.indexOf('function _send('), source.indexOf('function _publish(')), context);
  let sent;
  context._send({ isDestroyed: () => false, webContents: { send: (_channel, value) => { sent = value; } } },
    { ref: 'fixture', sessionId: 'session' },
    { kind: 'error', reason: 'missing', failureKind: 'plugin-grant', retrySafe: true,
      pluginAuthorization: { missing: ['browser'], grant: 'private' } }, {}, true);
  assert.deepEqual(sent.pluginAuthorization, { missing: ['browser'] });
});

test('pi-session IPC keeps empty history out of presence while publishing a saved draft title', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../main/pi-session/ipc'), 'utf8');
  const decoratedInputs = [];
  const title = '2026-12-03 22:19｜First message';
  const context = {
    require: () => require('../core/token-quota'),
    eventPublication: { fields, pluginAuthorization },
    conversationTitles: { decorate: (_app, row) => {
      decoratedInputs.push(row);
      return row && { ...row, title, customTitle: title, titleUpdatedAt: 123 };
    } },
    _contextSnapshot: (_handle, snapshot) => snapshot,
    _app: {},
  };
  vm.runInNewContext(source.slice(source.indexOf('function _send('), source.indexOf('function _publish(')), context);
  let sent;
  const window = { isDestroyed: () => false, webContents: { send: (_channel, value) => { sent = value; } } };
  const handle = { ref: 'chat-empty', sessionId: 'sess-empty', historyRow: () => null };
  context._send(window, handle, { kind: 'thinking-level', batch: {} }, {}, true);
  assert.equal(decoratedInputs.at(-1), null);
  assert.equal(sent.presence, null);
  assert.equal(sent.draftTitle, undefined);

  context._send(window, handle, { kind: 'settled', batch: [{ kind: 'renamed' }, { kind: 'settled' }] }, {}, false);
  assert.equal(sent.presence, null);
  assert.equal(sent.draftTitle.id, handle.sessionId);
  assert.equal(sent.draftTitle.title, title);
  assert.equal(sent.events[0].kind, 'renamed');
});
function passiveHistoryTransport() {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../main/pi-session/ipc'), 'utf8');
  const received = [];
  const window = () => {
    const win = { destroyed: false, isDestroyed() { return this.destroyed; },
      webContents: { send(channel, payload) { received.push({ win, channel, payload }); } } };
    return win;
  };
  const attached = window(), other = window();
  let authorized = true;
  const context = {
    require(name) {
      if (name === '../conversation/connector-checkpoint.cjs') return require('../main/conversation/connector-checkpoint.cjs');
      if (name === './skill-failure-context.cjs') return require('../main/pi-session/skill-failure-context.cjs');
      if (name === '../../core/token-quota') return require('../core/token-quota');
      if (name === '../conversation/app-surfaces.cjs') return { all: windows => windows };
      throw Error('Unexpected IPC dependency: ' + name);
    },
    eventPublication: { fields, pluginAuthorization },
    conversationTitles: { decorate: () => null }, _app: {}, _cloudHandoff: null,
    _sessionOwners: { canAccess: () => authorized }, _discardRenderer() {},
  };
  vm.runInNewContext(source.slice(source.indexOf('function _contextSnapshot('), source.indexOf('function _publish(')), context);
  vm.runInNewContext(source.slice(source.indexOf('function _publishNow('), source.indexOf('function _isActive(')), context);
  const handle = { ref: 'history-preview', sessionId: 'logical-chat', historyPreview: true,
    attachedWindow: attached, detached: false,
    snapshot() { throw Error('Transport must not re-expand history'); } };
  const raw = { messages: [{ role: 'assistant', text: 'private-unbounded-history' }], status: 'idle' };
  const bounded = { messages: [{ role: 'assistant', text: 'Visible history page' }], tools: [], status: 'idle',
    history: { totalMessages: 1000, messageStart: 999, messageEnd: 1000, truncated: true },
    usageReceipts: [{ token: 'private-receipt' }] };
  const BrowserWindow = { getAllWindows: () => [attached, other] };
  return { context, handle, attached, other, bounded, received,
    authorize: value => { authorized = value; },
    publish: touched => context._publishNow(BrowserWindow, handle, touched, raw, bounded) };
}

test('passive-history artifact refresh reaches its attached window with only the bounded history page', () => {
  const f = passiveHistoryTransport();
  f.publish({ kind: 'delivery-sync' });
  assert.equal(f.received.length, 1);
  const { win, channel, payload } = f.received[0];
  assert.equal(win, f.attached);
  assert.equal(channel, 'pi-session-event');
  assert.equal(payload.ref, f.handle.ref);
  assert.equal(payload.kind, 'delivery-sync');
  assert.equal(payload.snapshot.messages, f.bounded.messages);
  assert.equal(payload.snapshot.history, f.bounded.history);
  assert.equal(payload.snapshot.usageReceipts, undefined);
  assert.doesNotMatch(JSON.stringify(payload), /private-unbounded-history|private-receipt/);
});

test('passive-history IPC rejects other events, windows and stale ownership', () => {
  const f = passiveHistoryTransport(), delivery = { kind: 'delivery-sync' };
  for (const kind of ['block', 'tool', 'settled', 'error', 'snapshot', 'changed']) f.publish({ kind });
  f.context._send(f.other, f.handle, delivery, f.bounded, true);
  f.context._send(f.attached, f.handle, delivery, f.bounded, false);
  assert.deepEqual(f.received, []);

  f.handle.detached = true;
  f.publish(delivery);
  f.context._send(f.attached, f.handle, delivery, f.bounded, true);
  assert.deepEqual(f.received, []);

  f.handle.detached = false;
  f.handle.attachedWindow = null;
  f.publish(delivery);
  assert.deepEqual(f.received, []);

  f.handle.attachedWindow = f.attached;
  f.authorize(false);
  f.publish(delivery);
  f.context._send(f.attached, f.handle, delivery, f.bounded, true);
  assert.deepEqual(f.received, []);

  f.authorize(true);
  f.attached.destroyed = true;
  f.publish(delivery);
  assert.deepEqual(f.received, []);
});
