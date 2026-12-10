'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const cloudView = require('../main/conversation/cloud-conversation-view');
const liveOutput = require('../main/conversation/task-live-output');
const { marked } = require('../vendor/markdown/marked.umd.js');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-cloud-text-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = { getPath: () => directory };
  const record = { transferId: 'transfer', entryKind: 'cloud' };
  const saved = { cwd: directory, adapterId: 'codex-harness', snapshot: { messages: [], tools: [] } };
  return () => cloudView.create({ app, ref: 'cloud:view', record, saved });
}

function delta(seq, text, fields = {}) {
  return { seq, kind: 'say', round: 1, seg: 1, streamId: 'acp:message:1', text, delta: true, done: false, ...fields };
}

function textRows(handle) {
  return handle.snapshot().messages.filter(row => row.role === 'assistant' && row.blocks[0]?.kind === 'text')
    .map(row => ({ text: row.blocks[0].text, done: row.done }));
}

test('cloud text renders one streamed Markdown reply across pages and reopens exactly once', async t => {
  const open = await fixture(t);
  let handle = await open();
  const output = liveOutput.create(handle, 'task', { includeUser: true, coalesceText: true });
  const parts = ['可读取', '，内容', '为', '矢量', '风格鸭子插画\n\n', '- 底座', '：**', '本机**'];
  const events = parts.map((text, index) => delta(index + 1, text));
  await output.consume('run', events.slice(0, 4));
  assert.deepEqual(textRows(handle), [{ text: parts.slice(0, 4).join(''), done: false }]);

  await output.consume('run', [...events.slice(3), delta(9, '', { done: true })]);
  const full = parts.join('');
  assert.deepEqual(textRows(handle), [{ text: full, done: true }]);
  assert.match(marked.parse(full), /<li>底座：<strong>本机<\/strong><\/li>/);
  handle.close();

  handle = await open();
  assert.deepEqual(textRows(handle), [{ text: full, done: true }]);
  handle.close();
});

test('raw replay replaces only matching legacy fragments and restores skipped spaces before done', async t => {
  const open = await fixture(t);
  let handle = await open();
  const legacy = liveOutput.create(handle, 'task', { includeUser: true });
  await legacy.consume('older', [{ seq: 1, kind: 'say', text: 'Earlier reply' }]);
  const page = [
    { seq: 1, kind: 'user', text: 'Produce a sample' },
    delta(2, 'Alpha'),
    delta(3, ' '),
    delta(4, '**beta**'),
    delta(5, '', { done: true }),
    { seq: 6, kind: 'do', callId: 'tool-1', tool: 'read' },
    { seq: 7, kind: 'out', callId: 'tool-1', tool: 'read', text: 'done' },
    { seq: 8, kind: 'say', text: 'Standalone reply' },
  ];
  await legacy.consume('run', page);
  assert.deepEqual(textRows(handle).map(row => row.text), ['Earlier reply', 'Alpha', '**beta**', 'Standalone reply']);
  handle.close();

  handle = await open();
  const upgraded = liveOutput.create(handle, 'task', { includeUser: true, coalesceText: true });
  await upgraded.consume('run', page.slice(0, 3));
  await upgraded.consume('run', page.slice(3));
  const expected = ['Earlier reply', 'Alpha **beta**', 'Standalone reply'];
  assert.deepEqual(textRows(handle).map(row => row.text), expected);
  assert.equal(handle.snapshot().messages.filter(row => row.role === 'user').length, 1);
  assert.equal(handle.snapshot().tools.length, 1);
  handle.close();

  handle = await open();
  assert.deepEqual(textRows(handle).map(row => row.text), expected);
  assert.equal(handle.snapshot().tools.length, 1);
  handle.close();
});

test('cloud terminal, not usage, closes unfinished text without truncating or merging rounds', async t => {
  const open = await fixture(t);
  let handle = await open();
  const output = liveOutput.create(handle, 'task', { coalesceText: true });
  const long = 'start-' + '长'.repeat(53_000);
  await output.consume('run', [delta(1, long), { seq: 2, kind: 'usage', usageScope: 'turn', usage: { input: 5, output: 8 } }]);
  assert.deepEqual(textRows(handle), [{ text: long, done: false }]);
  await output.consume('run', [delta(3, '-end')]);
  await output.finish('run');
  await output.finish('run');
  assert.deepEqual(textRows(handle), [{ text: long + '-end', done: true }]);
  await output.consume('run', [delta(4, ' late')]);
  assert.deepEqual(textRows(handle), [{ text: long + '-end late', done: false }]);
  await output.finish('run');
  await output.consume('run', [delta(5, 'Next round', { round: 2 })]);
  const expected = [{ text: long + '-end late', done: true }, { text: 'Next round', done: false }];
  assert.deepEqual(textRows(handle), expected);
  handle.close();

  handle = await open();
  assert.deepEqual(textRows(handle), expected);
  handle.close();
});

test('a missing raw delta appended after a later journal page is replayed in source order', async t => {
  const open = await fixture(t);
  const handle = await open();
  function append(seq, text, done = false) {
    handle.appendTaskRuntimeEvent(delta(seq, text, {
      kind: 'cloud-text-delta', streamId: 'run:1:1:stream', streamPrefix: 'run', done,
    }), 'task', `task:task:run:${seq}`);
  }
  append(2, 'fragment', true);
  append(1, 'Missing ');
  assert.deepEqual(textRows(handle), [{ text: 'Missing fragment', done: true }]);
  handle.close();
});
