'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { create } = require('../main/conversation/local-fork-facts.cjs');
const { select, rank } = require('../main/conversation/local-fork-recall.cjs');

const cases = [
  ['icon 许可条款有哪些', '图标授权允许再分发。', '音乐授权允许复制。'],
  ['pull request 的说明要用什么语言', 'PR 文案请用英文。', 'PR 审批必须由负责人完成。'],
  ['文档默认放到哪个目录', '文件存放位置是项目根目录。', '文件压缩时请用 ZIP。'],
  ['客户什么时候联系', '顾客回访固定在周五。', '客户资料保留三年。'],
  ['输出报表的扩展名是什么', '导出格式采用 TSV。', '导出编码采用 UTF-8。'],
  ['出差需要留哪些凭证', '差旅报销保留发票。', '差旅报销额度为一百元。'],
  ['API 调整后需要什么说明', '接口变更须提供迁移指南。', 'API 授权走设备绑定。'],
  ['如何遮盖日志里的敏感字段', '日志脱敏必须移除身份信息。', '日志保留十四天。'],
  ['备份文件保留多久', '备份留存期限为一年。', '备份文件夹位于项目之外。'],
  ['invoice 的审批人', '发票审核由经理负责。', '发票格式是 PDF。'],
];

test('independent paraphrases retrieve the original statement, with an aspect-specific distractor', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db), rows = [];
  for (const [, answer, other] of cases) {
    for (const sentence of [answer, other]) {
      const text = '个人约定：' + sentence;
      rows.push({ role: 'user', text });
      facts.record('a', 'A', rows.length - 1, text, false);
    }
  }
  for (const [query, answer, other] of cases) {
    const hits = await facts.recall('a', query, async () => rows);
    assert.equal(hits[0]?.text, '个人约定：' + answer, query);
    assert.ok(!hits.some(row => row.text.endsWith(other)), query);
    assert.equal(select(hits.map(row => ({ role: 'user', text: row.text })), query, '', 768)[0], hits[0].text);
  }
});

test('review cases reach the actual supplement and still obey scope, erasure, and prompt deduplication', async t => {
  const { stage, release, material, supplement } = require('../main/conversation/local-fork-recall.cjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const items = [
    ['图标版权怎么处理', '图标授权需要允许商业分发。'],
    ['拉取请求标题怎么写', 'PR 文案使用英文。'],
    ['文件应该存在哪儿', '文档归档目录设为项目根目录。'],
    ['顾客跟进时间', '客户回访安排在星期三上午。'],
    ['导出用哪种文件类型', '导出格式采用 CSV。'],
    ['差旅要带什么票据', '出差报销需要行程单。'],
  ];
  const rows = items.map(([, answer]) => ({ role: 'user', text: '个人约定：' + answer }));
  const session = {};
  const model = { contextWindow: 64000, maxTokens: 8192 };
  const recall = async query => (await facts.recall('alice', query, async id => {
    assert.equal(id, 'A');
    return rows;
  })).map(row => row.text);
  rows.forEach(({ text }, i) => {
    facts.record('alice', 'A', i, text, false);
    facts.record('alice', 'child', i, text, true);
    facts.record('bob', 'foreign', i, text, false);
  });
  for (const [index, [query]] of items.entries()) {
    await stage(session, query, recall);
    const original = { messages: [{ role: 'user', content: query }] };
    const next = supplement(original, model, material(session));
    assert.ok(JSON.stringify(next).includes(rows[index].text), query);
    assert.equal(supplement(next, model, material(session)), next);
    assert.equal(supplement(original, { contextWindow: 10, maxTokens: 5 }, material(session)), original);
    release(session);
    facts.forget('alice', rows[index].text);
    assert.deepEqual(await recall(query), []);
  }
});

test('a shared word, conflicting identifier, negated topic or weak association cannot authorize automatic recall', () => {
  const rows = cases.map(([, text]) => ({ role: 'user', text: '个人约定：' + text }));
  for (const query of ['版权怎么处理', '文件', 'PR 怎么合并', '差旅酒店推荐', '存放位置', '图标应该画多大',
    '无关图标授权，聊聊字体', '不用查导出格式', '备份磁盘好用吗', '项目 #572 的图标版权', '如何处理表单提交']) {
    assert.deepEqual(select(rows, query, '', 768), [], query);
  }
  assert.deepEqual(rank('导出格式 #17', [{ text: '导出格式 #29 的安排' }]), []);
  assert.deepEqual(select([{ role: 'user', text: '图标许可还没有决定。' }], 'icon 授权', '', 768), []);
});
