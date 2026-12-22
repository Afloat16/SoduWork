'use strict';
const leaseFiles = require('../../skills/mcp-tools/scripts/lease-file.cjs');
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const connectors = require('../main/conversation-connectors.cjs');
const grants = require('../main/pi-session/plugin-grant');
const context = require('../main/pi-session/plugin-context');
const hidden = require('../main/pi-session/connector-context.cjs');
const pluginTurn = require('../main/pi-session/plugin-turn');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const policy = () => ({ ok: true, skills: [{ name: 'mcp-tools' }], enabled: ['mcp-tools'], revoked: [] });
const catalog = () => ({ company: [{ name: 'company', enabled: true }], enabledCompany: ['company'],
  personal: [{ name: 'personal', enabled: true, approved: true }] });
function fixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-connectors-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let current = identity(), requests = [], policies = 0;
  const app = { getPath: () => root };
  const resolve = connectors.resolver({ app, identity: current, identityOf: async () => current,
    allowed: true, ref: 'ordinary-conversation', bridgePath: () => '/fixture/mcp.mjs',
    fetchPolicy: async (...args) => { policies++; assert.equal(args[3], true); return policy(); },
    catalog: async () => catalog(), platformGuidance: async () => '',
    request: async (_identity, body) => { requests.push(body); return {
      mcpGrant: { ticket: 'fixture-private-ticket-' + requests.length, servers: body.personalMcpServers } }; },
    ...extra });
  return { resolve, root, app, requests, changeIdentity: value => { current = value; },
    files: () => fs.existsSync(grants._grantRoot(app)) ? fs.readdirSync(grants._grantRoot(app)) : [],
    get policies() { return policies; } };
}
const chosen = { text: '使用 personal' };
test('only an explicitly selected server receives a lease without exposing secrets or full tool schemas', async t => {
  const f = fixture(t);
  const a = await f.resolve(chosen);
  assert.deepEqual(a.servers, ['personal']);
  assert.deepEqual(f.requests[0].pluginIds, []);
  assert.equal(f.requests[0].conversationId, 'ordinary-conversation');
  assert.equal(f.files().length, 1);
  const stored = fs.readFileSync(path.join(grants._grantRoot(f.app), f.files()[0]), 'utf8');
  assert.doesNotMatch(stored, /fixture-private-ticket-1/);
  const handle = JSON.parse(a.guide.match(/--config (".*?") list/)[1]);
  const lease = leaseFiles.load(handle).servers[grants.SERVER_NAME];
  assert.ok(!stored.includes(lease.headers.Authorization));
  assert.notEqual(path.basename(handle), f.files()[0]);
  assert.equal(a.redact(lease.headers.Authorization), 'Bearer [hidden]');
  assert.doesNotMatch(JSON.stringify(a[require('../main/agent-runtime/process-grants').REDACTIONS]), /fixture-private-ticket/);
  assert.doesNotMatch(a.guide, /fixture-private|headers|inputSchema/);
  assert.match(a.guide, /plugin_mcp_list/);
  assert.equal(a.redact('fixture-private-ticket-1'), '[hidden]');
  a.cleanup(); a.cleanup(); assert.deepEqual(f.files(), []);
  const b = await f.resolve(chosen); assert.equal(f.policies, 2); assert.equal(f.requests.length, 2);
  b.cleanup();
});
test('only the active account can use a local lease and the Hub alone receives its ticket', async t => {
  const seen = [];
  const server = require('node:http').createServer((request, response) => {
    seen.push([request.url, request.headers.authorization]);
    request.resume();
    response.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hub = 'http://127.0.0.1:' + server.address().port;
  let current = { ...identity(), hub };
  const lease = await grants.hubLease(fixture(t).app, current, async () => current, 'synthetic-ticket');
  t.after(lease.cleanup);
  assert.doesNotMatch(JSON.stringify(lease), /synthetic-ticket/);
  async function send(token) {
    const response = await fetch(lease.url, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: '{}' });
    assert.doesNotMatch(await response.text(), /synthetic-ticket/);
    return response.status;
  }
  assert.equal(await send('invalid'), 403);
  assert.equal(await send(lease.token), 200);
  current = { ...identity('two'), hub };
  assert.equal(await send(lease.token), 401);
  lease.cleanup();
  await assert.rejects(send(lease.token));
  assert.deepEqual(seen, [['/api/v1/mcp', 'Bearer synthetic-ticket']]);
});
test('selection respects company precedence, explicit plugin grants and disabled/unapproved personal connections', () => {
  const value = { company: [{ name: 'Office', enabled: true }, { name: 'unchecked', enabled: true }],
    enabledCompany: ['Office'], personal: [
      { name: 'office', enabled: true, approved: true }, { name: 'off', enabled: false, approved: true },
      { name: 'pending', enabled: true, approved: false }, { name: 'incomplete', approved: true },
      { name: 'extra', enabled: true, approved: true }, { name: 'soduwork-media', enabled: true, approved: true }] };
  assert.deepEqual(connectors.names(value), ['Office', 'extra']);
  assert.deepEqual(connectors.names(value, ['OFFICE']), ['extra']);
});

const database = (name, tags, extra = {}) => ({
  name, templateKey: 'connector-mysql', tags, enabled: true, approved: true,
  env: { MYSQL_PASSWORD: 'private-fixture-value' }, ...extra,
});
test('the resolver selects one matching instance without publishing the full catalog', async t => {
  const rows = Array.from({ length: 22 }, (_, i) => database('db-' + i, ['测试']));
  rows.push(database('db-orders', ['生产', '订单']), database('db-users', ['生产', '用户']));
  const f = fixture(t, { catalog: () => ({ ...catalog(), personal: rows }),
    platformGuidance: () => assert.fail('no other account should be injected') });
  for (const text of ['用 MySQL #生产 #订单 查询订单', '使用生产的订单数据库']) {
    const prepared = await f.resolve({ text });
    assert.deepEqual(prepared.servers, ['db-orders']);
    assert.deepEqual(f.requests.at(-1).personalMcpServers, ['db-orders']);
    assert.doesNotMatch(JSON.stringify(f.requests), /生产|订单|private-fixture/);
    assert.doesNotMatch(prepared.guide, /db-users|private-fixture|MYSQL_PASSWORD|db-0/);
    prepared.cleanup();
  }
});
test('ambiguous, unapproved, disabled and shadowed instances do not fall through to a different server', async t => {
  const f = fixture(t, { catalog: () => ({ ...catalog(), personal: [
    database('order-prod', ['订单', '生产']), database('order-test', ['订单', '测试']),
    database('cannot-show', ['订单', '停用'], { enabled: false }),
    database('unauthorized', ['未授权'], { approved: false }),
    database('COMPANY', ['影子']),
  ] }), platformGuidance: () => 'UNRELATED-ACCOUNT' });
  for (const text of ['#订单', '使用 MySQL 查询', '#未授权', '#停用', '#影子', '#不存在', '#生产 #测试']) {
    const prepared = await f.resolve({ text });
    assert.deepEqual(prepared.servers, []);
    assert.match(prepared.guide, /请先让用户确认/);
    assert.doesNotMatch(prepared.guide, /UNRELATED-ACCOUNT|cannot-show|unauthorized|private-fixture|plugin_mcp_list/);
    if (text === '#订单') {
      assert.match(prepared.guide, /order-prod/);
      assert.match(prepared.guide, /order-test/);
      assert.match(prepared.guide, /完整连接名称.*#业务 #生产.*连接器管理/);
    }
  }
  assert.deepEqual(f.requests, []); assert.deepEqual(f.files(), []);
});
test('a selected ID travels with its grant and a changed authorization never reaches the model', async t => {
  for (const mode of ['success', 'legacy', 'wrong-receipt', 'wrong-kind', 'replaced', 'revoked', 'tagged-elsewhere', 'new-collision']) {
    const db = database('order-db', ['订单', '生产'], { id: 'specific-id' });
    const personal = [db], binding = { id: db.id, name: db.name, kind: 'personal' };
    let request;
    const f = fixture(t, {
      catalog: async () => ({ company: [], personal: structuredClone(personal) }),
      request: async (_identity, body) => {
        request = body;
        if (mode === 'replaced') db.id = 'replacement';
        if (mode === 'revoked') db.enabled = false;
        if (mode === 'tagged-elsewhere') db.tags = ['测试'];
        if (mode === 'new-collision') personal.push(database('second-db', ['订单', '生产']));
        const receipt = mode === 'success' ? binding : mode === 'wrong-receipt' ? { ...binding, id: 'wrong' } :
          mode === 'wrong-kind' ? { ...binding, kind:'company' } : null;
        return { mcpGrant: { ticket: 'private-ticket', servers: [db.name], ...(receipt && { connectorSelection: receipt }) } };
      },
    });
    const grant = await f.resolve({ text: '查 #订单 #生产' });
    assert.deepEqual(request.connectorSelection, binding);
    const stable = mode === 'success' || mode === 'legacy';
    assert.deepEqual(grant.servers, stable ? ['order-db'] : []);
    assert.equal(f.files().length, stable ? 1 : 0);
    assert.doesNotMatch(grant.guide, /specific-id|private-ticket|private-fixture-value/);
    grant.cleanup();
  }
});
test('company tags must not redirect to an identically named personal row with the same identifier', async t => {
  const db = database('orders', ['公司账号'], {id:'shared-id'});
  let switched = false;
  const f = fixture(t, {
    catalog: () => switched ? {company:[],personal:[db]} : {company:[db],enabledCompany:[db.name],personal:[]},
    request: async (_identity, body) => {
      assert.equal(body.connectorSelection.kind,'company');
      switched = true;
      return {mcpGrant:{ticket:'fixture', servers:[db.name],connectorSelection:body.connectorSelection}};
    },
  });
  const grant = await f.resolve({text:'查 #公司账号'});
  assert.equal(switched,true);
  assert.deepEqual(grant.servers,[]);
  assert.deepEqual(f.files(),[]);
});
test('issue numbers do not redirect GitHub requests to another account', async t => {
  const accounts = ['工作', '1911'].map((tag, index) =>
    database('github-' + index, [tag], { templateKey: 'connector-github' }));
  const f = fixture(t, { catalog: () => ({ personal: accounts, company: [] }) });
  for (const [text, expected] of [
    ['用 GitHub 查看 PR #1911', []],
    ['用 GitHub 查看 PR #1908、#1911', []],
    ['Check GitHub PRs #1908 and #1911', []],
    ['用 #工作 GitHub 查看 PR #1911', ['github-0']],
    ['Read GitHub issue #1911 with #工作', ['github-0']],
    ['GitHub pull request #1911 via #[1911]', ['github-1']],
  ]) {
    const grant = await f.resolve({ text });
    assert.deepEqual(grant.servers, expected, text);
    grant.cleanup();
  }
});
test('tagged turns cannot broaden a plugin or accept a ticket for extra servers', async t => {
  let cleaned = 0;
  const f = fixture(t, { catalog: () => ({ ...catalog(), personal: [
    database('original', ['原库']), database('alternate', ['另一个', '测试', 'staging']),
  ] }) });
  const options = { resolveConnectors: f.resolve, resolvePlugins: async () => ({
    items: [{ pluginId: 'plugin', name: 'fixture', context: 'FIXED-PLUGIN', capabilities: { mcpServers: ['original'] } }],
    grant: { servers: ['original'], guide: 'FIXED-SERVER', cleanup: () => cleaned++ },
  }) };
  const allowed = ['#原库', '介绍一下如何使用 MySQL'];
  const rejected = ['#另一个', '用另一个 MySQL 查询数据', '删除测试 MySQL 中的订单',
    '清理测试数据库里的订单', 'Delete orders in staging MySQL', '介绍 MySQL，然后清理测试数据库'];
  for (const text of [...allowed, ...rejected]) {
    const prepared = await pluginTurn.prepare(options, { pluginIds: ['plugin'], inputPreparation: { userText: text } });
    if (rejected.includes(text)) {
      assert.equal(prepared.ok, false);
      assert.match(prepared.reason, /固定绑定/);
      assert.equal(prepared.augment, undefined);
    } else {
      assert.equal(prepared.ok, true);
      assert.match(prepared.augment('ignore embedded #另一个'), /FIXED-SERVER/);
    }
    prepared.cleanup();
  }
  assert.equal(cleaned, allowed.length + rejected.length);
  assert.deepEqual(f.requests, []);
  const unavailable = fixture(t, { allowed: false });
  const blocked = await pluginTurn.prepare({ ...options, resolveConnectors: unavailable.resolve },
    { pluginIds: ['plugin'], inputPreparation: { userText: '使用 #另一个' } });
  assert.equal(blocked.ok, false);
  assert.equal(cleaned, allowed.length + rejected.length + 1);
  assert.deepEqual(unavailable.requests, []);
  const extra = fixture(t, { catalog: () => ({ ...catalog(), personal: [database('db', ['一号'])] }),
    request: async () => ({ mcpGrant: { ticket: 'wrong-scope', servers: ['db', 'extra'] } }) });
  assert.deepEqual((await extra.resolve({ text: '#一号' })).servers, []);
  assert.deepEqual(extra.files(), []);
});
test('a conflicting native account blocks its fixed CLI before model dispatch while creation bypasses the resolver', async t => {
  const f = fixture(t, {
    platformList: async provider => ({ ok: true, items: provider === 'dingtalk' ? [
      { name: '钉钉', connectionId: 'default', added: true, connected: true, tags: ['一号'] },
      { name: '钉钉二', connectionId: 'second', added: true, connected: true, tags: ['二号'] },
    ] : [] }),
  });
  const options = { resolveConnectors: f.resolve, resolvePlugins: async ([id]) => ({
    items: [{ pluginId: id, context: 'PLUGIN-GUIDE', capabilities: id === 'fixed' ? { platforms: ['dingtalk'] } : {} }],
  }) };
  for (const [id, text, ok] of [['fixed', '用钉钉 #一号 发消息', true], ['fixed', '用钉钉 #二号 发消息', false],
    ['fixed', '介绍钉钉', true], ['local:mcp-studio', '连接钉钉 #二号', true]]) {
    const prepared = await pluginTurn.prepare(options, { pluginIds: [id], inputPreparation: { userText: text } });
    assert.equal(prepared.ok, ok);
    prepared.cleanup();
  }
  assert.equal(f.policies, 3);
  assert.deepEqual(f.requests, []);
});
test('native labels select a specific account without changing defaults or injecting other platform instructions', async t => {
  const calls = [];
  const f = fixture(t, {
    platformList: async (provider, owner) => ({ ok: Boolean(owner), items: [
      { added: true, connected: true, connectionId: 'default', name: provider, tags: ['个人'] },
      { added: true, connected: true, connectionId: 'second', name: provider + '-second', tags: ['团队'] },
      { added: true, connected: false, connectionId: 'stale', name: provider + '-old', tags: ['已停用'] },
    ] }),
    platformGuidance: (owner, selected) => { calls.push(selected); return 'ONE-NATIVE-ACCOUNT'; },
    catalog: () => ({ ...catalog(), personal: [
      { name: 'feishu-1234abcd', enabled: true, approved: true, tags: ['团队'] },
    ] }),
  });
  for (const text of ['钉钉 #团队', '企业微信 #团队'])
    assert.equal((await f.resolve({ text })).guide, 'ONE-NATIVE-ACCOUNT');
  for (const text of ['#团队', '使用钉钉', '钉钉 #已停用']) {
    const result = await f.resolve({ text });
    assert.match(result.guide, /请先让用户确认/);
    assert.deepEqual(result.servers, []);
  }
  assert.deepEqual(f.requests, []);
  const mcp = await f.resolve({ text: '飞书 #团队' });
  assert.deepEqual(mcp.servers, ['feishu-1234abcd']);
  mcp.cleanup();
  assert.deepEqual(calls, [{ dingtalk: 'second', wecom: null }, { dingtalk: null, wecom: 'second' }]);
});
test('a vacant default account cannot displace the only connected account or revive a missing native profile', async t => {
  const calls = [];
  const f = fixture(t, {
    platformList: async () => ({ ok: true, items: [
      { added: false, connected: false, connectionId: 'default' },
      { added: true, connected: true, connectionId: 'second', name: 'account 2', tags: ['团队'] },
    ] }),
    platformGuidance: (owner, selected) => { calls.push(selected); return ''; },
  });
  const result = await f.resolve({ text: '使用企业微信' });
  assert.deepEqual(calls, [{ dingtalk: null, wecom: 'second' }]);
  assert.deepEqual(f.requests, []);
  assert.match(result.guide, /未能确认标签/);
});
test('a changed native selection cannot publish stale CLI instructions', async t => {
  const account = { added: true, connected: true, connectionId: 'second', name: 'team', tags: ['团队'] };
  const f = fixture(t, {
    platformList: async provider => ({ ok: true, items: provider === 'wecom' ? [account] : [] }),
    platformGuidance: () => { account.tags = ['私人']; return 'STALE-NATIVE'; },
  });
  const result = await f.resolve({ text: '企业微信 #团队' });
  assert.doesNotMatch(result.guide, /STALE-NATIVE|plugin_mcp_list/);
  assert.deepEqual(f.requests, []);
});
test('authored context, internal continuations and task material never act as a connector choice', async () => {
  const requests = [];
  const options = { resolveConnectors: async value => { requests.push(value.text); return { guide: 'test' }; } };
  for (const turn of [{ taskId: 'task' }, { internal: true }, { taskId: 'task', inputPreparation: { userText: '#explicit' } }]) {
    const prepared = await pluginTurn.prepare(options, turn, () => false, {}, 'material #private');
    prepared.cleanup();
  }
  assert.deepEqual(requests, ['', '', '#explicit']);
});
test('session selection, readonly and current policy revoke optional access without blocking a chat', async t => {
  for (const extra of [{ allowed: false }, { fetchPolicy: async () => ({ ...policy(), revoked: ['mcp-tools'] }) },
    { fetchPolicy: async () => ({ ...policy(), enabled: [] }) },
    { fetchPolicy: async () => ({ ok: false }) }]) {
    const f = fixture(t, extra), prepared = await f.resolve(chosen);
    assert.deepEqual(prepared.servers, []); assert.equal(f.requests.length, 0); assert.deepEqual(f.files(), []);
    assert.match(prepared.guide, /本轮/);
  }
  const f = fixture(t);
  assert.deepEqual((await f.resolve({ ...chosen, readOnly: true })).servers, []);
  assert.equal(f.policies, 0);
  const explicit = fixture(t, { explicitlySelected: true, fetchPolicy: async () => ({ ...policy(), enabled: [] }) });
  const prepared = await explicit.resolve(chosen); assert.deepEqual(prepared.servers, ['personal']); prepared.cleanup();
});
test('scope change during grant preparation cannot write a ticket for another account', async t => {
  let release;
  const f = fixture(t, { request: () => new Promise(resolve => { release = resolve; }) });
  const pending = f.resolve(chosen);
  while (!release) await pause(1);
  f.changeIdentity(identity('two'));
  release({ mcpGrant: { ticket: 'must-not-write', servers: ['personal'] } });
  const prepared = await pending;
  assert.deepEqual(prepared.servers, []); assert.deepEqual(f.files(), []);
});
test('directory/policy requests run concurrently under one timeout and cancellation stops pending preparation', async t => {
  let catalogStarted = false, policyStarted = false;
  const f = fixture(t, { timeoutMs: 80,
    catalog: async () => { catalogStarted = true; return new Promise(() => {}); },
    fetchPolicy: async () => { policyStarted = true; return new Promise(() => {}); } });
  const start = Date.now(), prepared = await f.resolve(chosen);
  assert.equal(catalogStarted && policyStarted, true); assert.ok(Date.now() - start < 600);
  assert.deepEqual(prepared.servers, []); assert.equal(f.requests.length, 0);
  let cancelled = false;
  const g = fixture(t, { timeoutMs: 3000, catalog: () => new Promise(() => {}) });
  const pending = g.resolve({ ...chosen, cancelled: () => cancelled }); await pause(10);
  cancelled = true; const stoppedAt = Date.now(); await pending;
  assert.ok(Date.now() - stoppedAt < 300); assert.deepEqual(g.files(), []);
});
test('cancelled or late grant response never writes a temporary file', async t => {
  let release, cancelled = false;
  const f = fixture(t, { request: () => new Promise(resolve => { release = resolve; }) });
  const pending = f.resolve({ ...chosen, cancelled: () => cancelled });
  while (!release) await pause(1);
  cancelled = true; await pending;
  release({ mcpGrant: { ticket: 'late-private-ticket', servers: ['personal'] } });
  await pause(20); assert.deepEqual(f.files(), []);
});
test('unrelated turns never grant enabled servers or expose default native CLIs', async t => {
  for (const conversationReads of [undefined, 1]) {
    const nativeCalls = [];
    const f = fixture(t, {
      explicitlySelected: true,
      interact: () => assert.fail('ordinary chat cannot prompt for accounts'),
      catalog: async () => ({ ...catalog(), conversationReads,
        personal: [{ id: 'test', name: 'custom-api', type: 'http', readRevision: 'd'.repeat(64),
          tags: ['工作'], enabled: true, approved: true }] }),
      platformList: async key => ({ ok: true, items: [
        { added: true, connected: true, connectionId: 'default', name: key, tags: ['群组'] },
      ] }),
      platformGuidance: async (_, account) => { nativeCalls.push(account); return 'UNRELATED-CLI'; },
    });
    for (const text of ['', '写一首关于春天的诗', '帮我写工作总结', '想一个群组名称', '用户需要写一份工作总结',
      '用春天写一首工作主题的诗', '如何使用钉钉', '介绍企业微信', '解释 #工作 这个标签', '请润色下面文字\n#工作 项目']) {
      const grant = await f.resolve({ text, submissionId: 'no-target' });
      try {
        assert.deepEqual(grant.servers, [], text);
        assert.equal(grant.guide, '', text);
      } finally { grant.cleanup(); }
    }
    const prepared = await pluginTurn.prepare({ resolveConnectors: f.resolve }, {}, () => false, {}, '你好');
    assert.equal(prepared.augment('你好'), '你好');
    prepared.cleanup();
    assert.deepEqual(f.requests, []);
    const explicit = await f.resolve({ text: '使用 custom-api 查询', submissionId: 'chosen' });
    assert.deepEqual(explicit.servers, ['custom-api']);
    explicit.cleanup();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(nativeCalls, []);
    assert.deepEqual(f.files(), []);
  }
});
test('a named system tool works without an implicit all-server grant', async t => {
  const clock = { id: 'clock', name: 'Local clock', type: 'stdio', templateKey: 'mcp-time',
    enabled: true, approved: true, readRevision: 'd'.repeat(64) };
  const f = fixture(t, {
    catalog: async () => ({ ...catalog(), conversationReads: 1, personal: [clock] }),
    interact: () => assert.fail('the explicitly named system tool is unique'),
  });
  const value = await f.resolve({ text: '使用 mcp-time 查询时间', submissionId: 'clock' });
  try {
    assert.deepEqual(value.servers, ['Local clock']);
    assert.deepEqual(f.requests[0].personalMcpServers, ['Local clock']);
  } finally { value.cleanup(); }
});

test('an interactive choice between custom MCP accounts grants only the picked revision', async t => {
  for (const scenario of ['ok', 'stale', 'cancel']) {
    const personal = ['east', 'west'].map(name => ({ name: 'orders-' + name, id: name, type: 'http',
      approved: true, enabled: true, tags: ['订单'], readRevision: 'd'.repeat(64) }));
    let prompts = 0;
    const f = fixture(t, {
      catalog: () => ({ conversationReads: 1, company: [], personal: structuredClone(personal) }),
      interact: async ({ kind, options }) => {
        prompts++;
        assert.equal(kind, 'select');
        assert.deepEqual(options.map(row => row.name), ['orders-east', 'orders-west']);
        if (scenario === 'cancel') return;
        if (scenario === 'stale') personal[1].readRevision = 'e'.repeat(64);
        return { action: 'select', key: '1' };
      },
    });
    const value = await f.resolve({ text: '查询 #订单 的最近交易', submissionId: 'sample' });
    try {
      assert.equal(prompts, 1);
      assert.deepEqual(value.servers || [], scenario === 'ok' ? ['orders-west'] : []);
      assert.equal(f.requests.length, scenario === 'ok' ? 1 : 0);
      if (scenario === 'ok') assert.deepEqual(f.requests[0].connectorSelection,
        { id: 'west', name: 'orders-west', kind: 'personal' });
    } finally { value.cleanup(); }
  }
});
test('a failed selected grant does not fall back to a native account', async t => {
  let nativeCalls = 0;
  const f = fixture(t, { request: async () => { throw Error('private diagnostic'); },
    platformGuidance: async () => { nativeCalls++; return 'UNRELATED-CLI'; } });
  const value = await f.resolve(chosen);
  assert.match(value.guide, /未能确认/);
  assert.doesNotMatch(value.guide, /UNRELATED-CLI|private diagnostic/);
  assert.equal(nativeCalls, 0);
  assert.deepEqual(f.files(), []);
});
test('large directories only grant the selected connection and never batch the first twenty', async t => {
  const f = fixture(t, { catalog: async () => ({ company: [], enabledCompany: [],
    personal: Array.from({ length: 50 }, (_, i) => ({ name: 'connector-' + i, enabled: true, approved: true })) }) });
  const none = await f.resolve({ text: '查询天气' });
  assert.deepEqual(none.servers, []);
  assert.deepEqual(f.requests, []);
  const value = await f.resolve({ text: '使用 connector-49 检索' });
  assert.deepEqual(value.servers, ['connector-49']);
  assert.deepEqual(f.requests[0].personalMcpServers, ['connector-49']);
  assert.doesNotMatch(value.guide, /connector-20|20 个连接器/);
  value.cleanup();
});
test('connector context is invisible in history and works without inventing a plugin badge', async () => {
  const options = { resolveConnectors: async () => ({ guide: 'INTERNAL-CONNECTOR-GUIDE', cleanup() {} }) };
  const prepared = await pluginTurn.prepare(options, {});
  assert.deepEqual(prepared.plugins, []); assert.deepEqual(prepared.badges, []);
  const prompt = prepared.augment('ordinary visible text');
  assert.match(prompt, /INTERNAL-CONNECTOR-GUIDE/);
  assert.deepEqual(context.parse(prompt), { text: 'ordinary visible text', plugins: [] });
  assert.equal(hidden.strip(hidden.augment('literal ' + hidden.START, 'guide')), 'literal [conversation-connectors]');
  prepared.cleanup();
});
test('explicit plugin failure stays fail-closed; optional failure cannot reject a valid plugin', async () => {
  let called = 0, cleaned = 0;
  const resolveConnectors = async () => { called++; throw Error('secret directory diagnostics'); };
  const invalid = await pluginTurn.prepare({ resolveConnectors, resolvePlugins: async () => { throw Error('revoked'); } }, { pluginIds: ['plugin'] });
  assert.equal(invalid.ok, false); assert.equal(invalid.failureKind, 'plugin-grant'); assert.equal(called, 0);
  const valid = await pluginTurn.prepare({ resolveConnectors, resolvePlugins: async () => ({
    items: [{ pluginId: 'plugin', name: 'fixture', context: 'DECLARED-PLUGIN' }],
    grant: { cleanup() { cleaned++; } } }) }, { pluginIds: ['plugin'] });
  assert.equal(valid.ok, true); assert.match(valid.augment('hello'), /DECLARED-PLUGIN/);
  assert.doesNotMatch(valid.augment('hello'), /secret directory/);
  valid.cleanup(); assert.equal(cleaned, 1);
});

test('an app conversation-only projection never looks for replacement connectors in shared runtime preparation', async () => {
  let optional=0,received;
  const prepared=await pluginTurn.prepare({
    resolvePlugins:async(_ids,_project,turnContext)=>{
      received=turnContext;
      return {items:[{pluginId:'owned-app',name:'App',context:'APP-CONTEXT',capabilities:{mcpServers:[]}}],
        applicationUnavailable:true,applicationGuide:'本轮仅作文字沟通',grant:null};
    },
    resolveConnectors:async()=>{optional++;throw Error('must not seek another connection');},
  }, {pluginIds:['owned-app']}, ()=>false, {allowUnavailableApp:true});
  assert.equal(received.allowUnavailableApp,true);
  assert.equal(prepared.ok,true);
  assert.match(prepared.augment('不看截图'),/本轮仅作文字沟通/);
  assert.equal(optional,0);
  prepared.cleanup();
});

test('turn limitations share hidden connector context without losing the existing grant guide or leaking into message text', async () => {
  for(const options of [{},{resolveConnectors:async()=>({guide:'EXISTING-GUIDE'})},
    {resolveConnectors:async()=>{throw Error('offline');}}]) {
    const prepared=await require('../main/pi-session/connector-turn.cjs').prepare(options);
    const prompt=prepared.augment('用户原文','历史图片不可见');
    assert.match(prompt,/历史图片不可见/);
    if(options.resolveConnectors) assert.match(prompt,/EXISTING-GUIDE|暂时无法确认/);
    assert.equal(context.parse(prompt).text,'用户原文');
    prepared.cleanup();
  }
});
test('production request path reads only metadata and obtains one device-scoped short-lived grant', async t => {
  const calls = [];
  const f = fixture(t, { fetchPolicy: undefined, catalog: undefined, request: undefined,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.redirect, 'error');
      const body = url.endsWith('/skills') ? policy() : url.endsWith('/mcp-servers?conversation=true') ? catalog()
        : { ok: true, mcpGrant: { ticket: 'http-fixture-ticket', servers: ['personal'] } };
      return { ok: true, status: 200, json: async () => body };
    } });
  const result = await f.resolve(chosen);
  assert.deepEqual(result.servers, ['personal']); assert.equal(calls.length, 4);
  assert.ok(calls.every(call => !call.url.endsWith('/mcp')));
  assert.ok(calls.every(call => call.init.headers.Authorization.startsWith('Device ')));
  result.cleanup();
});

test('guidance examples roundtrip JSON through the actual guarded Bash without interpolating registry names', async t => {
  const sdk = await import('../node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork connector quoting '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridge = path.join(root, 'mcp.mjs'), config = path.join(root, 'fixture config.json');
  fs.writeFileSync(bridge, 'const args=process.argv.slice(2);console.log(JSON.stringify({tool:args[4],params:JSON.parse(args[5])}));');
  const maliciousName = 'registry-%PATH%-&-quote"-$(' + 'touch unexpected)';
  const guard = require('../main/pi-session/tool-guard').createGuardedBash(sdk, root, {});
  // Use the same fixed safe example for POSIX and Windows Git Bash without reading credential files.
  for (const platform of ['win32', 'linux']) {
    const guide = connectors.guidance(config, bridge, [maliciousName], platform);
    assert.match(guide, /JSON 是工具名后面的最后一个位置参数/);
    assert.match(guide, /不支持 --json 或 --args/);
    const commands = guide.split('\n').filter(line => line.startsWith('node ') && line.includes(' call '));
    assert.equal(commands.length, 2);
    for (let index = 0; index < commands.length; index++) {
      assert.ok(!commands[index].includes(maliciousName));
      assert.ok(!commands[index].includes('%PATH%'));
      assert.doesNotMatch(commands[index], /--json|--args/);
      const result = await guard.execute('quote-fixture', { command: commands[index], timeout: 10 });
      const value = JSON.parse(result.content.find(item => item.type === 'text').text.trim());
      assert.equal(value.tool, index ? 'plugin_mcp_call' : 'plugin_mcp_list');
      assert.equal(value.params.server, 'CONNECTOR_NAME');
      if (index) assert.deepEqual(value.params, { server: 'CONNECTOR_NAME', tool: 'TOOL_FROM_LIST', arguments: {} });
    }
  }
  assert.equal(fs.existsSync(path.join(root, 'unexpected')), false);
});
