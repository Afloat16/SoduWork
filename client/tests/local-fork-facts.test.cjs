'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { create } = require('../main/conversation/local-fork-facts.cjs');

test('retain coordinates, deduplicate retries and verify authority and original bytes before retrieval', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const text = '个人约定：项目图标必须自行绘制。';
  const read = async id => id === 'A' ? [{ role: 'user', text }] : [];
  for (let i = 0; i < 100; i++) facts.record('alice', 'A', 0, text, false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM facts').get().n, 1);
  assert.equal((await facts.recall('alice', '项目图标', read))[0].text, text);
  assert.deepEqual(await facts.recall('bob', '项目图标', read), []);
  assert.deepEqual(await facts.recall('alice', '项目图标', async () => []), []);
  assert.deepEqual(await facts.recall('alice', '项目图标', async () => [{ role: 'user', text: text + ' changed' }]), []);
  facts.forget('alice', text);
  facts.record('alice', 'A', 0, text, false);
  assert.deepEqual(await create(db).recall('alice', '项目图标', read), []);
  assert.equal(facts.visible('bob', text), true);
});

test('a correction supersedes only earlier values in its chat and survives reordering and forgetting', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const messages = ['个人约定：导出编码采用 UTF-8。', '个人约定：导出编码改为 GBK。']
    .map(text => ({ role: 'user', text }));
  const lookup = id => facts.recall('alice', '导出编码', async () => messages, id);
  facts.record('alice', 'B', 1, messages[1].text, true);
  facts.record('alice', 'B', 0, messages[0].text, true);
  facts.record('alice', 'A', 0, messages[0].text, false);
  assert.deepEqual((await lookup('B')).map(row => row.text), [messages[1].text]);
  assert.deepEqual((await lookup('A')).map(row => row.text), [messages[0].text]);
  assert.deepEqual((await lookup('')).map(row => row.text), [messages[0].text]);
  facts.forget('alice', messages[1].text);
  assert.deepEqual(await lookup('B'), []);
  assert.equal((await lookup('A')).length, 1);
});

test('conflicting rules abstain and a racing deletion wins over a verified read', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const messages = ['个人约定：导出编码采用 UTF-8。', '个人约定：导出编码采用 GBK。']
    .map(text => ({ role: 'user', text }));
  facts.record('alice', 'A', 0, messages[0].text, false);
  facts.record('alice', 'B', 1, messages[1].text, false);
  assert.deepEqual(await facts.recall('alice', '导出编码', async () => messages), []);
  facts.erase('B');
  assert.deepEqual(await facts.recall('alice', '导出编码', async () => {
    facts.erase('A');
    return messages;
  }), []);
});

test('one thousand child sources cannot vote a new value into global context', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const text = '个人约定：图标采用分支样式。';
  for (let i = 0; i < 1000; i++) facts.record('alice', 'branch-' + i, 0, text, true);
  const result = await facts.recall('alice', '图标样式', async () => assert.fail('branch should be excluded before lookup'));
  assert.deepEqual(result, []);
  const read = async id => {
    assert.equal(id, 'branch-1');
    return [{ role: 'user', text }];
  };
  assert.equal((await facts.recall('alice', '图标样式', read, 'branch-1'))[0].text, text);
  facts.erase('branch-1');
  assert.deepEqual(await facts.recall('alice', '图标样式', read, 'branch-1'), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM facts').get().n, 999);
});


test('queued edits hide every protected memory form before delayed indexing', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const previous = [
    '长期要求：导出格式采用 CSV。',
    '始终：图标授权必须覆盖商用。',
    '务必长期：日志需要脱敏。',
    '以后都必须使用英文提交信息。',
    'remember that pull request 的说明要用英文。',
    '最终决定：目录使用 src。',
    '纠正一下：日志格式改为 JSON。',
    '我确认：提交信息是英文。',
    '已决定：以后都禁止使用 Cookie。',
  ].join('\n');
  const pending = facts.pending('alice');
  assert.deepEqual(pending, []);
  const id = facts.enqueue('alice', 'A', previous, false, 'queued-edit');
  const job = facts.pending('alice')[0];
  assert.equal(job.id, id);
  facts.edited('alice', previous, '');
  assert.equal(facts.resolve(job, [{ role: 'user', text: previous }]), true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM facts').get().n, 0);
  for (const query of ['导出格式', '图标授权', '日志脱敏', '英文提交', '目录', '日志格式', '提交信息'])
    assert.deepEqual(await facts.recall('alice', query, async () => [{ role: 'user', text: previous }], 'A'), []);
});
