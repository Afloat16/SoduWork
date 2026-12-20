'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tags = require('../core/connector-tags');
const products = require('../../skills/mcp-studio/references/connectors.json');
const east = { name: 'MySQL', templateKey: 'connector-mysql', tags: ['华东', '生产', '客户 A'] };
const west = { name: 'MySQL (2)', templateKey: 'connector-mysql', tags: ['华西', '生产', '客户 B'] };
const mail = { name: 'Gmail', templateKey: 'connector-gmail', tags: ['华东', '测试'] };
const rows = [east, west, mail];

test('tag editing normalizes, deduplicates and round trips labels, keeping spaces and rejecting control characters', () => {
  const list = tags.parse('ＰＲＯＤ，prod、  华东, Team   A');
  assert.deepEqual(list, ['PROD', '华东', 'Team A']);
  assert.deepEqual(tags.parse(tags.format(list)), list);
  assert.deepEqual(tags.parse(''), []);
  for (const label of ['.', '-test', 'x'.repeat(25), 'a\u202eb', 'url/test', 'password', ' token', 'abc@company', 'a\nb', 'a<script>', {}])
    assert.throws(() => tags.normalize([label]));
  assert.throws(() => tags.normalize(Array.from({length:11}, (_, i) => String(i))));
  assert.deepEqual(tags.safe('invalid'), []);
});

test('only short public hints from the user request become tag suggestions', () => {
  assert.deepEqual(tags.suggest('连接我的工作飞书'), ['工作']);
  assert.deepEqual(tags.suggest('连接个人飞书'), ['个人']);
  assert.deepEqual(tags.suggest('连接华东生产的 PostgreSQL 数据库，用于订单'), ['华东','生产','订单']);
  assert.deepEqual(tags.suggest('连接华东生产订单库 MySQL，给星河项目使用'), ['华东','生产','订单','星河项目']);
  assert.deepEqual(tags.suggest('Connect to staging PostgreSQL'), ['staging']);
  assert.deepEqual(tags.suggest('连接开发环境 MySQL，标签：订单、测试'), ['订单','测试']);
  assert.deepEqual(tags.suggest('连接 GitHub #工作 #订单 #工作'), ['工作','订单']);
  for (const value of ['连接 Gmail', '连接 MySQL，密码=example', '连接 postgres://alice:example@localhost', '连接飞书\n#私人'])
    assert.deepEqual(tags.suggest(value), []);
});

test('all shipped providers are recognized by id and product name even when only a competing service exists', () => {
  for (const product of products) {
    const other = product.id === 'gmail' ? east : mail;
    for (const token of [product.id, product.name]) {
      assert.equal(tags.service(token), product.id, token);
      assert.equal(tags.match('使用 ' + token + ' #华东', [other]).status, 'missing', token);
    }
  }
});

test('the agent must narrow candidates by service and every requested tag, or ask for clarification', () => {
  for (const text of ['请用华东生产MySQL', '查询数据库 #生产 #华东', 'MySQL #[客户 A]', '查 #华东 #生产'])
    assert.deepEqual(tags.match(text, rows), { status: 'match', rows: [east] }, text);
  for (const text of ['请用 #生产', 'MySQL', '华东', '不要用 #华西'])
    assert.equal(tags.match(text, rows).status, 'ambiguous', text);
  for (const text of ['MySQL #测试', '使用 #华东 #不存在', '请用 PostgreSQL #生产'])
    assert.equal(tags.match(text, rows).status, 'missing', text);
  assert.deepEqual(tags.match('用 MySQL (2)', rows).rows, [west]);
  assert.deepEqual(tags.match('orders-west', [{name:'orders-west',templateKey:'connector-mysql'}]).rows.map(x=>x.name), ['orders-west']);
  assert.equal(tags.match('今天星期几？', rows).status, 'none');
  assert.equal(tags.match('product', [{name:'constructor', tags:['prod']}]).status, 'none');
  assert.equal(tags.match('MySQL #华东', [...rows, {...east}]).status, 'ambiguous');
});

test('database matching uses the current trusted catalog without retaining another scope', () => {
  const extension = { name: 'Warehouse', templateKey: 'connector-warehouse', tags: ['订单'] };
  const forged = { name: 'Redis', type: 'http', tags: ['订单'], setup: { kind: 'database' } };
  const query = '查询数据库 #订单';
  const records = [extension, forged, mail];
  assert.equal(tags.match(query, records).status, 'missing');
  assert.deepEqual(tags.match(query, records, row => row === extension), { status: 'match', rows: [extension] });
  assert.equal(tags.match(query, records, () => false).status, 'missing');
  assert.equal(tags.match(query, records).status, 'missing');
  assert.equal(tags.isDatabase({ command: 'soduwork-connector', args: ['sqlite'] }), true);
  assert.equal(tags.isDatabase({ ...east, command: 'soduwork-connector', args: ['gmail'] }), false);
  assert.equal(tags.isDatabase({ name: 'PostgreSQL' }), false);
});

test('the browser can match bundled databases before and after setup metadata loads', () => {
  const window = {};
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('../core/connector-tags'), 'utf8'), { window });
  const api = window.SoduWorkConnectorTags;
  const custom = { name: 'Team', templateKey: 'connector-team', tags: ['华东'] };
  const items = [east, custom];
  assert.equal(api.match('查数据库 #华东', items).rows[0], east);
  window.SoduWorkConnectorSetup = {
    setup: ({ key }) => ({ kind: key === custom.templateKey ? 'database' : 'service' }),
  };
  assert.equal(api.match('查数据库 #华东', items).rows[0], custom);
  assert.equal(api.match('查数据库 #华东', [east]).status, 'missing');
});
