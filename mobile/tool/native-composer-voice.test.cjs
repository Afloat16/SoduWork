'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./native-composer-harness.cjs');

test('voice release sends the matching transcript through the normal composer', async t => {
  const f = await createHarness(t);
  const text = '帮我整理这份会议记录';
  await f.command({ action: 'edit', edit: 1, text, start: text.length, end: text.length, composing: false });
  await f.command({ action: 'send-voice', value: '已经过期的识别结果' });
  assert.equal(f.calls.filter(x => x.method === 'send').length, 0);
  await f.command({ action: 'send-voice', value: text });
  await f.until(() => f.calls.some(x => x.method === 'send'));
  const requests = f.calls.filter(x => x.method === 'send');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].args.text, text);
  assert.ok(requests[0].args.messageId);
  await f.command({ action: 'send-voice', value: text });
  assert.equal(f.calls.filter(x => ['send', 'say', 'stop'].includes(x.method)).length, 1);
});

test('empty, composing and disabled voice drafts cannot submit', async t => {
  const f = await createHarness(t);
  await f.command({ action: 'send-voice', value: '' });
  const text = '请保留草稿';
  await f.command({ action: 'edit', edit: 1, text, start: 0, end: 0, composing: true });
  await f.command({ action: 'send-voice', value: text });
  await f.command({ action: 'edit', edit: 2, text, start: 0, end: 0, composing: false });
  f.doc.querySelector('#nchatSend').disabled = true;
  await f.command({ action: 'send-voice', value: text });
  assert.equal(f.doc.querySelector('#nchatInput').value, text);
  assert.equal(f.calls.filter(x => ['send', 'say', 'stop'].includes(x.method)).length, 0);
});
