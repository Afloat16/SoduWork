'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { create } = require('../main/conversation/local-fork-facts.cjs');
const { select, terms, rank } = require('../main/conversation/local-fork-recall.cjs');
const { matches } = require('../main/conversation/local-fork-learning.cjs');

const pairs = [
  ['库房何时接货', '南区仓库收货窗口是星期二下午。'],
  ['出门办事报账要留哪些单据', '出差报销需要行程单。'],
  ['对接人的二次沟通定在周几', '客户回访安排在星期三上午。'],
  ['小图案能给付费软件用吗', '图标授权需要允许商业分发。'],
  ['车队何时发班', '班车发车时间为每天早上八点。'],
  ['进校登记需带什么', '入校报到登记必须提供学生证。'],
  ['给联系人再次致电是哪一天', '用户回电定于周一。'],
  ['新照片可以用于收费服务吗', '照片版权允许商业展示。'],
  ['书本放在哪儿', '书籍保存地点为本馆二楼。'],
  ['取票何时开始', '领取纸票的时间是周五。'],
];

function corpus(t, docs) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const facts = create(db);
  const archive = new Map();
  docs.forEach((body, n) => {
    const text = '个人约定：' + body, chat = 'c' + n;
    archive.set(chat, [{ role: 'user', text }]);
    facts.record('A', chat, 0, text, false);
    facts.record('B', 'other' + n, 0, text, false);
    facts.record('A', 'child' + n, 0, text, true);
  });
  const read = async chat => {
    assert.ok(archive.has(chat), 'the candidate must be in scope before reading the source');
    return archive.get(chat);
  };
  return { facts, archive, db, read, search: q => facts.recall('A', q, read) };
}

test('discontinuous Chinese anchors and answer structure work across unrelated domains', async t => {
  for (const [query, body] of pairs) {
    const { search, archive } = corpus(t, [body, '宿舍开门时间是星期日上午。', '不得拿外部资源商用。', '采购需要预算表。']);
    const row = (await search(query))[0];
    assert.equal(row?.text, '个人约定：' + body, query);
    assert.equal(matches(archive.get('c0'), query, 'c0')[0]?.text, row.text, query);
  }
});

test('no contiguous overlap, no fixed query aliases and no unsupported automatic assertions', async t => {
  const { search, archive } = corpus(t, pairs.slice(0,4).map(p => p[1]));
  for (const [i,[query, body]] of pairs.slice(0,4).entries()) {
    assert.equal(terms(query).filter(word => terms(body).includes(word)).length, 0);
    const hits = await search(query);
    assert.equal(hits[0]?.text, '个人约定：' + body, query);
    const result = select([...archive.values()].flat(), query, '', 768);
    if (i < 2) assert.deepEqual(result, [hits[0].text]);
    else {
      assert.equal(hits[0].reviewOnly, true);
      assert.deepEqual(result, []);
    }
  }
});

test('compact or elliptical questions can surface leads without granting permission to quote them', async t => {
  const examples = [
    ['学员第二次考核定在星期几', '考生复考日期为周一。'],
    ['患者再次评估安排在周几', '医师复评时间在星期六。'],
    ['茶杯放哪儿了', '茶具保存到三楼。'],
    ['画册藏何处', '画作保存到北馆。'],
    ['把插画印在收费读物上可以吗', '插画作品允许商业发行。'],
    ['把录音卖给客户允许吗', '录音素材许可商用。'],
  ];
  for (const [query, body] of examples) {
    const { search, archive } = corpus(t, [body]);
    const [row] = await search(query);
    assert.equal(row?.text, '个人约定：' + body, query);
    assert.equal(row.reviewOnly, true);
    assert.equal(matches(archive.get('c0'), query, 'c0')[0]?.text, row.text);
    assert.deepEqual(select([{ role:'user', ...row, supported:true }], query, '', 768), []);
  }
  const { search } = corpus(t, examples.map(pair => pair[1]));
  for (const query of ['学员何时毕业', '茶杯多少钱', '柜子放哪儿', '画册藏何处 #4242', '转发文件可以吗']) {
    assert.deepEqual(await search(query), [], query);
  }
});

test('sharing the subject alone does not answer a question about a different event', async t => {
  const { search } = corpus(t, ['班车每天下午六点发车。', '项目周四提交。']);
  assert.deepEqual(await search('班车何时维修'), []);
  assert.deepEqual(await search('项目什么时候开工'), []);
  assert.match((await search('班车何时发车'))[0]?.text, /六点/);
  assert.match((await search('项目什么时候提交'))[0]?.text, /周四/);
});

test('low-confidence navigation hints cannot displace or invalidate stronger matches', async t => {
  const query = '请问患者的第二次评估会定在星期几';
  const { search } = corpus(t, ['患者再次评估定在周三。', '考生复考日期为周一。',
    '讲师复训时间为周四。', '医师复评时间为星期六。']);
  const rows = await search(query);
  assert.match(rows[0]?.text, /患者再次评估/);
  assert.ok(!rows[0].incomplete);
  assert.equal(rows[0].structure?.leadOnly, undefined);
  assert.deepEqual(select(rows.map(row => ({...row, role:'user'})), query, '', 768), [rows[0].text]);
});

test('shared syntax, conflicts, missing identifiers, different dates and generic subjects are insufficient', async t => {
  const docs = ['客户回访安排在星期三上午。', '南区仓库收货窗口是星期二下午。', '北区仓库收货窗口是星期五。',
    '图标授权需要允许商业分发。', '出差报销需要行程单。'];
  const { search, archive, facts } = corpus(t, docs);
  const rows = [...archive.values()].flat();
  for (const q of ['周几', '合同何时续签', '库房何时接货', '库房何时接货 #336', '旧照片能商用吗',
    '来访人员几号入住', '请不要参考库房何时接货', '考勤周报要留哪些文件', '发货给哪个客户', '星期三去哪里吃饭']) {
    assert.deepEqual(select(rows, q, '', 768), [], q);
  }
  assert.equal((await search('库房何时接货 #336')).length, 0);
  assert.equal(rank('出门办事报账要留哪些单据', [{text: '安排出门游玩。'}]).length, 0);
  facts.forget('A', rows[1].text);
  assert.equal((await search('库房何时接货'))[0].text, rows[2].text);
  archive.get('c2')[0].text = 'changed';
  assert.deepEqual(await search('库房何时接货'), []);
});

test('weak matches require corroboration from a recent accepted turn of the same chat', async t => {
  const { facts, read } = corpus(t, pairs.slice(0, 4).map(p => p[1]));
  for (const [which, recent] of [[2, '请沿用客户回访的安排。'], [3, '继续核对图标授权要求。']]) {
    const [query, body] = pairs[which];
    const row = (await facts.recall('A', query, read))[0];
    const prior = [{ role: 'user', text: recent }];
    assert.equal(facts.supports('A', 'new', row, prior), false);
    facts.enqueue('A', 'new', recent, false, 'turn-' + which);
    facts.resolve(facts.pending('A')[0], prior);
    assert.equal(facts.supports('A', 'new', row, prior), true);
    assert.equal(facts.supports('A', 'other', row, prior), false);
    assert.equal(facts.supports('B', 'new', row, prior), false);
    for (const last of [{ role: 'user', text: '先谈新的主题。' }, { role: 'user', text: recent, taskId: 'x' },
      { role: 'user', text: recent, attachments: [{}] }]) {
      assert.equal(facts.supports('A', 'new', row, [...prior, last]), false);
    }
    const candidate = { role:'user', text: '个人约定：' + body, supported: true };
    assert.deepEqual(select([candidate], query, '', 768), [candidate.text]);
    facts.forget('A', recent);
    assert.equal(facts.supports('A', 'new', row, prior), false);
  }
});

test('a rule upgrade rebuilds derived postings only for unmodified, unforgotten originals', async t => {
  const { db, facts } = corpus(t, []);
  const [query, body] = pairs[0];
  const messages = [{ role:'user', text:'个人约定：' + body }];
  facts.enqueue('A', 'old', messages[0].text, false, 'one');
  facts.resolve(facts.pending('A')[0], messages);
  db.exec('DELETE FROM postings; UPDATE source_receipts SET version=2');
  assert.deepEqual(await facts.recall('A', query, async () => messages), []);
  assert.ok(facts.resolve(facts.pending('A')[0], messages));
  assert.equal((await facts.recall('A', query, async () => messages))[0].text, messages[0].text);
  facts.forget('A', messages[0].text);
  db.exec('UPDATE source_receipts SET version=2');
  facts.resolve(facts.pending('A')[0], messages);
  assert.deepEqual(await facts.recall('A', query, async () => messages), []);
});

test('a single shared noun, opposite movement or the wrong place cannot auto-attach a rule', () => {
  const history = pairs.slice(0, 4).map(([, body]) => ({ role: 'user', text: '个人约定：' + body }));
  for (const q of ['客户何时离职', '客户什么时候生日', '库存何时退货', '西区仓库何时发货',
    '库房何时退货', '出厂报告需要哪些附件', '收入报表需提交哪些单据', '图片可以发布吗',
    '买图可以做商业宣传吗', '客户电话是哪天打', '北区仓库到货时段', '库房何时接货 #777']) {
    assert.deepEqual(select(history, q, '', 768), [], q);
  }
});

test('only the final supplemental request records use, and erasure after staging still wins', async () => {
  const { stage, supplement, release, material } = require('../main/conversation/local-fork-recall.cjs');
  const session = {}, model = { contextWindow: 64000, maxTokens: 8192 };
  const usage = [];
  for (const [i, [query, body]] of pairs.slice(0,4).entries()) {
    const text = '个人约定：' + body, base = { messages: [{ role:'user', content:query }] };
    let current = true;
    const lookup = async () => [{ text, supported: true, active: () => current, report: state => usage.push(state) }];
    await stage(session, query, lookup);
    const out = supplement(base, model, material(session));
    assert.ok(JSON.stringify(out).includes(text), query);
    assert.equal(usage.at(-1), 'used');
    assert.equal(supplement(out, model, material(session)), out);
    current = false;
    assert.equal(supplement(base, model, material(session)), base);
    if (i >= 2) {
      current = true;
      await stage(session, query, async () => [{ ...(await lookup())[0], supported:false }]);
      assert.equal(supplement(base, model, material(session)), base);
      assert.equal(usage.at(-1), 'weak');
    }
    release(session);
  }
});

test('a truncated structural search is useful for browsing but cannot establish uniqueness', async t => {
  const { search } = corpus(t, Array.from({ length: 42 }, (_, n) => '仓库收货安排为星期二，窗口编号 ' + n + '。'));
  const hits = await search('库房何时接货');
  assert.ok(hits.length > 0);
  assert.ok(hits.every(row => row.incomplete));
  const material = [{ role: 'user', ...hits[0], supported: true }];
  assert.deepEqual(select(material, '库房何时接货', '', 768), []);
});

test('a contiguous noun in the question or just scheduling words cannot identify an event', () => {
  const history = ['学校班车发车时间为每天上午八点。', '应聘者复试时间为周四。', '大楼大门检修定于星期五。']
    .map(body => ({ role: 'user', text: '个人约定：' + body }));
  for (const query of ['校车何时报废', '职员离职时间定在周几', '楼门何时拆除']) {
    assert.deepEqual(select(history, query, '', 768), [], query);
  }
});
