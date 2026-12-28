'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { begin, clear, select } = require('../main/conversation/connector-results.cjs');
const { resultBinding } = require('../main/conversation/connector-provider.cjs');

function session(t, provider) {
  const scope = Symbol();
  const turn = (text, revision = 'rev1') => begin(scope, revision, { provider, server: 'fixture' }, text);
  t.after(() => clear(scope));
  return { scope, turn };
}
function publish(turn, tool, args, data, server = 'fixture') {
  const record = turn.reading(tool, args);
  record?.({ isError: false, content: [{ text: JSON.stringify({ server, tool, result: data }) }] });
}
const page = { primaryKey: ['region', 'code'], columns: ['code', 'region'], rows: [[42, 'west'], [61, 'north']] };
const change = (code, region) => ({ table: 'items', operation: 'update', where: { code, region }, values: { quantity: 2 } });
const first = change(42, 'west'), second = change(61, 'north');
const accepts = (turn, args) => turn.matches('database_change', args, true);
const load = (turn, data = page, server) => publish(turn('查数据'), 'read_rows', { table: 'items' }, data, server);

test('Chinese time ranges do not select a prior item on a read-only turn', t => {
  const scope = Symbol();
  t.after(() => clear(scope));
  const turn = (text, mode = 'read') => begin(scope, 'rev1', { provider: 'sqlite', server: 'fixture', mode }, text);
  for (const period of ['这个月', '上一个月', '这个季度', '下一个星期']) {
    const query = turn('使用 SQLite 查询' + period + '的订单');
    assert.equal(query.matches('read_rows', { table: 'items' }, false), true, period);
  }
  for (const phrase of ['这个月订单', '这个月有多少订单', '这个月,按日期汇总', '这个星期一的订单']) {
    assert.equal(turn('使用 SQLite 查询' + phrase).matches('read_rows', { table: 'items' }, false), true, phrase);
  }
  assert.equal(turn('查询这个月的第二条记录').matches('read_rows', { table: 'items' }, false), false);
  assert.equal(turn('查看上一个月报').referring, true);
  assert.equal(accepts(turn('修改这个月的订单', 'confirm'), first), false);
});

test('a composite identity is bound to exact types, resource, page order and the active selection', t => {
  const { turn, scope } = session(t, 'postgres');
  load(turn);
  const update = turn('修改第二条记录');
  for (const wrong of [first, change(2, 'north'), change('61', 'north'), { ...second, where: { code: 61 } },
    { ...second, operation: 'drop_table' }, { ...second, schema: 'another' }, { ...second, table: 'other' }])
    assert.equal(accepts(update, wrong), false);
  assert.equal(accepts(update, second), true);
  update.written('database_change', second);
  assert.equal(accepts(turn('修改这条记录'), second), true);
  assert.equal(accepts(turn('更新上一条记录'), first), true);
  assert.equal(accepts(turn('更新下一条记录'), second), false);
  assert.equal(accepts(turn('修改第一条记录'), first), true);
  assert.equal(accepts(turn('修改第一条记录'), second), false);
  assert.equal(accepts(turn('修改第一条和第二条记录'), first), false);
  const next = turn('修改第一条记录');
  select(scope, 'different');
  assert.equal(accepts(next, first), false);
  assert.equal(accepts(turn('修改第一条记录'), first), false);
});

test('late, untrusted, expired, missing, ambiguous and cross-session pages cannot select a row', t => {
  const { turn } = session(t, 'sqlite');
  for (const invalid of [{ ...page, rows: [] }, { ...page, primaryKey: [] }, { ...page, rows: [page.rows[0], page.rows[0]] },
    { ...page, truncated: true }, { ...page, rows: [[Number.MAX_SAFE_INTEGER + 1, 'west']] }]) {
    load(turn, invalid);
    assert.equal(accepts(turn('修改第一条记录'), first), false);
  }
  load(turn, page, 'another');
  assert.equal(accepts(turn('修改第一条记录'), first), false);
  const multiple = turn('查询两张表');
  for (const table of ['other', 'items']) publish(multiple, 'read_rows', { table }, page);
  assert.equal(accepts(turn('修改第一条记录'), first), false);
  const late = turn('查询前十条');
  const complete = late.reading('read_rows', { table: 'items' });
  const after = turn('更新第一行');
  publish({ reading: () => complete }, 'read_rows', {}, page);
  assert.equal(accepts(after, first), false);
  load(turn);
  assert.equal(accepts(session(t, 'sqlite').turn('修改第一条记录'), first), false);
  assert.equal(accepts(turn('修改第一条记录', 'rev2'), first), false);
  load(turn);
  const pending = turn('修改第一条记录');
  assert.equal(accepts(pending, first), true);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 601000);
  assert.equal(accepts(pending, first), false);
});

test('a post-write read cannot replace the confirmed record or reorder its page', t => {
  const { turn } = session(t, 'mysql');
  const update = turn('修改数据');
  update.written('database_change', second);
  publish(update, 'read_rows', { table: 'items' }, { ...page, rows: [page.rows[0]] });
  assert.equal(accepts(turn('修改刚才更新的记录'), first), false);

  load(turn);
  const edit = turn('修改第二行');
  publish(edit, 'read_rows', { table: 'items', where: second.where }, { ...page, rows: [page.rows[1]] });
  edit.written('database_change', second);
  publish(edit, 'read_rows', { table: 'items', where: second.where }, { ...page, rows: [page.rows[1]] });
  assert.equal(accepts(turn('重新查询刚才更新的记录'), second), true);
  assert.equal(accepts(turn('修改第一行'), first), true);
});

test('MongoDB IDs are not coerced and sorting keys cannot identify ClickHouse rows', t => {
  const oid = '1234567890abcdef12345678';
  for (const id of [12, '12', oid, { $oid: oid }]) {
    const { turn } = session(t, 'mongodb');
    publish(turn('查询'), 'find_documents', { collection: 'orders' }, { documents: [{ _id: id }] });
    const target = turn('修改第一条数据');
    const arg = { operation: 'update', collection: 'orders', where: { _id: id }, values: { n: 2 } };
    assert.equal(accepts(target, arg), true);
    assert.equal(accepts(target, { ...arg, collection: 'others' }), false);
    assert.equal(accepts(target, { ...arg, where: { _id: typeof id === 'string' ? { $oid: id } : String(id) } }), false);
  }
  const { turn } = session(t, 'clickhouse');
  load(turn);
  assert.equal(accepts(turn('修改第一条记录'), first), false);
});

test('an explicit first page can start a query without accepting a different initial position', t => {
  const { turn } = session(t, 'sqlite');
  const start = turn('查询订单表第一页');
  const query = { table: 'orders', limit: 1, order_by: 'id' };
  assert.equal(start.matches('read_rows', query, false), true);
  assert.equal(start.matches('read_rows', { ...query, offset: 1 }, false), false);
  assert.equal(start.matches('database_change', first, true), false);
  publish(start, 'read_rows', query, { primaryKey: ['id'], columns: ['id'], rows: [[31]], offset: 0, limit: 1 });
  assert.equal(turn('下一页').matches('read_rows', { ...query, offset: 1 }, false), true);
  const mail = session(t, 'gmail').turn('show page 1');
  assert.equal(mail.matches('list_messages', { q: 'inbox' }, false), true);
  assert.equal(mail.matches('list_messages', { q: 'inbox', page_token: 'wrong' }, false), false);
  assert.equal(mail.matches('get_message', { message_id: 'wrong' }, false), false);
});

test('SQL page navigation requires a stable key and a trusted offset receipt', t => {
  const { turn } = session(t, 'postgres');
  const query = { table: 'items', schema: 'sales', limit: 2, columns: ['id', 'title'], order_by: 'id' };
  const first = { primaryKey: ['id'], columns: query.columns, rows: [[73, 'a'], [92, 'b']], offset: 0, limit: 2 };
  const next = { ...query, offset: 2 };
  for (const invalid of [{ ...query, order_by: 'title' }, { table: 'items', limit: 2 }]) {
    publish(turn('查数据'), 'read_rows', invalid, first);
    assert.equal(turn('下一页').matches('read_rows', { ...invalid, offset: 2 }, false), false);
  }
  publish(turn('查数据'), 'read_rows', query, first);
  assert.equal(turn('上一页').matches('read_rows', query, false), false);
  const second = turn('第2页');
  for (const change of [{ schema: 'public' }, { columns: ['title'] }, { order_by: undefined }, { offset: '2' }])
    assert.equal(second.matches('read_rows', { ...next, ...change }, false), false);
  assert.equal(second.matches('read_rows', next, false), true);
  publish(second, 'read_rows', next, { ...first, rows: [[108, 'c']], offset: 2 });
  assert.equal(second.matches('read_rows', next, false), false);
  const edit = turn('修改第一条记录');
  const args = { table: 'items', schema: 'sales', operation: 'update', where: { id: 108 }, values: { title: 'new' } };
  assert.equal(accepts(edit, { ...args, where: { id: 73 } }), false);
  assert.equal(accepts(edit, args), true);
  assert.equal(turn('下一页').matches('read_rows', { ...next, offset: 4 }, false), false);
  const prior = turn('上一页');
  assert.equal(prior.matches('read_rows', query, false), true);
  publish(prior, 'read_rows', query, first);
  publish(turn('下一页'), 'read_rows', next, { columns: query.columns, rows: [], offset: 2, limit: 2 });
  assert.equal(accepts(turn('修改第一条数据'), args), false);
  const back = turn('上一页');
  assert.equal(back.matches('read_rows', query, false), true);
  publish(back, 'read_rows', query, first);
  const wrong = turn('下一页');
  publish(wrong, 'read_rows', next, { ...first, rows: [[108, 'c']], offset: 6 });
  assert.equal(accepts(turn('修改第一条记录'), args), false);
  publish(turn('查数据'), 'read_rows', query, first);
  const stale = turn('下一页');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 601000);
  assert.equal(stale.matches('read_rows', next, false), false);
});

test('MongoDB paging preserves the filter, typed key and sort sequence including the unique tiebreaker', t => {
  const { turn } = session(t, 'mongodb');
  const query = { collection: 'items', limit: 1, filter: { value: 3 } };
  const first = { documents: [{ _id: 44 }], limit: 1, skip: 0 };
  const sort = [['date', '-1'], ['_id', '1']];
  publish(turn('查询'), 'find_documents', { ...query, sort: [sort[0]] }, first);
  assert.equal(turn('下一页').matches('find_documents', { ...query, sort: [sort[0]], skip: 1 }, false), false);
  for (const start of [query, { ...query, sort }]) {
    publish(turn('查询'), 'find_documents', start, first);
    const turn2 = turn('next page');
    const next = { ...start, skip: 1 };
    for (const change of [{ collection: 'other' }, { sort: [...sort].reverse() }, { filter: { value: '3' } },
      { filter: {} }, { limit: 2 }, { skip: 2 }])
      assert.equal(turn2.matches('find_documents', { ...next, ...change }, false), false);
    assert.equal(turn2.matches('find_documents', next, false), true);
    publish(turn2, 'find_documents', next, { documents: [{ _id: '44' }], limit: 1, skip: 1 });
    const update = turn('修改第一条数据');
    const change = { collection: 'items', operation: 'update', where: { _id: '44' } };
    assert.equal(accepts(update, change), true);
    assert.equal(accepts(update, { ...change, where: { _id: 44 } }), false);
  }
});

test('a declared page token only applies to its query and never selects a different object', t => {
  for (const provider of ['gmail', 'google-drive', 'jira']) {
    const { turn } = session(t, provider);
    const { list, get, items, id, argument, page } = resultBinding(provider);
    const query = provider === 'jira' ? { jql: 'project = TEST' } : { q: 'test' };
    const first = { [items]: [{ [id]: 'item-1' }], [page.next]: 'one-to-two' };
    const next = { ...query, [page.argument]: first[page.next] };
    publish(turn('查询'), list, query, first);
    const second = turn('下一页');
    for (const invalid of [query, { [page.argument]: 'one-to-two' }, { ...query, [page.argument]: 'other' }])
      assert.equal(second.matches(list, invalid, false), false);
    assert.equal(second.matches(get, { [argument]: 'item-1' }, false), false);
    assert.equal(second.matches(list, next, false), true);
    publish(second, list, next, { [items]: [{ [id]: 'item-2' }] });
    assert.equal(second.matches(get, { [argument]: 'item-1' }, false), false);
    assert.equal(second.matches(get, { [argument]: 'item-2' }, false), true);
    assert.equal(turn('下一页').matches(list, next, false), false);
    const previous = turn('上一页');
    assert.equal(previous.matches(list, query, false), true);
    publish(previous, list, query, first);
    assert.equal(turn('下一页', 'new-account').matches(list, next, false), false);
    if (provider !== 'jira') {
      publish(turn('查询'), list, undefined, first);
      assert.equal(turn('下一页').matches(list, { [page.argument]: first[page.next] }, false), true);
    }
  }
});

test('a provider without a page binding cannot replace the previous list on a paging request', t => {
  const { turn } = session(t, 'outlook');
  const { list, items, id, get, argument } = resultBinding('outlook');
  publish(turn('查询邮件'), list, {}, { [items]: [{ [id]: 'original' }] });
  const next = turn('下一页');
  assert.equal(next.matches(list, {}, false), false);
  assert.equal(next.matches(get, { [argument]: 'other' }, false), false);
  assert.equal(turn('打开第一封邮件').matches(get, { [argument]: 'original' }, false), true);
});

test('nested cursors require the declared response path, original query and exact token', t => {
  const { turn } = session(t, 'hubspot');
  const list = 'list_contacts', query = { limit: 1 }, next = { ...query, after: '001' };
  const page = { results: [{ id: '7' }] };
  for (const wrong of [{ after: '001' }, { next: [{ after: '001' }] }, { next: { after: 1 } }]) {
    publish(turn('查询联系人'), list, query, { ...page, paging: wrong });
    assert.equal(turn('下一页').matches(list, next, false), false);
  }
  publish(turn('查询联系人'), list, query, { ...page, paging: { next: { after: '001' } } });
  const second = turn('下一页');
  assert.equal(second.matches(list, { limit: 1, after: '1' }, false), false);
  assert.equal(second.matches(list, { limit: 2, after: '001' }, false), false);
  assert.equal(second.matches(list, next, false), true);
  publish(second, list, next, { results: [{ id: '8' }] });
  const open = turn('打开第一个联系人');
  assert.equal(open.matches('get_contact', { contact_id: '7' }, false), false);
  assert.equal(open.matches('get_contact', { contact_id: '8' }, false), true);
  assert.equal(turn('上一页').matches(list, query, false), true);
});

test('bundled list/detail declarations bind access to the selected entity and check returned identity', t => {
  for (const provider of ['gmail', 'outlook', 'google-drive', 'onedrive', 'jira']) {
    const { turn } = session(t, provider);
    const { list, items, id, get, argument } = resultBinding(provider);
    publish(turn('list'), list, {}, { [items]: [{ [id]: 'item1' }, { [id]: 'item2' }] });
    const open = turn('open second item');
    assert.equal(open.matches(get, { [argument]: 'item1' }, false), false);
    assert.equal(open.matches(get, { [argument]: 'item2' }, false), true);
    publish(open, get, { [argument]: 'item2' }, { [id]: 'item1' });
    assert.equal(turn('open this item').matches(get, { [argument]: 'item2' }, false), false);
  }
});

test('Redis and Elasticsearch verify both target and resource', t => {
  const redis = session(t, 'redis');
  publish(redis.turn('scan'), 'scan_keys', {}, { keys: ['alpha', 'beta'] });
  const get = redis.turn('查看第二条记录');
  for (const tool of ['get_type', 'get_value']) {
    assert.equal(get.matches(tool, { key: 'alpha' }, false), false);
    assert.equal(get.matches(tool, { key: 'beta' }, false), true);
  }
  const elastic = session(t, 'elasticsearch');
  publish(elastic.turn('list'), 'search_documents', { index: 'items' }, { documents: [{ _id: '7', _index: 'items' }] });
  const selected = elastic.turn('修改第一条');
  assert.equal(accepts(selected, { operation: 'update', index: 'items', id: '7' }), true);
  assert.equal(accepts(selected, { operation: 'update', index: 'other', id: '7' }), false);
});
