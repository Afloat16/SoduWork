'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { create } = require('../main/conversation/send-timing.cjs');
const { createTurnQueue } = require('../main/pi-session/turn-queue');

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
  assert.deepEqual(rows.map(({metric, ms}) => [metric, ms]), [['click_to_durable',80], ['dispatch_to_first_output',29]]);
  assert.equal(rows[0].attempt, rows[1].attempt);
  assert.equal(bytes.includes('private'), false);
  assert.equal(create().observeDispatch(handle, 'disabled'), undefined);
});
