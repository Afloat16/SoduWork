'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const writes = require('../main/conversation/connector-write.cjs');

const args = { title: 'Read this', body: 'Approved message', owner: 'example', repo: 'demo' };

async function proposal(t, { confirmation = 1, answer = 'approve', failure, provider = 'github', tool = 'create_issue', input = args } = {}) {
  const device = identity();
  const events = [];
  const lease = await writes.create({
    ticket: 'initial-capability', url: device.hub + '/api/v1/mcp', confirmation,
    choice: { provider, writeTool: tool, server: 'Team', revision: 'e'.repeat(64) },
    authorize: async () => {
      if (failure === 'revoked' && events.length === 2) throw Error('revoked');
      return device;
    },
    interact: async preview => {
      events.push({ preview });
      return { action: answer };
    },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      events.push({ url, init, body });
      if (url.endsWith('/plugins/confirm-connector-write')) {
        if (failure === 'lost') throw Error('disconnected');
        if (failure === 'rejected') return { ok: false };
        const ticket = failure === 'unchanged' ? body.ticket : 'approved-capability';
        return { ok: true, json: async () => ({ ticket }) };
      }
      return { ok: true, json: async () => ({ id: body.id, jsonrpc: '2.0', result: {
        isError: false, content: [{ type: 'text', text: 'created' }] } }) };
    },
  });
  t.after(lease.cleanup);
  async function invoke() {
    const response = await fetch(lease.url, {
      method: 'POST', headers: { Authorization: 'Bearer ' + lease.token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'plugin_mcp_call', arguments: { server: 'Team', tool, arguments: input } } }),
    });
    return (await response.json()).result;
  }
  return { events, device, invoke };
}

test('device confirmation binds the exact preview to a new host-only capability', async t => {
  const { events, device, invoke } = await proposal(t);
  const response = await invoke();
  assert.equal(response.isError, false);
  assert.equal((await invoke()).isError, true);
  assert.equal(events.length, 3);
  const [question, confirmation, dispatch] = events;
  assert.deepEqual(JSON.parse(question.preview.preview), args);
  assert.equal(confirmation.url, device.hub + '/api/v1/plugins/confirm-connector-write');
  assert.equal(confirmation.init.headers.Authorization, 'Device ' + device.session);
  assert.equal(confirmation.init.redirect, 'error');
  assert.deepEqual(confirmation.body, { ticket: 'initial-capability', server: 'Team', tool: 'create_issue', arguments: args });
  assert.equal(dispatch.url, device.hub + '/api/v1/mcp');
  assert.equal(dispatch.init.headers.Authorization, 'Bearer approved-capability');
  assert.deepEqual(dispatch.body.params.arguments.arguments, args);
  assert.doesNotMatch(JSON.stringify([question, response]), /capability|Device /);
});

test('failed confirmation, cancellation or revoked policy never falls back to the original capability', async t => {
  for (const failure of ['lost', 'rejected', 'unchanged', 'revoked', 'cancel']) {
    const { invoke, events } = await proposal(t, { failure, answer: failure === 'cancel' ? 'cancel' : 'approve' });
    assert.equal((await invoke()).isError, true, failure);
    assert.equal((await invoke()).isError, true, failure);
    assert.equal(events.length, failure === 'cancel' ? 1 : 2, failure);
    assert.ok(!events.some(event => event.url?.endsWith('/mcp')));
  }
});

test('database changes require a signed preview and clearly identify destructive operations', async t => {
  const change = { provider: 'mysql', tool: 'database_change', input: { operation: 'drop_table', table: 'orders' } };
  await assert.rejects(proposal(t, { ...change, confirmation: null }));
  await assert.rejects(proposal(t, { ...change, provider: 'gmail' }));
  const cancelled = await proposal(t, { ...change, answer: 'cancel' });
  assert.equal((await cancelled.invoke()).isError, true);
  assert.equal(cancelled.events.length, 1);
  assert.match(cancelled.events[0].preview.title, /整张表及全部数据/);
  assert.match(cancelled.events[0].preview.preview, /orders/);
  const approved = await proposal(t, change);
  assert.equal((await approved.invoke()).isError, false);
  assert.deepEqual(approved.events[1].body.arguments, change.input);
  assert.equal((await approved.invoke()).isError, true);
});

test('SQL previews never replace the original proof or execution arguments', async t => {
  const insert = { table: 'orders', values: { title: "O'Brien", quantity: 3 } };
  for (const [provider, tool, input, pattern] of [
    ['mysql', 'insert_row', insert, /INSERT INTO `orders`.*\nVALUES \(:p1, 3\);\n-- :p1 = "O'Brien"/],
    ['postgres', 'database_change', { operation: 'insert', ...insert }, /INSERT INTO "public"\."orders"/],
    ['sqlite', 'database_change', { operation: 'delete', table: 'orders', where: { id: 37 } }, /DELETE FROM main\."orders"\nWHERE "id" = 37;/],
    ['clickhouse', 'database_change', { operation: 'update', table: 'orders', where: { id: 37 }, values: { quantity: 3 } },
      /排序键不保证唯一.*\n\nALTER TABLE `orders`\nUPDATE `quantity` = 3\nWHERE `id` = 37;/],
  ]) {
    const { events, invoke } = await proposal(t, { provider, tool, input });
    assert.equal((await invoke()).isError, false);
    assert.equal(events[0].preview.previewFormat, 'sql');
    assert.match(events[0].preview.preview, pattern);
    assert.deepEqual(events[1].body.arguments, input);
    assert.deepEqual(events[2].body.params.arguments.arguments, input);
  }
});

test('MongoDB updates preserve the selected id and types from preview through dispatch', async t => {
  const oid = '0123456789abcdef01234567';
  const values = { monthlyValue: '84.80', total: 84.8 };
  for (const id of [{ $oid: oid }, oid, 17]) {
    const where = { _id: id };
    const change = { operation: 'update', collection: 'REPORT_1', where, values };
    for (const input of [change, { operation: 'update', collection: 'REPORT_1', filter: where, update: { $set: values } }]) {
      const { invoke, events } = await proposal(t, { provider: 'mongodb', tool: 'database_change', input });
      assert.equal((await invoke()).isError, false);
      const [question, proof, dispatch] = events;
      assert.deepEqual(JSON.parse(question.preview.preview), change);
      assert.deepEqual(proof.body.arguments, change);
      assert.deepEqual(dispatch.body.params.arguments.arguments, change);
      assert.equal((await invoke()).isError, true);
      assert.equal(events.length, 3);
    }
  }
});

test('MongoDB never drops a predicate or an update operator to make a write fit', async t => {
  const update = { $set: { total: 12 } };
  const change = { operation: 'update', collection: 'reports', filter: { _id: 12 }, update };
  for (const extra of [
    { filter: {} }, { filter: { _id: 12, owner: 1 } }, { filter: { _id: { $in: [12] } } },
    { filter: { _id: { $oid: 'not-an-objectid' } } }, { where: { _id: 13 } }, { upsert: true },
    { update: { ...update, $inc: { count: 1 } } }, { update: { $set: { _id: 13 } } },
    { update: { $set: {} } }, { update: { $set: { 'owner.name': 'example' } } },
  ]) {
    const { invoke, events } = await proposal(t, { provider: 'mongodb', tool: 'database_change', input: { ...change, ...extra } });
    const result = await invoke();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /where.*values/);
    assert.deepEqual(events, []);
  }
  const cancelled = await proposal(t, { provider: 'mongodb', tool: 'database_change', input: change, answer: 'cancel' });
  assert.equal((await cancelled.invoke()).isError, true);
  assert.equal(cancelled.events.length, 1);
});

test('unsupported confirmation protocol cannot grant a write lease', async t => {
  await assert.rejects(proposal(t, { confirmation: 2 }), /更新客户端/);
});
