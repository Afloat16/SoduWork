'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requested } = require('../main/conversation/connector-intent.cjs');

test('ordinary conversation does not activate the connector host', () => {
  for (const text of ['你好，今天怎么样', '帮我写一个数据库设计说明', '如何使用 Gmail', '发送 password=secret 到 Gmail'])
    assert.equal(requested(text), false, text);
});

test('authoring a package describes future capabilities without requesting an account', () => {
  for (const text of ['创建一个统计邮件的即用', '创建即用：按日期显示 Gmail 邮件', '请帮我制作一个查询数据库的插件',
    '我想创建一个统计邮件的即用', '帮我做一个统计邮件的即用吧', '打开邮件插件', '打开 Gmail 即用',
    '打开邮箱设置', 'Please open the Gmail app', 'Open Gmail settings',
    '把刚才统计邮件的流程做成技能', '创建一个能查询 #华东 数据库的技能', '帮我写一个统计邮件的即用',
    'Create a Gmail reporting app', 'Build a plugin that reads Gmail'])
    assert.equal(requested(text), false, text);
  for (const text of ['查询邮件里提到的即用', '创建一个 GitHub issue：反馈即用问题', '使用 Gmail 发送插件文档',
    '在 MySQL 创建插件表', '查询订单表前十条数据，然后做成插件', 'Create a GitHub issue for the app',
    'Create a MySQL table named plugin'])
    assert.equal(requested(text), true, text);
});

test('explicit external data requests activate the connector host', () => {
  for (const text of [
    '查询 MySQL orders 表前十条数据',
    '查询最近的邮件',
    '打开第二封邮件',
    '看看 #财务库 的订单',
    'search GitHub issues assigned to me',
    '查询代码仓库中的 issue',
  ]) assert.equal(requested(text), true, text);
});

test('page, setup, selection and result references use the same cues as account routing', () => {
  for (const text of ['下一页', 'next page', '连接 PostgreSQL', '再接一个 Gmail', '#财务库',
    '使用 custom-api 查询', '使用华东，查询最新数据', '使用华东', '切换到 inbox-east', '查询库存服务的订单', '回复这封邮件',
    '查询订单表前十条数据', '将第一条数据的状态修改为已完成', '重新查询刚才修改的记录',
    '查一下 `sample_orders` 表', '发送 Gmail 报价单\n' + '合成正文'.repeat(600)])
    assert.equal(requested(text), true, text.slice(0, 40));
  for (const text of ['用中文回答', '用英文回复', '用户反馈', '检查系统日志', '帮我打开系统设置', '选择新的主题', '使用 Python 写一个网页', '查看本地文件', '修改项目文档', '打开这个项目', '如何查看下一页', '不要查询 Gmail',
    '帮我修改第三段文字', 'PR #123', '查看第一个城市的旅游攻略', '看附件\n查询 Gmail', '继续'])
    assert.equal(requested(text), false, text);
});

test('queued edits replace both the original target and the need for preflight', async () => {
  const pluginTurn = require('../main/pi-session/plugin-turn');
  const queue = require('../main/pi-session/turn-queue').createTurnQueue();
  const calls = [];
  const options = { resolveConnectors: async query => { calls.push(query.text); return { guide: '' }; } };
  for (const [before, after, expected] of [['普通问题', '查询最近的邮件', true], ['查询 MySQL', '普通问题', false]]) {
    const item = queue.add({ text: before, options: {
      interactiveConnectors: true, inputPreparation: { userText: before },
    } });
    assert.equal(queue.edit(item.id, after), true);
    const turn = queue.take();
    assert.equal(pluginTurn.needsPreparation(options, turn.options, turn.text), expected);
    const prepared = await pluginTurn.prepare(options, turn.options, undefined, {}, turn.text);
    prepared.cleanup();
  }
  assert.deepEqual(calls, ['查询最近的邮件']);
});
