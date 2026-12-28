'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { resolver } = require('../main/conversation-connectors.cjs');

const account = (name, tag, provider = 'gmail') => ({
  name, id: 'account-' + name, tags: [tag], enabled: true, approved: true,
  readRevision: 'a'.repeat(64), readAvailable: Boolean(provider),
  ...(provider ? { templateKey: 'connector-' + provider, type: 'stdio',
    command: 'soduwork-connector', args: [provider] } : { type: 'http' }),
});
const mailboxes = () => [account('inbox-east', '华东'), account('inbox-west', '西部')]
  .map(row => ({ ...row, writeTool: 'send_message' }));
const privateData = /private-ticket|account-inbox|private-lifecycle|private-profile|private-query/;

function fixture(t, personal, native = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-follow-up-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = identity(), requests = [], probes = [], prompts = [], platforms = [];
  const directory = { conversationReads: 1, personal, company: [], enabledCompany: [] };
  let turn = 0;
  // Reopen the chat between turns. Only its stable identity survives cleanup.
  async function send(text, session = 'original') {
    const resolve = resolver({
      app: { getPath: () => root }, identity: owner, identityOf: async () => owner,
      ref: 'window-' + ++turn, sessionId: () => session, allowed: true, bridgePath: () => '/fixture/mcp.mjs',
      fetchPolicy: async () => ({ ok: true, skills: [{ name: 'mcp-tools' }], enabled: ['mcp-tools'] }),
      catalog: async () => structuredClone(directory),
      platformList: async key => ({ ok: true, items: structuredClone(native[key] || []) }),
      platformGuidance: async (_, selected) => {
        platforms.push(selected);
        return selected ? 'selected-cli-' + turn : 'default-cli';
      },
      interact: async question => { prompts.push(question.kind); return { action: 'cancel' }; },
      probe: async (_, _fetch, _signal, row) => { probes.push(row.name); return 'verified'; },
      request: async (_, body) => {
        requests.push(body);
        return { mcpGrant: { ticket: 'private-ticket-' + turn,
          servers: body.personalMcpServers, connectorSelection: body.connectorSelection } };
      },
    });
    const grant = await resolve({ text, submissionId: 'message-' + turn });
    try {
      if (grant.servers.length || grant.guide?.includes('selected-cli-'))
        assert.equal(require('../main/conversation/connector-intent.cjs').requested(text), true, text);
      assert.doesNotMatch(grant.guide || '', privateData);
      return { servers: grant.servers, guide: grant.guide || '' };
    } finally { grant.cleanup(); }
  }
  function checkPrivacy() {
    for (const file of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const data = file.name + fs.readFileSync(path.join(file.parentPath, file.name), 'utf8');
      assert.doesNotMatch(data, privateData);
      assert.doesNotMatch(data, /inbox-east|inbox-west|华东|西部|团队|第二封邮件/);
    }
  }
  return { send, requests, probes, prompts, platforms, checkPrivacy, directory };
}

test('Gmail result and page follow-ups request fresh reads of the selected mailbox until an explicit switch', async t => {
  const [east, west] = mailboxes();
  const f = fixture(t, [east, west]);
  for (const [text, target] of [['查 Gmail #西部 的邮件 private-query', west], ['打开第二封邮件', west],
    ['查看下一页', west], ['用 inbox-east 查看第二封邮件', east], ['打开第二封邮件', east],
    ['查 Gmail #西部 的邮件', west], ['Show the next page', west]]) {
    const count = f.requests.length;
    const grant = await f.send(text);
    assert.deepEqual(grant.servers, [target.name], text);
    assert.equal(f.requests.length, count + 1);
    assert.deepEqual(f.requests.at(-1).connectorSelection, {
      id: target.id, name: target.name, kind: 'personal', mode: 'read', revision: target.readRevision,
    });
  }
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.platforms, []);
  await f.send('请用 inbox-east 回复这封邮件');
  assert.equal(f.requests.at(-1).connectorSelection.id, east.id);
  assert.equal(f.requests.at(-1).connectorSelection.mode, 'confirm');
  // The mock Hub did not authorize the write. Keep the last successful selection.
  assert.deepEqual((await f.send('打开上一封邮件')).servers, [west.name]);
  f.checkPrivacy();
});

test('an explicit selection takes precedence over a matching prior mailbox on reads and replies', async t => {
  const [east, west] = mailboxes();
  const f = fixture(t, [east, west]);
  assert.deepEqual((await f.send('查 Gmail #华东 的邮件')).servers, [east.name]);
  await f.send('请选 inbox-west 回复这封邮件');
  assert.equal(f.requests.at(-1).connectorSelection.id, west.id);
  assert.equal(f.requests.at(-1).connectorSelection.mode, 'confirm');
  assert.deepEqual((await f.send('选 inbox-west 查看第二封邮件')).servers, [west.name]);
  assert.deepEqual((await f.send('切换到 inbox-east，查看第二封邮件')).servers, [east.name]);
  assert.deepEqual((await f.send('打开第二封')).servers, [east.name]);
});

test('a named managed service can still be selected explicitly without a built-in alias', async t => {
  const managed = { id: 'managed:inventory', label: '库存台账', environment: 'test', actor: 'user' };
  const f = fixture(t, [{ ...account('inventory-east', '华东', ''), templateKey: managed.id, readAvailable: true,
    approvedTarget: 'https://inventory.example.invalid/mcp', oauth: { provider: managed.id, connectionId: 'existing' } }]);
  f.directory.managedBindings = [managed];
  for (const text of ['使用库存台账查询订单', 'Use inventory-east to read orders', '#华东 查询订单'])
    assert.deepEqual((await f.send(text)).servers, ['inventory-east'], text);
  assert.equal(f.requests.length, 3);
});

test('authoring a package cannot choose or reuse a mailbox for its described capability', async t => {
  const f = fixture(t, mailboxes());
  await f.send('创建一个统计邮件的即用');
  assert.deepEqual(f.prompts, []);
  assert.deepEqual((await f.send('查 Gmail #华东 的邮件')).servers, ['inbox-east']);
  for (const text of ['创建即用：按日期显示 Gmail 邮件', '把刚才的邮件整理流程做成插件', '创建一个查询 #西部 邮件的技能',
    '打开邮件插件', '打开 Gmail 即用', '打开邮箱设置']) {
    const grant = await f.send(text);
    assert.deepEqual(grant.servers, [], text);
    assert.equal(grant.guide, '', text);
  }
  assert.deepEqual(f.prompts, []);
  assert.equal(f.requests.length, 1);
  assert.deepEqual((await f.send('打开第二封邮件')).servers, ['inbox-east']);
});

test('a standalone ordinal in an editing request does not target the previous mailbox', async t => {
  const f = fixture(t, mailboxes());
  assert.deepEqual((await f.send('查 Gmail #华东 的邮件')).servers, ['inbox-east']);
  for (const text of ['把第一条建议改成中文', '查看第一个城市的旅游攻略', '帮我修改第三段文字']) {
    const grant = await f.send(text);
    assert.equal(grant.guide, '', text);
    assert.deepEqual(grant.servers, []);
  }
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.platforms, []);
});

test('a provider switch rechecks Drive on every follow-up and never carries the selection into another chat', async t => {
  const drive = account('documents', '设计', 'google-drive');
  const f = fixture(t, [...mailboxes(), drive]);
  assert.deepEqual((await f.send('查 Gmail #华东 邮件')).servers, ['inbox-east']);
  for (const text of ['查 Google Drive #设计 的文件', '打开第二个文件', '查看下一页'])
    assert.deepEqual((await f.send(text)).servers, [drive.name], text);
  assert.deepEqual((await f.send('查看下一页', 'unrelated')).servers, []);
  for (const text of ['确认', '1', '继续', '明天天气怎么样', '如何查看下一页', '示例\n打开第二个文件'])
    assert.deepEqual((await f.send(text)).servers, [], text);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.probes, [drive.name, drive.name, drive.name]);
});

test('a stale selection cannot silently fall through to another mailbox or a default CLI', async t => {
  for (const change of ['revision', 'disabled', 'removed']) {
    const rows = mailboxes(), f = fixture(t, rows);
    assert.deepEqual((await f.send('查 Gmail #华东 邮件')).servers, ['inbox-east']);
    if (change === 'revision') rows[0].readRevision = 'b'.repeat(64);
    if (change === 'disabled') rows[0].enabled = false;
    if (change === 'removed') rows.shift();
    for (const text of ['查看第二封邮件', '查看下一页']) {
      const grant = await f.send(text);
      assert.deepEqual(grant.servers, [], change);
      assert.doesNotMatch(grant.guide, /default-cli/);
    }
    assert.equal(f.requests.length, 1);
    assert.deepEqual((await f.send('查 Gmail #西部 邮件')).servers, ['inbox-west']);
  }
});

test('a table request cannot turn into a mail action or be hijacked by an incidental tag', async t => {
  const db = { ...account('database', '仓库', 'mysql'), writeTool: 'database_change' };
  const f = fixture(t, [db, ...mailboxes(), account('unrelated-api', '数据', '')]);
  assert.deepEqual((await f.send('查 Gmail #西部 邮件')).servers, ['inbox-west']);
  assert.deepEqual((await f.send('删除 sample_orders 表第一条记录')).servers, []);
  assert.deepEqual(f.prompts, ['select']);
  assert.deepEqual((await f.send('用 MySQL #仓库 查询所有表')).servers, [db.name]);
  assert.deepEqual((await f.send('重新获取第一条数据')).servers, [db.name]);
  await f.send('将这条数据删除状态恢复');
  assert.equal(f.requests.at(-1).connectorSelection.mode, 'confirm');
  assert.deepEqual(f.requests.map(call => call.personalMcpServers), [['inbox-west'], [db.name], [db.name], [db.name]]);
});

test('a tagged personal HTTP connector stays isolated from other enabled servers on a follow-up', async t => {
  const chosen = account('orders-api', '订单', '');
  const f = fixture(t, [account('unrelated-api', '其他', ''), chosen]);
  for (const text of ['查询 #订单 的订单列表', '查看下一页']) {
    const grant = await f.send(text);
    assert.deepEqual(grant.servers, [chosen.name], text);
    assert.doesNotMatch(grant.guide, /unrelated-api|default-cli/);
    assert.deepEqual(f.requests.at(-1).connectorSelection, { id: chosen.id, name: chosen.name, kind: 'personal' });
  }
  chosen.approved = false;
  assert.deepEqual((await f.send('查看下一页')).servers, []);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.platforms, []);
});

test('a managed service revalidates the original binding and keeps follow-ups read-only', async t => {
  const binding = { id: 'managed:inventory', label: '库存服务', environment: 'test', actor: 'user' };
  const inventory = { ...account('inventory-east', '华东', ''), readAvailable: true, templateKey: binding.id,
    oauth: { provider: binding.id, connectionId: 'private-profile' } };
  const f = fixture(t, [inventory, account('unrelated-api', '订单', '')]);
  f.directory.managedBindings = [binding];
  for (const text of ['查询库存服务的订单', '查看第二条订单']) {
    assert.deepEqual((await f.send(text)).servers, [inventory.name], text);
    assert.equal(f.requests.at(-1).connectorSelection.mode, 'read');
  }
  assert.deepEqual((await f.send('删除这条订单')).servers, []);
  f.directory.managedBindings = [];
  assert.deepEqual((await f.send('查看下一页')).servers, []);
  assert.deepEqual(f.probes, [inventory.name, inventory.name]);
  assert.equal(f.requests.length, 2);
});

test('WeCom follows the tagged profile and rejects a replacement reusing the same connection ID', async t => {
  const other = { added: true, connected: true, name: 'default', connectionId: 'default',
    tags: ['私人'], removalToken: 'private-lifecycle-default' };
  const team = { ...other, name: 'team', connectionId: 'private-profile',
    tags: ['团队'], removalToken: 'private-lifecycle-first' };
  const f = fixture(t, mailboxes(), { wecom: [other, team] });
  for (const text of ['使用企业微信 #团队 查询群消息', '打开第二条消息', '查看下一页']) {
    const grant = await f.send(text);
    assert.deepEqual(grant.servers, []);
    assert.match(grant.guide, /selected-cli-/, text);
    assert.deepEqual(f.platforms.at(-1), { wecom: team.connectionId, dingtalk: null });
  }
  team.removalToken = 'private-lifecycle-replacement';
  const stale = await f.send('查看下一页');
  assert.doesNotMatch(stale.guide, /selected-cli|default-cli/);
  assert.equal(f.platforms.length, 3);
  assert.deepEqual(f.requests, []);
  f.checkPrivacy();
});

test('naming DingTalk selects its sole default profile without exposing other default accounts', async t => {
  const profile = { added: true, connected: true, connectionId: 'default', tags: [] };
  const f = fixture(t, [account('unrelated-api', '其他', '')], {
    dingtalk: [{ ...profile, name: '钉钉', removalToken: 'private-lifecycle-ding' }],
    wecom: [{ ...profile, name: '企业微信', removalToken: 'private-lifecycle-wecom' }],
  });
  for (const text of ['查钉钉最近的消息', '查看下一页']) {
    assert.match((await f.send(text)).guide, /selected-cli-/, text);
    assert.deepEqual(f.platforms.at(-1), { dingtalk: 'default', wecom: null });
  }
  assert.deepEqual(f.requests, []);
});
