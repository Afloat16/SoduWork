'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const studio = require('../main/conversation/connector-draft.cjs');
const products = require('../../skills/mcp-studio/references/connectors.json');

const catalog = products.map(row => ({
  key: 'connector-' + row.id, name: row.name, configurable: true, connectionFields: row.fields, tools: row.tools,
  template: { type: 'stdio', command: 'soduwork-connector', args: [row.id] }, officialDocs: row.officialDocs,
}));
function buildDraft(row) {
  const checked = studio.prepare(Buffer.from(JSON.stringify({ mcpServers: { Orders: { enabled: false, ...row } } })));
  return { ok: true, name: checked.summary.name, text: checked.text };
}
function fixture() {
  const calls = [], connections = { personal: [], company: [], enabledCompany: [] };
  const state = { owner: 'alice', current: true, valid: true };
  const window = { crypto: webcrypto, soduWorkAPI: { openExternal: async url => { calls.push(['open', url]); } } };
  const sandbox = { window, URL, TextEncoder, setTimeout };
  for (const name of ['../../core/creation-credentials.js', '../../core/connector-brand.js', '../../core/connector-tags.js',
    'connector-config.js', 'plugin-mcp-gate.js', 'connector-chat-service.js'])
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../components/panels', name), 'utf8'), sandbox);
  const api = {
    taskStorageKey: () => state.owner,
    capabilityCatalog: async () => ({ mcpTemplates: catalog }),
    myMcpServers: async () => connections,
    preflightMyMcpServer: async spec => {
      calls.push(['preflight', spec]);
      return { ok: true, target: spec.approvedTarget };
    },
    probeMyMcpServer: async spec => {
      calls.push(['probe', spec]);
      return { ok: true, connectionState: 'verified', authenticationTested: true, target: spec.approvedTarget };
    },
    saveMyMcpServer: async (spec, original) => {
      calls.push(['save', spec, original]);
      return { ok: true, personal: [{ id: spec.id, name: spec.name, enabled: spec.enabled }] };
    },
    connectorOAuthProviders: async () => ({ providers: [
      { id: 'google-drive', tokenField: 'GOOGLE_ACCESS_TOKEN', available: true, label: 'Google Drive',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'] },
      { id: 'api', available: true, redirectUri: 'https://hub.invalid/callback' },
    ] }),
    startConnectorOAuth: async (provider, id, spec) => {
      calls.push(['start', provider, id, spec]);
      return { attemptId: 'attempt', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture&scope=https://www.googleapis.com/auth/drive.readonly' };
    },
    connectorOAuthStatus: async () => ({ state: 'connected', oauth: { provider: 'google-drive', connectionId: 'binding' } }),
    cancelConnectorOAuth: async id => { calls.push(['cancel', id]); },
  };
  return { window, state, calls, api, connections, errorMessage: window.SoduWorkConnectorChatService.errorMessage, prepare: (templateKey, extras = {}) => window.SoduWorkConnectorChatService.prepare({
    api, templateKey, isCurrent: () => state.current, verifyDraft: async () => state.valid ? extras.draft : null, ...extras,
  }) };
}

test('every bundled template offers a distinct second connection without editing or enabling the first one', async () => {
  for (const product of products) {
    const f = fixture(), key = 'connector-' + product.id;
    const first = await f.prepare(key);
    f.connections.personal.push({ name: first.name, id: 'original', enabled: false, templateKey: key, tags: ['公司'] });
    const second = await f.prepare(key);
    assert.notEqual(second.name.toLowerCase(), first.name.toLowerCase(), key);
    assert.equal(f.calls.length, 0, key);
    assert.equal(f.connections.personal[0].enabled, false);
    assert.deepEqual(f.connections.personal[0].tags, ['公司']);
  }
});

test('the six fixed Hub tools support another tagged instance without supplying a local command', async () => {
  const builtins = ['filesystem', 'git', 'fetch', 'time', 'memory', 'sequential-thinking'];
  for (const item of builtins) {
    const f = fixture(), key = 'mcp-' + item;
    f.api.capabilityCatalog = async () => ({mcpTemplates:[{
      key, name:item, template:{type:'stdio',command:'configured-by-hub',args:['fixture']}, permissions:['read'],
    }]});
    f.connections.personal.push({name:item, id:'old', templateKey:key, type:'stdio', enabled:true, tags:['first']});
    const plan = await f.prepare(key);
    assert.equal(plan.name,item+' (2)');
    assert.equal(plan.system,true);
    assert.equal(plan.existing.length,1);
    assert.deepEqual(Array.from(plan.permissions),['read']);
    await plan.probe();
    await plan.save({},['second']);
    const spec = f.calls.at(-1)[1];
    assert.equal(spec.command,'');
    assert.equal(spec.approvedTarget,key);
    assert.deepEqual(Array.from(spec.tags),['second']);
    assert.notEqual(spec.id,'old');
    assert.equal(f.window.SoduWorkConnectorTags.match(key+' #first', f.connections.personal).rows[0].id,'old');
  }
  const f = fixture();
  f.api.capabilityCatalog = async () => ({mcpTemplates:[{key:'mcp-untrusted',template:{type:'stdio',command:'ignored'}}]});
  await assert.rejects(f.prepare('mcp-untrusted'), {code:'invalid'});
});

function guideFixture() {
  const f = fixture();
  let choices, dispose, reply;
  f.window.SoduWorkAPI = f.api;
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../components/panels/connector-chat-guide.js'), 'utf8'), { window:f.window });
  const flow = {
    current:() => true, busy() {}, onDispose(fn) { dispose = fn; },
    ask(title, detail, actions, onText) { choices = actions; reply = onText; },
    finish() { dispose?.(); },
  };
  const chat = f.window.SoduWorkConnectorChat;
  const start = (text, state) => chat.start(flow, chat.request(text, state));
  return { ...f, start, choose: id => choices.find(choice => choice.id === id).run(), reply: value => reply(value) };
}

test('localized Google Drive examples select the same service without turning prose into account tags', () => {
  const { window } = guideFixture();
  const sample = '连接 Google Drive，查找共享给我的文档';
  const messages = [require('../core/locales/en-US-capability-pages'), require('../core/locales/ja-JP-gap-pages'),
    require('../core/locales/ko-KR-gap-pages')];
  for (const text of [sample, ...messages.map(locale => locale[sample]), 'Find documents shared with me on Google Drive',
    'Connect to my Google Drive', 'Connect to our Google Drive']) {
    const request = window.SoduWorkConnectorChat.request(text);
    assert.equal(request?.name, 'google-drive', text);
    assert.equal(request.tags, undefined, text);
  }
});

test('adding an account from a saved HTTP endpoint never copies credentials, tags, or identity', async () => {
  const f = guideFixture();
  const previous = { name:'Orders', id:'previous', type:'http', url:'https://orders.invalid/mcp',
    headers:{ Authorization:'old-sensitive-value' }, tags:['旧账号'], enabled:true, enabledTools:['list_orders'] };
  f.connections.personal.push(previous);
  f.window.soduWorkAPI.connectorSecrets = {
    open:async () => ({ok:true,id:'local'}), read:async () => ({ok:true,values:{Authorization:'new-value'}}),
  };
  await f.start('为当前连接添加另一个账号 #华东 #库存', {assetId:'previous',operation:'create'});
  for (const id of ['read','file','ready','probe','save']) await f.choose(id);
  const requests = f.calls.map(([op,spec])=>[op,spec.name]);
  assert.deepEqual(requests,[['preflight','Orders (2)'],['probe','Orders (2)'],['save','Orders (2)']]);
  const saved = f.calls.at(-1)[1];
  assert.notEqual(saved.id,'previous');
  assert.deepEqual(Array.from(saved.tags),['华东','库存']);
  assert.deepEqual(Array.from(saved.enabledTools),['list_orders']);
  assert.equal(saved.headers.Authorization,'new-value');
  assert.doesNotMatch(JSON.stringify(f.calls), /old-sensitive-value|旧账号/);
  assert.equal(f.calls[0][1].tags,undefined);
});

test('new native accounts and edits in chat select only the returned account ID for each platform', async () => {
  for (const [service,provider] of [['飞书','feishu'],['企业微信','wecom'],['钉钉','dingtalk']]) {
    const f = guideFixture(), opened = [], created = [];
    const existing = {provider,added:true,connectionId:'default',tags:['个人'],draft:true,draftToken:'earlier'};
    f.window.soduWorkAPI.platformConnections = {
      list: async () => ({ok:true,items:[existing]}),
      create: async (key,options) => {
        created.push([key,...options.tags]);
        return {ok:true,provider,connectionId:'second',tags:options.tags,draft:true,draftToken:'new'};
      },
    };
    f.window.SoduWorkCapabilities = {openPlatform:(key,row)=>
      opened.push([key,row.connectionId,row.createdHere === true,row.draftToken])};
    f.window.SoduWorkPlatformChat = {start:(flow,key,id,createdHere,token)=>opened.push([key,id,createdHere,token])};
    await f.start('再连接一个工作'+service+'账号');
    await f.choose('tags');
    await f.reply('华东、财务');
    await f.choose('new');
    assert.deepEqual(created,[[provider,'华东','财务']]);
    assert.deepEqual(opened,[[provider,'second',true,'new']]);
    assert.deepEqual(existing.tags,['个人']);
    await f.start('连接'+service);
    await f.choose('reuse-0');
    assert.deepEqual(opened.at(-1),[provider,'default',false,'earlier']);
    assert.equal(created.length,1);
    await f.start('连接个人'+service);
    await f.choose('new');
    assert.equal(created.length,1);
    await f.reply('个人, 项目 A');
    assert.deepEqual(created.at(-1),[provider,'个人','项目 A']);
  }
});

test('Gmail asks for a secure token, validates read scope and requires a separate confirmed save of the same values', async () => {
  const f = fixture(), session = await f.prepare('connector-gmail');
  assert.equal(session.oauth, null);
  assert.equal(session.canAllowWrites, true);
  assert.match(session.officialDocs[0], /^https:\/\/developers\.google\.com\//);
  assert.equal(session.fields.length, 1);
  assert.equal(session.fields[0].key, 'GOOGLE_ACCESS_TOKEN');
  assert.equal(session.fields[0].secret, true);
  assert.equal(session.fields[0].required, true);
  assert.deepEqual(Array.from(session.tools, row => row.name), ['list_labels', 'list_messages', 'get_message']);
  assert.deepEqual(Array.from(session.writeTools, row => row.name), ['send_message']);
  const values = { GOOGLE_ACCESS_TOKEN: 'isolated-fixture' };
  await assert.rejects(session.save(values), { code: 'changed' });
  await assert.rejects(session.probe({}), { code: 'credentials', field: 'GOOGLE_ACCESS_TOKEN' });
  await assert.rejects(session.probe({ ...values, ALLOW_WRITES: 'true' }), { code: 'fields' });
  await assert.rejects(session.probe({ ...values, PATH: 'untrusted' }), { code: 'fields' });
  assert.equal(f.calls.length, 0);
  const report = await session.probe(values);
  assert.equal(report.authenticationTested, true);
  assert.deepEqual(f.calls.map(call => call[0]), ['preflight', 'probe']);
  const spec = f.calls[0][1];
  assert.equal(spec.templateKey, 'connector-gmail');
  assert.equal(spec.approvedTarget, 'connector-gmail');
  assert.equal(spec.env.ALLOW_WRITES, 'false');
  assert.equal(spec.enabledTools.includes('send_message'), false);
  await assert.rejects(session.save({ GOOGLE_ACCESS_TOKEN: 'other-value' }), { code: 'changed' });
  const saved = await session.save(values);
  assert.equal(saved.enabled, true);
  assert.equal(saved.id, spec.id);
  assert.equal(f.calls[2][2], null);
  assert.equal(f.calls[2][1].id, spec.id);
  assert.doesNotMatch(JSON.stringify([report, saved, session]), /isolated-fixture/);
  await assert.rejects(session.save(values), { code: 'stale' });
});

test('only explicit write consent grants a write tool and it cannot widen the authored tool list', async () => {
  const f = fixture();
  const writable = await f.prepare('connector-gmail', { allowWrites: true });
  await writable.probe({ GOOGLE_ACCESS_TOKEN: 'temporary' });
  assert.ok(f.calls.at(-1)[1].enabledTools.includes('send_message'));
  assert.equal(f.calls.at(-1)[1].env.ALLOW_WRITES, 'true');
  const draft = buildDraft({ command: 'soduwork-connector', args: ['gmail'], enabledTools: ['list_labels'] });
  const restricted = await f.prepare(undefined, { draft, allowWrites: true });
  assert.equal(restricted.allowWrites, false);
  assert.equal(restricted.canAllowWrites, false);
  assert.deepEqual(Array.from(restricted.tools, row => row.name), ['list_labels']);
  await assert.rejects(f.prepare('connector-google-drive', { draft }), { code: 'invalid' });
  const mysql = await f.prepare('connector-mysql', { allowWrites: true });
  assert.equal(mysql.fields.find(field => field.key === 'MYSQL_INSERT_TABLES').required, true);
  assert.equal(mysql.fields.find(field => field.key === 'MYSQL_PORT').default, '3306');
  await assert.rejects(mysql.probe({ MYSQL_HOST: 'localhost', MYSQL_PORT: '99999' }), { field: 'MYSQL_PORT' });
});

test('existing connections are selected by target and scope, never overwritten or silently enabled', async () => {
  const f = fixture();
  const row = { name: 'Gmail', templateKey: 'connector-gmail', enabled: true, id: 'personal', env: { ALLOW_WRITES: 'false' } };
  f.connections.personal.push(row, { ...row, id: 'other', name: 'Other account', env: { ALLOW_WRITES: 'true' } });
  f.connections.company.push({ ...row, name: 'Gmail (2)', id: 'company' });
  const session = await f.prepare('connector-gmail');
  assert.equal(session.name, 'Gmail (3)');
  assert.deepEqual(Array.from(session.existing, item => item.id), ['personal']);
  row.enabled = false;
  await assert.rejects(session.reuse('personal'), { code: 'stale' });
  f.connections.enabledCompany.push('Gmail (2)');
  const next = await f.prepare('connector-gmail');
  assert.equal((await next.reuse('company')).company, true);
  assert.equal(f.calls.length, 0);
  const values = { GOOGLE_ACCESS_TOKEN: 'temporary' };
  await session.probe(values);
  f.connections.personal.push({ ...row, name: 'gmail (3)', id: 'newer' });
  await assert.rejects(session.save(values), { code: 'duplicate' });
  assert.equal(f.calls.some(call => call[0] === 'save'), false);
});

test('stale receipts, cancelled prompts and auth failures cannot save or expose credentials', async () => {
  for (const failure of ['cancel', 'draft', 'owner', 'current', 'offline', 'secret']) {
    const f = fixture();
    const draft = buildDraft({ url: 'https://orders.invalid/mcp', headers: { Authorization: '' } });
    const session = await f.prepare(undefined, { draft });
    assert.equal(session.fields[0].secret, true);
    assert.equal(session.unknownScope, true);
    const values = { Authorization: 'isolated-fixture' };
    f.api.probeMyMcpServer = async () => {
      if (failure === 'cancel') await session.cancel();
      if (failure === 'owner') f.state.owner = 'changed';
      if (failure === 'current') f.state.current = false;
      if (failure === 'draft') f.state.valid = false;
      if (failure === 'offline') return { ok: false, connectionState: 'offline' };
      if (failure === 'secret') throw Error(values.Authorization);
      return { ok: true };
    };
    await assert.rejects(session.probe(values), error => !error.message.includes(values.Authorization));
    await assert.rejects(session.save(values));
    assert.equal(f.calls.some(call => call[0] === 'save'), false);
  }
});

test('OAuth starts only on demand, binds the correct provider to the tested ID and cancels abandoned attempts', async () => {
  const f = fixture(), session = await f.prepare('connector-google-drive');
  assert.equal(session.oauth.tokenField, 'GOOGLE_ACCESS_TOKEN');
  assert.equal(f.calls.length, 0);
  await session.authorize();
  assert.equal(f.calls[0][0], 'start');
  assert.equal(f.calls[1][0], 'open');
  await session.probe();
  const spec = f.calls.at(-1)[1];
  assert.equal(spec.id, f.calls[0][2]);
  assert.equal(spec.oauth.connectionId, 'binding');
  assert.equal(spec.env.GOOGLE_ACCESS_TOKEN, '');
  await session.cancel();
  assert.equal(f.calls.at(-1)[0], 'cancel');
  await assert.rejects(session.save(), { code: 'stale' });
  for (const bad of ['host', 'provider', 'scope', 'redirect']) {
    const other = fixture();
    if (bad === 'host') other.api.startConnectorOAuth = async () => ({ attemptId: 'bad', authorizationUrl: 'https://wrong.invalid' });
    else if (bad === 'provider')
      other.api.connectorOAuthStatus = async () => ({ state: 'connected', oauth: { provider: 'outlook', connectionId: 'bad' } });
    else other.api.startConnectorOAuth = async () => ({ attemptId: 'bad', authorizationUrl: 'https://accounts.google.com/' +
      (bad === 'scope' ? 'o/oauth2/v2/auth?scope=unexpected' : 'other?scope=https://www.googleapis.com/auth/drive.readonly') });
    const invalid = await other.prepare('connector-google-drive');
    await assert.rejects(invalid.authorize(), { code: 'oauth' });
    if (bad !== 'provider') assert.equal(other.calls.length, 1);
    assert.equal(other.calls.at(-1)[0], 'cancel');
  }
});

test('the reviewed catalog, custom HTTP and API configurations pass actual Hub personal preflight', async () => {
  const f = fixture(), specs = [];
  const draft = buildDraft({ command: 'soduwork-api', args: [], apiDefinition: {
    name: 'Orders', baseUrl: 'https://orders.invalid', endpoints: [{ method: 'GET', path: '/orders', operationId: 'list_orders' }],
    securitySchemes: { account: { type: 'http', scheme: 'bearer' } }, security: [{ account: [] }],
  } });
  const custom = [draft, buildDraft({ url: 'https://orders.invalid/mcp', headers: { Authorization: '' } })];
  const samples = ['fixturevalue', '0'.repeat(36), 'a'.repeat(32), 'A'.repeat(16), 'us-east-1', 'us1',
    'https://example.invalid', 'www.zohoapis.com', 'sample@example.invalid', 'sample@example.gserviceaccount.com',
    '/fixture.db', 'xoxb-' + 'x'.repeat(10), '10000:' + 'x'.repeat(32), '0'.repeat(10)];
  for (const item of [...catalog, ...custom]) {
    const session = item.key ? await f.prepare(item.key) : await f.prepare(null, { draft: item });
    const values = {};
    for (const field of session.fields.filter(field => field.required)) {
      const value = samples.find(sample => !field.pattern || new RegExp(field.pattern).test(sample));
      assert.ok(value, field.key);
      values[field.key] = value;
    }
    await session.probe(values);
    const spec = f.calls.at(-1)[1];
    assert.notEqual(spec.env.ALLOW_WRITES, 'true');
    specs.push(spec);
  }
  const backend = path.resolve(__dirname, '../../hub-backend');
  const python = process.env.SODUWORK_TEST_PYTHON || path.join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const result = spawnSync(python, ['-c', [
    'import json,sys',
    'from app.services import mcp_servers',
    'for spec in json.load(sys.stdin.buffer):',
    ' item=mcp_servers.personal_spec(spec)',
    ' assert item["approvedTarget"]==spec["approvedTarget"] and item["enabled"]',
    ' assert set(item["enabledTools"])==set(spec["enabledTools"])',
  ].join('\n')], { cwd: backend, encoding: 'utf8', input: JSON.stringify(specs), windowsHide: true, timeout: 30000,
    env: { ...process.env, DATABASE_URL: 'sqlite+aiosqlite:///:memory:',
      AUTH_SECRET: 'connector-chat-isolated-fixture-key', ADMIN_PASS: 'connector-chat-isolated-fixture-password' } });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});

test('only service-created errors expose a stable public message and never the source exception', async () => {
  const f = fixture(), session = await f.prepare('connector-gmail');
  const external = Object.assign(Error('provider reply contains private details'), { code: 'credentials' });
  assert.equal(f.errorMessage(external), '');
  assert.equal(f.errorMessage(undefined), '');
  f.api.preflightMyMcpServer = async () => { throw external; };
  await assert.rejects(session.probe({ GOOGLE_ACCESS_TOKEN: 'temporary' }), error => {
    assert.equal(error.code, 'preflight');
    const message = f.errorMessage(error);
    assert.equal(message, error.message);
    error.message = external.message;
    assert.equal(f.errorMessage(error), message);
    assert.doesNotMatch(message, /private/);
    return true;
  });
});

test('a send-only draft cannot fall through to an unrestricted empty Hub tool list', async () => {
  const draft = buildDraft({ command: 'soduwork-connector', args: ['gmail'], enabledTools: ['send_message'] });
  const f = fixture(), values = { GOOGLE_ACCESS_TOKEN: 'temporary' };
  const pending = await f.prepare(undefined, { draft });
  assert.equal(pending.tools.length, 0);
  assert.equal(pending.canAllowWrites, true);
  await assert.rejects(pending.probe(values), { code: 'invalid' });
  assert.equal(f.calls.length, 0);
  const authorized = await f.prepare(undefined, { draft, allowWrites: true });
  await authorized.probe(values);
  assert.deepEqual(Array.from(f.calls.at(-1)[1].enabledTools), ['send_message']);
});

test('cancelled, superseded and simultaneous operations cannot replay a confirmation', async () => {
  const f = fixture(), values = { GOOGLE_ACCESS_TOKEN: 'temporary' };
  const session = await f.prepare('connector-gmail');
  let resume;
  f.api.preflightMyMcpServer = () => new Promise(resolve => { resume = resolve; });
  const pending = session.probe(values);
  await assert.rejects(session.probe(values), { code: 'busy' });
  while (!resume) await new Promise(resolve => setImmediate(resolve));
  await session.cancel();
  resume({ ok: true });
  await assert.rejects(pending, { code: 'stale' });
  assert.equal(f.calls.length, 0);
});

test('custom API authorization checks origin, callback, client and least-privilege scopes before opening the browser', async () => {
  const draft = buildDraft({ command: 'soduwork-api', args: [], apiDefinition: {
    name: 'Orders', baseUrl: 'https://orders.invalid',
    securitySchemes: { account: { type: 'oauth2', flows: { authorizationCode: {
      authorizationUrl: 'https://login.example.org/authorize', tokenUrl: 'https://login.example.org/token',
      scopes: { read: '', write: '' },
    } } }, privileged: { type: 'http', scheme: 'bearer' } },
    endpoints: [
      { method: 'GET', path: '/orders', operationId: 'list_orders', security: [{ account: ['read'] }] },
      { method: 'POST', path: '/orders', operationId: 'create_order', security: [{ account: ['write'] }] },
      { method: 'POST', path: '/orders/archive', operationId: 'archive_orders', security: [{ privileged: [] }] },
    ],
  } });
  const values = { AUTH_ACCOUNT_CLIENT_ID: 'my-app', AUTH_ACCOUNT_CLIENT_SECRET: 'temporary-secret' };
  for (const change of [null, { client_id: 'another-app' }, { scope: 'read write' },
    { redirect_uri: 'https://other.invalid/callback' }, { origin: 'https://other.invalid' }]) {
    const f = fixture();
    f.api.startConnectorOAuth = async (provider, id, spec) => {
      assert.equal(provider, 'api');
      assert.deepEqual(Array.from(spec.enabledTools), ['list_orders']);
      assert.equal(spec.env.AUTH_PRIVILEGED_TOKEN, undefined);
      const query = new URLSearchParams({ client_id: 'my-app', scope: 'read', redirect_uri: 'https://hub.invalid/callback', ...change });
      return { attemptId: 'attempt', authorizationUrl: (change?.origin || 'https://login.example.org') + '/authorize?' + query };
    };
    f.api.connectorOAuthStatus = async () => ({ state: 'connected', oauth: { provider: 'api', connectionId: 'opaque-reference' } });
    const session = await f.prepare(null, { draft });
    assert.deepEqual(Array.from(session.oauth.scopes), ['read']);
    assert.equal(session.fields.some(field => field.key === 'AUTH_PRIVILEGED_TOKEN'), false);
    if (change) {
      await assert.rejects(session.authorize(values), { code: 'oauth' });
      assert.equal(f.calls.some(([kind]) => kind === 'open'), false);
      continue;
    }
    await session.authorize(values);
    await assert.rejects(session.probe({ ...values, AUTH_ACCOUNT_CLIENT_ID: 'different-app' }), { code: 'oauth' });
    await session.probe(values);
    assert.equal(f.calls.at(-1)[1].oauth.provider, 'api');
    const saved = await session.save(values);
    assert.equal(saved.enabled, true);
    assert.doesNotMatch(JSON.stringify([session, saved]), /temporary-secret|opaque-reference/);
  }
});

test('an API containing only write operations requires explicit write consent before requesting credentials', async () => {
  const draft = buildDraft({ command: 'soduwork-api', args: [], apiDefinition: {
    name: 'Orders', baseUrl: 'https://orders.invalid', securitySchemes: { manage: { type: 'http', scheme: 'bearer' } },
    endpoints: [{ method: 'POST', path: '/orders', operationId: 'create_order', security: [{ manage: [] }] }],
  } });
  const f = fixture(), session = await f.prepare(null, { draft });
  assert.equal(session.fields.length, 0);
  assert.equal(session.tools.length, 0);
  assert.equal(session.canAllowWrites, true);
  await assert.rejects(session.probe(), { code: 'invalid' });
  const enabled = await f.prepare(null, { draft, allowWrites: true });
  assert.equal(enabled.fields[0].key, 'AUTH_MANAGE_TOKEN');
  await enabled.probe({ AUTH_MANAGE_TOKEN: 'temporary' });
  assert.equal(f.calls.at(-1)[1].env.ALLOW_WRITES, 'true');
});

test('Gmail goes from the chat guide to a local credential file, a read-only test and a separate save confirmation', async () => {
  const f = fixture();
  const views = [];
  let currentActions, onDispose;
  const flow = {
    current: () => true, skip: () => assert.fail('Unexpected fallback'), onDispose: fn => { onDispose = fn; },
    busy: label => views.push(label),
    ask: (title, detail, actions) => { currentActions = actions; views.push([title, detail, actions.map(item => item.label)]); },
    finish: (title, detail) => { views.push([title, detail]); onDispose(); },
  };
  const choose = id => currentActions.find(item => item.id === id).run();
  f.window.SoduWorkAPI = f.api;
  f.window.soduWorkAPI.connectorSecrets = {
    open: async ({ fields }) => { assert.deepEqual(Array.from(fields, field => field.key), ['GOOGLE_ACCESS_TOKEN']); return { ok: true, id: 'local' }; },
    read: async id => { assert.equal(id, 'local'); return { ok: true, values: { GOOGLE_ACCESS_TOKEN: 'fixture-sensitive' } }; },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../components/panels/connector-chat-guide.js'), 'utf8'), { window: f.window });
  await f.window.SoduWorkConnectorChat.start(flow, { name: 'Gmail' });
  await choose('read');
  await choose('file');
  await choose('ready');
  assert.equal(f.calls.length, 0);
  await choose('probe');
  assert.deepEqual(f.calls.map(([kind]) => kind), ['preflight', 'probe']);
  await choose('save');
  assert.equal(f.calls[2][0], 'save');
  assert.equal(f.calls[2][1].env.ALLOW_WRITES, 'false');
  assert.equal(f.calls[2][1].env.GOOGLE_ACCESS_TOKEN, 'fixture-sensitive');
  assert.doesNotMatch(JSON.stringify(views), /fixture-sensitive/);
});

test('an installed plugin can set up its exact declared connection in chat without substituting another account', async () => {
  for (const collision of [false, true]) {
    const f = fixture(), hooks = [], draft = buildDraft({ url: 'https://orders.invalid/mcp' });
    const plugin = { pluginId: 'local:report', checksum: 'revision', dependencyReadiness: { requiredMcp: ['Orders'] },
      capabilities: { resources: [{ path: 'references/connections/Orders.mcp.json', kind: 'reference' }] } };
    f.connections.personal.push({ id: 'another', name: 'Another', type: 'http', url: 'https://orders.invalid/mcp', enabled: true });
    if (collision) f.connections.personal.push({ name: 'orders', enabled: false });
    f.window.SoduWorkAPI = f.api;
    f.window.soduWorkAPI.personalPlugins = {
      connectionDraft: async (id, checksum, name) => {
        assert.deepEqual([id, checksum, name], ['local:report', 'revision', 'Orders']);
        return draft;
      },
    };
    let choices, finished;
    const flow = {
      current: () => !finished, onDispose: hook => hooks.push(hook), busy() {},
      ask(title, detail, actions) { choices = actions; },
      finish(title) { finished = title; for (const hook of hooks.splice(0)) hook(); },
    };
    const choose = id => choices.find(item => item.id === id).run();
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../components/panels/connector-chat-guide.js'), 'utf8'), { window: f.window });
    await f.window.SoduWorkConnectorChat.dependencies(flow, plugin, 'Installed', '');
    assert.equal(f.calls.length, 0);
    await choose('connect');
    if (collision) {
      assert.match(finished, /同名/);
      assert.equal(f.calls.length, 0);
    } else {
      await choose('read');
      await choose('probe');
      await choose('save');
      assert.match(finished, /已保存并启用/);
      assert.equal(f.calls.at(-1)[1].name, 'Orders');
    }
  }
});

test('database setup requires a live read-only receipt and never converts static validation into a save', async () => {
  const fixtures = {
    mysql: { MYSQL_HOST: 'localhost', MYSQL_DATABASE: 'orders', MYSQL_USER: 'reader', MYSQL_PASSWORD: 'fixture' },
    postgres: { PG_HOST: 'localhost', PG_DATABASE: 'orders', PG_USER: 'reader', PG_PASSWORD: 'fixture' },
    sqlite: { SQLITE_PATH: '/fixture.db' },
    mongodb: { MONGO_HOST: 'localhost', MONGO_DATABASE: 'orders', MONGO_USER: 'reader', MONGO_PASSWORD: 'fixture' },
    redis: { REDIS_HOST: 'localhost', REDIS_PASSWORD: 'fixture' },
    clickhouse: { CH_URL: 'https://example.invalid', CH_DATABASE: 'orders', CH_PASSWORD: 'fixture' },
    elasticsearch: { ES_URL: 'https://example.invalid', ES_API_KEY: 'fixture' },
  };
  for (const [kind, values] of Object.entries(fixtures)) {
    const f = fixture(), plan = await f.prepare('connector-' + kind);
    assert.equal(plan.database, kind);
    for (const [result, code] of [
      [{ ok: true }, 'untested'],
      [{ ok: true, connectionState: 'configured', authenticationTested: false }, 'untested'],
      [{ ok: true, connectionState: 'verified', authenticationTested: false }, 'untested'],
      [{ ok: false, connectionState: 'needs_auth' }, 'dbAuth'],
      [{ ok: false, connectionState: 'offline' }, 'offline'],
      [{ ok: false, connectionState: 'error' }, kind === 'sqlite' ? 'sqlite' : 'dbProbe'],
    ]) {
      f.api.probeMyMcpServer = async () => result;
      await assert.rejects(plan.probe(values), { code });
      await assert.rejects(plan.save(values), { code: 'changed' });
    }
    assert.equal(f.calls.some(([op]) => op === 'save'), false);
    f.api.probeMyMcpServer = async () => ({ ok: true, connectionState: 'verified', authenticationTested: true });
    const report = await plan.probe(values);
    assert.equal(report.connectivityTested, true);
    assert.equal(report.authenticationTested, kind !== 'sqlite');
    assert.equal((await plan.save(values)).enabled, true);
  }
});

test('anonymous database connectivity requires a real ping, and reusing a saved account tests it again', async () => {
  const f = fixture(), ping = { ok: true, connectionState: 'configured', connectivityTested: true, authenticationTested: false };
  f.api.probeMyMcpServer = async () => ping;
  const session = await f.prepare('connector-redis');
  const values = { REDIS_HOST: 'localhost' };
  assert.equal((await session.probe(values)).authenticationTested, false);
  await assert.rejects(session.probe({ ...values, REDIS_PASSWORD: 'fixture' }), { code: 'untested' });
  await assert.rejects(session.save(values), { code: 'changed' });
  for (const company of [false, true]) {
    const saved = fixture(), name = 'Redis test';
    const target = { id: 'test-id', name, templateKey: 'connector-redis', enabled: true, env: values };
    saved.connections[company ? 'company' : 'personal'].push(target);
    if (company) saved.connections.enabledCompany.push(name);
    const planned = await saved.prepare('connector-redis');
    const api = company ? 'probeCompanyMcp' : 'probeMyMcpServer';
    saved.api[api] = async () => ({ ok: false, connectionState: 'needs_auth' });
    await assert.rejects(planned.reuse(target.id), { code: 'dbAuth' });
    saved.api[api] = async input => {
      assert.equal(company ? input : input.id, target.id);
      return ping;
    };
    assert.equal((await planned.reuse(target.id)).connectivityTested, true);
    assert.deepEqual(saved.calls, []);
  }
});

test('SQLite uses the real Hub and Runner probe, rejects empty and invalid files and leaves database bytes intact', async t => {
  const backend = path.resolve(__dirname, '../../hub-backend');
  const python = process.env.SODUWORK_TEST_PYTHON || path.join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'connector-chat-database-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const f = fixture(), plan = await f.prepare('connector-sqlite');
  const script = [
    'from app.services import mcp_servers',
    'import json,sys,sqlite3,os',
    'item=mcp_servers.personal_spec(json.load(sys.stdin))',
    'filename=item["env"]["SQLITE_PATH"]',
    'if os.path.basename(filename)=="valid.sqlite":',
    ' db=sqlite3.connect(filename)',
    ' db.execute("CREATE TABLE private_table(label TEXT)")',
    ' db.execute("INSERT INTO private_table VALUES (?)",("private-row",))',
    ' db.commit()',
    ' db.close()',
    'before=open(filename,"rb").read() if os.path.isfile(filename) else None',
    'result=mcp_servers.probe_sync(item, 5)',
    'assert (open(filename,"rb").read() if os.path.isfile(filename) else None)==before',
    'print(json.dumps(result))',
  ].join('\n');
  f.api.probeMyMcpServer = async spec => {
    const run = spawnSync(python, ['-c', script], { cwd: backend, encoding: 'utf8', input: JSON.stringify(spec),
      env: { ...process.env, DATABASE_URL: 'sqlite+aiosqlite:///:memory:', SODUWORK_DATA_ROOT: directory,
        AUTH_SECRET: 'connector-chat-isolated-fixture-key', ADMIN_PASS: 'connector-chat-isolated-fixture-password' },
      timeout: 30000 });
    if (run.status !== 0 || /private-row|private_table/.test(run.stdout)) {
      t.diagnostic(run.stderr || 'Unexpected database probe result');
      return { ok: false, connectionState: 'offline' };
    }
    return JSON.parse(run.stdout);
  };
  fs.writeFileSync(path.join(directory, 'empty'), '');
  fs.writeFileSync(path.join(directory, 'bad'), 'invalid database');
  for (const filename of ['empty', 'bad', 'missing']) {
    const values = { SQLITE_PATH: path.join(directory, filename) };
    await assert.rejects(plan.probe(values), { code: 'sqlite' });
    await assert.rejects(plan.save(values), { code: 'changed' });
  }
  assert.equal(fs.existsSync(path.join(directory, 'missing')), false);
  const valid = { SQLITE_PATH: path.join(directory, 'valid.sqlite') };
  const report = await plan.probe(valid);
  assert.equal(report.connectivityTested, true);
  assert.equal(report.authenticationTested, false);
  assert.equal((await plan.save(valid)).enabled, true);
});
