'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { create } = require('../main/conversation/send-timing.cjs');
const { createTurnQueue } = require('../main/pi-session/turn-queue');

test('worker timing includes submission and preflight latency and cannot fail a successful turn', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-worker-timing-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let now = 2000, listener;
  const handle = { adapterId: 'pi', snapshot: () => ({ messages: [] }),
    on(fn) { listener = fn; return () => { listener = null; }; } };
  const timing = create({ directory, clock: () => now, monotonic: () => now });
  const observe = timing.observeDispatch(handle, 'turn', 1850);
  const queue = createTurnQueue();
  const item = queue.add({ text: 'Hi', options: {
    beforeTurn: () => { now += 90; },
    observeDispatch: async (...args) => observe(...args),
  } });
  const result = await queue.run(item, async () => {
    now += 10;
    listener({}, { messages: [{ role: 'assistant', text: 'hello' }] });
    return { ok: true };
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(listener, null);
  await timing.flush();
  const rows = (await fs.readFile(timing.file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => [row.metric, row.ms]), [
    ['click_to_dispatch', 240], ['submission_to_dispatch', 90], ['dispatch_to_first_output', 10],
  ]);
});

test('an empty response removes the timing listener even when the transport rejects diagnostics', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-empty-timing-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let listening = false;
  const timing = create({ directory });
  const observe = timing.observeDispatch({ snapshot: () => ({}),
    on() { listening = true; return () => { listening = false; }; } }, 'empty');
  const queue = createTurnQueue();
  const turn = queue.add({ text: 'silent', options: { observeDispatch: async phase => {
    observe(phase);
    throw Error('measurement transport closed');
  } } });
  const result = await queue.run(turn, async () => { assert.equal(listening, true); return { ok: true }; });
  assert.equal(result.ok, true);
  assert.equal(listening, false);
  await timing.flush();
  assert.doesNotMatch(await fs.readFile(timing.file, 'utf8'), /dispatch_to_first_output/);
});

test('timings exclude queue wait, prior assistant messages and commands, and detach at completion', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-timing-'));
  t.after(() => fs.rm(directory, {recursive: true, force: true}));
  let clock = 2000, monotonic = 100, listener;
  const original = [{role:'assistant', text:'private old reply'}];
  const handle = { adapterId:'codex', snapshot: () => ({messages: original}),
    on(fn) { listener = fn; return () => { listener = null; }; } };
  const timing = create({directory, clock: () => clock, monotonic: () => monotonic});
  timing.durable('codex', 'private-attempt-id', 1920);
  const queue = createTurnQueue(), item = queue.add({text:'private prompt', options:{
    beforeTurn() { monotonic += 5000; }, observeDispatch: timing.observeDispatch(handle, 'private-attempt-id'),
  }});
  await queue.run(item, async () => {
    listener({kind:'changed'}, {messages:original});
    listener({kind:'tool'}, {messages:[...original, {role:'user', text:'private new prompt'}], tools:[{command:'private command'}]});
    monotonic += 29;
    listener({kind:'block'}, {messages:[...original, {role:'assistant', blocks:[{kind:'thinking', text:'private thought'}]}]});
    assert.equal(listener, null);
    return {ok:true};
  });
  await timing.flush();
  const bytes = await fs.readFile(timing.file, 'utf8');
  const rows = bytes.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(({metric, ms}) => [metric, ms]), [
    ['click_to_durable',80], ['submission_to_dispatch',5000], ['dispatch_to_first_output',29],
  ]);
  assert.equal(rows[0].attempt, rows[1].attempt);
  assert.equal(bytes.includes('private'), false);
  assert.equal(create().observeDispatch(handle, 'disabled'), undefined);
});
