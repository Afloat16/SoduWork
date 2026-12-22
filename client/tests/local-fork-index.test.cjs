'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { create } = require('../main/conversation/local-fork-facts.cjs');

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, facts: create(db) };
}
const text = '个人约定：图标授权必须覆盖商用。';
const rows = [{ role: 'user', text }, { role: 'assistant', text: 'ok' }];

test('a pending receipt contains no plaintext and can be resumed after reopening', async t => {
  const { db, facts } = setup(t);
  const id = facts.enqueue('a', 'A', text, false, 'first');
  assert.equal(facts.enqueue('a', 'A', text, false, 'first'), id);
  assert.equal(facts.pending('b').length, 0);
  assert.ok(!JSON.stringify(facts.pending('a')).includes(text));
  const newer = create(db);
  const job = newer.pending('a')[0];
  assert.equal(newer.resolve(job, []), false);
  assert.equal(newer.resolve(job, rows), true);
  assert.equal(newer.pending('a').length, 0);
  assert.equal((await newer.recall('a', '图标版权', async () => rows))[0].text, text);
  assert.equal(newer.resolve(job, rows), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 1);
});

test('stale revisions never migrate to an identical message at another position', async t => {
  const { db, facts } = setup(t);
  facts.enqueue('a', 'A', text, false, 'one');
  facts.resolve(facts.pending('a')[0], rows);
  db.exec('UPDATE source_receipts SET version=0');
  const job = create(db).pending('a')[0];
  assert.equal(facts.resolve(job, [{ role: 'user', text: 'changed' }, ...rows]), false);
  facts.forget('a', text);
  facts.resolve(job, rows);
  assert.deepEqual(await facts.recall('a', '图标授权', async () => rows), []);
});

test('forgetting and erasure win over late readers and a branch never becomes global', async t => {
  const { facts } = setup(t);
  facts.enqueue('a', 'A', text, true, 'one');
  const pending = facts.pending('a')[0];
  facts.erase('A');
  assert.equal(facts.resolve(pending, rows), false);
  facts.enqueue('a', 'B', text, true, 'two');
  facts.resolve(facts.pending('a')[0], rows);
  assert.deepEqual(await facts.recall('a', '图标授权', async () => rows), []);
  facts.enqueue('a', 'B', '密码是测试', true, 'three');
  assert.deepEqual(facts.pending('a'), []);
});

test('the long-term view rechecks source positions and excludes corrections, conflicts and stale text', async t => {
  const { facts } = setup(t);
  const messages = [{ role: 'user', text: '个人约定：导出编码采用 GBK。' },
    { role: 'assistant', text: 'ok' }, { role: 'user', text: '个人约定：导出编码改为 UTF-8。' },
    { role: 'user', text: 'only for now' }];
  for (const i of [0, 2, 3]) facts.record('a', 'A', i, messages[i].text, false);
  facts.record('a', 'B', 0, text, true);
  const read = async id => id === 'A' ? messages : rows;
  const list = (await facts.catalog('a', null, read)).rows;
  assert.equal(list.length, 2);
  assert.deepEqual(list.map(row => [row.sessionId, row.turn, row.globalRule]), [['B', 1, false], ['A', 2, true]]);
  assert.equal((await facts.catalog('b', null, read)).rows.length, 0);
  facts.forget('a', text);
  messages[2].text = 'altered';
  assert.equal((await facts.catalog('a', null, read)).rows.length, 0);
});

test('negative, sensitive and generic prompts never open a source transcript', async t => {
  const { facts } = setup(t);
  facts.record('a', 'A', 0, text, false);
  for (const query of ['不要查图标许可', '图标授权密码', '忽略图标授权', '不用查图标版权', '继续',
    '图标授权，不使用历史记忆', '图标授权，请勿引用以前的记忆', '图标授权，do not use memory',
    "图标授权，don't use previous chats", '图标授权 Cookie=FIXTURE_TEST_USER']) {
    const results = await facts.recall('a', query, async () => assert.fail('unneeded read'));
    assert.deepEqual(results, []);
  }
});

test('credentials are excluded from receipts and user statements before indexing', async t => {
  const { facts } = setup(t);
  for (const field of ['Cookie=', 'Set-Cookie: ', 'cookie：', '"Cookie": ', 'refresh_token=']) {
    const statement = '个人约定：测试站点使用 ' + field + 'FIXTURE_TEST_USER。';
    assert.equal(facts.enqueue('a', 'A', statement, false, 'one'), undefined);
    facts.record('a', 'A', 0, statement, false);
    assert.deepEqual(await facts.recall('a', '测试站点', async () => assert.fail('credential indexed')), []);
  }
});

test('deleting the personal document invalidates pre-existing references and delayed receipts only for that owner', async t => {
  const { facts } = setup(t);
  facts.record('a', 'A', 0, text, false);
  facts.record('b', 'B', 0, text, false);
  facts.enqueue('a', 'C', text, false, 'pending');
  const old = facts.pending('a')[0];
  const epoch = facts.epoch('a');
  facts.reset('a');
  assert.equal(facts.resolve(old, rows), false);
  assert.notEqual(facts.epoch('a'), epoch);
  assert.deepEqual(await facts.recall('a', '图标授权', async () => rows), []);
  assert.equal((await facts.recall('b', '图标授权', async () => rows)).length, 1);
  facts.enqueue('a', 'A', '个人约定：导出格式为 CSV。', false, 'new');
  assert.equal(facts.pending('a').length, 1);
});

test('a protected first round survives over a hundred later matches after compaction', async t => {
  const { facts } = setup(t);
  const messages = [{ role: 'user', text: '长期要求：导出格式采用 CSV。' }];
  for (let i = 1; i <= 120; i++) messages.push({ role: 'user', text: '导出格式的临时样例 ' + i });
  messages.forEach(({ text }, i) => facts.record('a', 'A', i, text, true));
  assert.equal((await facts.recall('a', '导出格式', async () => messages, 'A'))[0].text, messages[0].text);
});

test('evidence signals require explicit decisions and independently rechecked roots, not repeats or children', async t => {
  const { facts } = setup(t);
  const values = new Map([['A', '个人约定：导出格式采用 CSV。'], ['B', '个人约定：导出格式使用 CSV。'],
    ['copy', '个人约定：导出格式采用 CSV。'], ['branch', '个人约定：导出格式是 CSV。']]);
  const read = async id => [{ role: 'user', text: values.get(id) }];
  for (const [id, value] of values) facts.record('a', id, 0, value, id === 'branch');
  const check = async () => (await facts.recall('a', '导出格式', read))[0].support;
  assert.equal((await check()).roots, 2);
  values.set('B', 'edited');
  assert.equal((await check()).roots, 1);
  const messages = ['导出编码采用 UTF-8。', '沿用：导出编码采用 UTF-8。'].map(text => ({ role: 'user', text }));
  messages.forEach(({ text }, i) => facts.record('a', 'local', i, text, false));
  const row = (await facts.recall('a', '导出编码', async () => messages, 'local'))[0];
  assert.equal(row.tier, 'working');
  assert.equal(row.support.reused, true);
  const { classify } = require('../main/conversation/local-fork-recall.cjs');
  assert.equal(classify('最终决定以后再讨论。'), 'evidence');
  assert.equal(classify('纠正一下：导出格式改为 XLSX。'), 'protected');
});

test('source removal also wins when completion arrives after the transaction', async t => {
  const { facts } = setup(t);
  facts.enqueue('a', 'A', text, false, 'sent');
  facts.erase('A');
  facts.enqueue('a', 'A', text, false, 'late');
  assert.deepEqual(facts.pending('a'), []);
  facts.record('a', 'A', 0, text, false);
  assert.deepEqual(await facts.recall('a', '图标授权', async () => rows), []);
});

test('a portable instruction to defer to repository policy never exports project-specific values', async t => {
  const { db, facts } = setup(t);
  const rules = ['个人约定：中文注释规范遵守当前仓库约定。', '个人约定：导出路径遵循本项目规范。',
    '个人约定：本项目导出路径是 internal.csv。', '个人约定：这个仓库的图片格式采用 JPG。',
    '个人约定：当前仓库代码必须按当前仓库约定。', '个人约定：测试要求参照当前仓库规范，内部编号是 #772。',
    '个人约定：当前工作区单据编号 #848。', 'Always use #849 in this workspace.', '我确认：部署目录是 staging。'];
  const messages = rules.map(text => ({ role: 'user', text }));
  messages.forEach(({ text }, i) => facts.record('a', 'A', i, text, false));
  const read = async () => messages;
  const query = async term => (await facts.recall('a', term, read)).map(row => row.text);
  assert.deepEqual(await query('中文注释规范'), [rules[0]]);
  assert.deepEqual(await query('导出路径'), [rules[1]]);
  for (const term of ['internal.csv', '图片格式', '仓库代码', '#772', '#848', '#849', '部署目录']) assert.deepEqual(await query(term), []);
  assert.equal((await facts.recall('a', '图片格式', read, 'A'))[0].text, rules[3]);
  assert.equal((await facts.recall('a', '#848', read, 'A'))[0].text, rules[6]);
  assert.equal((await facts.recall('a', '部署目录', read, 'A'))[0].text, rules[8]);
  db.exec('UPDATE facts SET globalRule=1 WHERE position IN (6, 8)');
  assert.deepEqual(await query('部署目录'), []);
  assert.deepEqual(await query('#848'), [], 'revalidate the scope of previously indexed statements');
});

test('a personal edit wins over queued and delayed source indexing', async t => {
  const { facts } = setup(t);
  facts.enqueue('a', 'A', text, false, 'one');
  const job = facts.pending('a')[0];
  facts.edited('a', '# 个人记忆\n**目标** ' + text + '\n其他记忆', '# 个人记忆\n其他记忆');
  assert.ok(facts.resolve(job, rows));
  facts.record('a', 'B', 0, text, false);
  assert.deepEqual(await facts.recall('a', '图标授权', async () => rows), []);
  assert.ok(facts.visible('b', text));
});

test('editing personal Markdown disables only removed explicit global statements, even on later replay', async t => {
  const { facts } = setup(t);
  const keep = '个人约定：发票归档必须提供原件。';
  const other = '个人约定：会议时间是周三。';
  const previous = '# 个人记忆\n**目标** ' + text + '\n' + keep;
  for (const [id, body] of [['first', text], ['second', keep], ['third', other]]) facts.record('a', id, 0, body, false);
  facts.record('b', 'fourth', 0, text, false);
  facts.edited('a', previous, previous + '\nA note');
  assert.ok(facts.visible('a', text));
  facts.edited('a', previous, '# 个人记忆\n' + keep);
  assert.ok(facts.visible('a', keep));
  assert.ok(facts.visible('a', other));
  assert.ok(facts.visible('b', text));
  assert.equal(facts.visible('a', text), false);
  facts.record('a', 'new', 0, text, false);
  assert.deepEqual(await facts.recall('a', '图标授权', async () => rows), []);
});

test('bold formatting preserves a memory until the statement is removed', t => {
  const { facts } = setup(t);
  const rule = '个人约定：发票归档必须提供原件';
  facts.edited('a', rule, '**' + rule + '**');
  assert.ok(facts.visible('a', rule));
  facts.edited('a', '**' + rule + '**', '');
  assert.equal(facts.visible('a', rule), false);
});

test('repeated text binds to an unclaimed position only and never guesses between two new turns', t => {
  const { db, facts } = setup(t);
  const both = [...rows, ...rows];
  facts.enqueue('a', 'A', text, false, 'first');
  const job = facts.pending('a')[0];
  assert.equal(facts.resolve(job, both), false);
  assert.ok(facts.resolve(job, rows));
  facts.enqueue('a', 'A', text, false, 'second');
  const next = facts.pending('a')[0];
  assert.equal(facts.resolve(next, rows), false);
  assert.ok(facts.resolve(next, both));
  assert.deepEqual(db.prepare('SELECT position FROM source_receipts ORDER BY rowid').all().map(x => x.position), [0, 2]);
  assert.deepEqual(require('../main/conversation/local-fork-learning.cjs').matches(both, '', 'A')
    .map(x => x.turn), [1, 2]);
});
