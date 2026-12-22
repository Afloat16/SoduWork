'use strict';
const leaseFiles = require('../../skills/mcp-tools/scripts/lease-file.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const runtime = require('../main/platform-connections/runtime.cjs');
const profiles = require('../main/platform-connections/profiles.cjs');
const platform = require('../main/platform-connections/index.cjs');
const auth = require('../main/platform-connections/feishu-auth.cjs');
const feishu = require('../main/platform-connections/feishu.cjs');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const safe = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'fixture-secure',
  encryptString: text => Buffer.from(text).map(n => n ^ 187), decryptString: bytes => bytes.map(n => n ^ 187).toString() };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-multiple-platform-'));
  const app = { getPath: () => root };
  const state = { user: identity(), opened: [] };
  const options = { app, identityOf: async () => state.user, safeStorage: safe,
    shell: { openExternal: url => state.opened.push(url) } };
  const service = platform.create(options);
  t.mock.method(runtime, 'inspect', async (_, key) => ({ status: 'installed', label: runtime.LABELS[key] }));
  t.mock.method(runtime, 'node', () => process.execPath);
  t.after(() => {
    service.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { app, service, state, options, profile: (key, row) => profiles.resolve(app, state.user, key, row) };
}
async function until(read) {
  for (let tries = 0; tries < 200; tries++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Platform state did not settle');
}
const settled = async (service, key, row) => {
  const result = await until(async () => {
    const current = await service.status(key, row);
    return !['preparing', 'connecting', 'awaiting_user'].includes(current.state) && current;
  });
  assert.ok(result.connected, result.message);
  return result;
};
function ordinaryChat(app, service, state, personal = () => []) {
  const requests = [];
  const resolve = require('../main/conversation-connectors.cjs').resolver({
    app, identity: state.user, identityOf: async () => state.user, allowed: true, ref: 'ordinary',
    platformList: service.list, platformGuidance: service.conversationGuide,
    fetchPolicy: async () => ({ ok: true, skills: [{ name: 'mcp-tools' }], enabled: ['mcp-tools'] }),
    catalog: async () => ({ personal: personal(), company: [] }),
    bridgePath: () => '/fixture/mcp.mjs',
    request: async (_, body) => {
      requests.push(body);
      return { mcpGrant: { ticket: 'temporary-fixture', servers: body.personalMcpServers, connectorSelection: body.connectorSelection } };
    },
  });
  return { requests, resolve, ask: async text => { const turn = await resolve({ text }); turn.cleanup(); return turn; } };
}

test('platform profile metadata is owner-bound and cannot redirect a missing or malformed ID to the default account', async t => {
  const { app, service, state } = setup(t);
  for (const key of ['feishu', 'dingtalk', 'wecom']) {
    assert.equal((await service.status(key)).added, false);
    const first = await service.create(key, { tags: ['  A   Team', 'a team', '销售'] });
    const other = await service.create(key);
    assert.ok(first.added && first.draft && first.isDefault);
    assert.equal(first.connectionId, 'default');
    assert.notEqual(other.connectionId, first.connectionId);
    assert.deepEqual((await service.status(key)).tags, ['A Team', '销售']);
    assert.equal((await service.list(key, runtime.scope(state.user))).items.length, 2);
    await assert.rejects(service.update(key, { ...other, tags: ['not/valid'] }));
    await assert.rejects(service.status(key, { id: other.connectionId }));
    await assert.rejects(service.status(key, { connectionId: 'default', provider: 'other' }));
    const edit = { connectionId: first.connectionId, originalTags: first.tags, tags: ['北京'] };
    assert.deepEqual((await service.update(key, edit)).tags, edit.tags);
    assert.deepEqual((await service.update(key, edit)).tags, edit.tags);
    await assert.rejects(service.update(key, { ...edit, tags: ['上海'] }), /标签已在其他位置修改/);
    await assert.rejects(service.update(key, { ...edit, originalTags: '北京' }));
    assert.deepEqual((await service.status(key)).tags, edit.tags);
    for (const connectionId of [null, '', '../escape', 'unknown', {}, undefined])
      await assert.rejects(service.status(key, { connectionId }));
    const owner = state.user;
    for (const next of [identity('two'), { ...owner, hub: 'https://other.invalid' }]) {
      state.user = next;
      assert.deepEqual((await service.status(key)).tags, []);
      await assert.rejects(service.status(key, other));
      await assert.rejects(service.disconnect(key, other));
    }
    state.user = owner;
    await service.discard(key, other);
    assert.equal((await service.list(key)).items.length, 1);
    await assert.rejects(service.status(key, other));
    await service.discard(key, first);
    assert.equal((await service.status(key)).added, false);
    assert.equal((await service.create(key)).connectionId, 'default');
  }
  assert.equal(fs.existsSync(path.join(app.getPath(), 'escape')), false);
});

test('draft actions cannot target a reused default slot or another owner with the same slot ID', async t => {
  const { service, state } = setup(t);
  for (const key of ['dingtalk', 'wecom', 'feishu']) {
    const first = await service.create(key, { tags: ['first'] });
    const old = { connectionId: first.connectionId, draftToken: first.draftToken };
    assert.ok(old.draftToken);
    assert.equal((await service.list(key)).items[0].draftToken, old.draftToken);
    await service.discard(key, old);
    const owner = state.user;
    for (const user of [owner, identity('two')]) {
      state.user = user;
      const next = await service.create(key, { tags: ['replacement'] });
      assert.equal(next.connectionId, old.connectionId);
      assert.notEqual(next.draftToken, old.draftToken);
      await assert.rejects(service.discard(key, { connectionId: old.connectionId }));
      for (const action of ['status', 'cancel', 'discard', 'disconnect', 'connect'])
        await assert.rejects(service[action](key, old), /切换/);
      await assert.rejects(service.update(key, { ...old, tags: ['stale'] }), /切换/);
      assert.deepEqual((await service.status(key, next)).tags, ['replacement']);
      await service.discard(key, next);
    }
    state.user = owner;
  }
});

test('a late connect request cannot claim a newly reused default slot', async t => {
  const { service } = setup(t);
  const key = 'dingtalk';
  await assert.rejects(service.update(key, { connectionId: 'default', tags: ['未添加'] }));
  const row = await service.create(key, { tags: ['旧标签'] });
  let resume;
  runtime.inspect.mock.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  const launch = t.mock.method(runtime, 'launch', async () => { throw Error('unexpected login'); });
  const pending = service.connect(key, row);
  await until(() => resume);
  await service.discard(key, row);
  const next = await service.create(key, { tags: ['新标签'] });
  assert.equal(row.connectionId, next.connectionId);
  resume({ status: 'installed' });
  await assert.rejects(pending, /切换|取消/);
  assert.equal(launch.mock.callCount(), 0);
  assert.deepEqual((await service.status(key)).tags, next.tags);
});

test('a delayed device session restores legacy credentials but never probes empty or binding-only accounts', async t => {
  const { app, state, options } = setup(t);
  const legacyScope = runtime.scope(state.user);
  const { account } = runtime.paths(app, 'wecom', legacyScope);
  fs.writeFileSync(path.join(account, 'credential.fixture'), 'legacy');
  runtime.paths(app, 'dingtalk', legacyScope);
  runtime.platformScope(app, state.user, 'dingtalk', true);
  const launch = t.mock.method(runtime, 'launch', async () => ({
    completion: Promise.resolve({ code: 0, output: 'authorized' }), cancel() {},
  }));
  const restoreFeishu = t.mock.method(feishu, 'restore', async () => ({ connected: false }));
  let issued, quit;
  app.on = (event, handler) => { if (event === 'before-quit') quit = handler; };
  state.user = null;
  const service = platform.install({ ...options, ipcMain: { handle() {} },
    onSessionIssued(listener) { issued = listener; return () => { issued = null; }; } });
  t.after(() => service.close());
  await issued();
  assert.equal(launch.mock.callCount(), 0);
  state.user = identity();
  await issued();
  assert.equal((await service.status('wecom')).connected, true);
  assert.equal((await service.status('dingtalk')).added, false);
  assert.equal(restoreFeishu.mock.callCount(), 0);
  assert.deepEqual(launch.mock.calls[0].arguments.slice(1, 4), ['wecom', legacyScope, ['auth', 'show', '--status']]);
  state.user = identity('renewed');
  await issued();
  assert.equal(launch.mock.callCount(), 1);
  quit();
  assert.equal(issued, null);
});

test('switching owners during a cold provider check discards its late result', async t => {
  const { app, state, service, profile } = setup(t);
  const { account } = runtime.paths(app, 'wecom', profile('wecom').scope);
  fs.writeFileSync(path.join(account, 'credential.fixture'), 'legacy');
  let complete, cancelled = false;
  t.mock.method(runtime, 'launch', async () => ({
    completion: new Promise(resolve => { complete = resolve; }),
    cancel() { cancelled = true; },
  }));
  const pending = service.list('wecom');
  await until(() => complete);
  state.user = identity('two');
  assert.equal((await service.list('wecom')).items[0].added, false);
  assert.equal(cancelled, true);
  complete({ code: 0, output: 'authorized' });
  await assert.rejects(pending, /切换/);
  assert.equal((await service.status('wecom')).connected, false);
});

test('a transient Feishu check failure preserves encrypted credentials and allows a retry without a scan', async t => {
  const { app, service, profile } = setup(t);
  const scope = profile('feishu').scope;
  const saved = { appId: 'fixture', authMode: 'user', openId: 'fixture-member', accessToken: 'fixture-access' };
  feishu.save(app, scope, saved, safe);
  const restore = t.mock.method(feishu, 'restore', async () => ({ connected: true }));
  restore.mock.mockImplementationOnce(async () => { throw auth.failure('network'); });
  const row = (await service.list('feishu')).items[0];
  assert.equal(row.state, 'error');
  assert.equal(row.authIssue, undefined);
  assert.deepEqual(feishu.read(app, scope, safe), saved);
  assert.equal((await service.refresh('feishu')).connected, true);
});

for (const key of ['dingtalk', 'wecom']) test(key + ' isolates simultaneous authorizations, CLI state, tag edits, restart and revocation', async t => {
  const { app, service, profile, state, options } = setup(t);
  const pending = new Map();
  t.mock.method(runtime, 'launch', async (_, provider, scope, args, opts) => {
    assert.equal(provider, key);
    const file = path.join(runtime.paths(app, key, scope).account, 'account.fixture');
    if (['login', 'init'].includes(args[1])) {
      const url = 'https://' + (key === 'wecom' ? 'work.weixin.qq.com' : 'login.dingtalk.com') + '/' + scope;
      opts.onOutput(url + ' user_code=ABCD-EFGH');
      let complete;
      const completion = new Promise(resolve => { complete = resolve; });
      pending.set(scope, { url, complete: () => { fs.writeFileSync(file, scope); complete({ code: 0, output: '' }); } });
      return { completion, cancel: () => complete({ code: 1 }) };
    }
    const authenticated = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === scope;
    return { completion: Promise.resolve({ code: 0, output: key === 'wecom'
      ? authenticated ? 'authorized' : 'unauthorized' : JSON.stringify({ authenticated }) }), cancel() {} };
  });
  const first = await service.create(key, { tags: ['财务'] }), second = await service.create(key, { tags: ['研发'] });
  const a = profile(key, first).scope, b = profile(key, second).scope;
  assert.notEqual(a, b);
  await Promise.all([service.connect(key), service.connect(key, second)]);
  await until(() => pending.size === 2);
  await service.openAuth(key, second);
  assert.deepEqual(state.opened, [pending.get(b).url]);
  assert.doesNotMatch(JSON.stringify(await service.list(key)), /https:|ABCD/);
  await service.cancel(key);
  assert.equal((await service.status(key, second)).state, 'awaiting_user');
  pending.get(b).complete();
  assert.equal((await settled(service, key, second)).draft, false);
  await assert.rejects(service.discard(key, second));
  await service.connect(key);
  pending.get(a).complete();
  await settled(service, key, first);
  const edited = await service.update(key, { ...second, tags: ['研发二组'] });
  assert.deepEqual(edited.tags, ['研发二组']);
  assert.deepEqual((await service.status(key)).tags, ['财务']);
  const selected = await service.conversationGuide(runtime.scope(state.user), { [key]: second.connectionId });
  assert.ok(!selected.includes(b) && !selected.includes(a));
  assert.match(selected, /--config/);
  const legacy = await service.conversationGuide(runtime.scope(state.user));
  assert.ok(!legacy.includes(a) && !legacy.includes(b));
  assert.notEqual(selected, legacy);
  assert.equal(await service.conversationGuide(runtime.scope(state.user), { [key]: null }), '');
  assert.doesNotMatch(await service.guide(key, second), /--state|platform-connections/);
  service.close();
  const restored = platform.create(options);
  t.after(() => restored.close());
  const before = runtime.launch.mock.callCount();
  const lists = await Promise.all([restored.list(key), restored.list(key)]);
  for (const { items } of lists) {
    assert.deepEqual(items.map(row => row.connected), [true, true]);
    assert.deepEqual(items.map(row => row.tags), [['财务'], ['研发二组']]);
  }
  await restored.list(key);
  assert.equal(runtime.launch.mock.callCount(), before + 2);
  state.user = identity('two');
  assert.deepEqual((await restored.list(key)).items.map(row => row.added), [false]);
  assert.equal(runtime.launch.mock.callCount(), before + 2);
  state.user = identity('renewed');
  assert.deepEqual((await restored.list(key)).items.map(row => row.connected), [true, true]);
  assert.equal((await restored.disconnect(key, second)).disconnected, true);
  assert.ok((await restored.refresh(key)).connected);
  assert.equal((await restored.status(key, second)).connected, false);
  assert.equal(await restored.conversationGuide(runtime.scope(state.user), { [key]: second.connectionId }), '');
  restored.close();
  const reopened = platform.create(options);
  t.after(() => reopened.close());
  fs.unlinkSync(path.join(runtime.paths(app, key, a).account, 'account.fixture'));
  const checked = runtime.launch.mock.callCount();
  assert.deepEqual((await reopened.list(key)).items.map(row => row.state), ['needs_auth', 'disconnected']);
  assert.equal(runtime.launch.mock.callCount(), checked + 1);
});

for (const key of ['dingtalk', 'wecom']) test(key + ' uses the same profile in the real login and execution launchers', async t => {
  const { app, service, state, profile } = setup(t);
  const { prefix, provider } = runtime.paths(app, key);
  const pkg = path.join(prefix, 'node_modules', provider.package);
  const entry = path.join(pkg, provider.entry);
  const namespace = key === 'dingtalk' ? 'DWS_' : 'WECOM_CLI_';
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: provider.package, version: provider.version }));
  if (key === 'dingtalk') {
    fs.mkdirSync(path.join(pkg, 'vendor'));
    fs.writeFileSync(path.join(pkg, 'vendor', process.platform === 'win32' ? 'dws.exe' : 'dws'), 'fixture');
  }
  // Substitute only the external vendor entry point. Both the login process
  // and the generated business-command prefix execute the production adapters.
  fs.writeFileSync(entry, `
    const fs = require('node:fs'), path = require('node:path');
    const state = process.env.${namespace}CONFIG_DIR;
    const file = path.join(state, 'session.fixture');
    if (['login', 'init'].includes(process.argv[3])) fs.writeFileSync(file, state);
    else if (process.argv[2] === 'auth') {
      const authenticated = fs.existsSync(file);
      console.log('${key}' === 'wecom' ? (authenticated ? 'authorized' : 'unauthorized') : JSON.stringify({ authenticated }));
    } else if (process.argv[3] === 'private') console.log(JSON.stringify({ access_token: 'private-fixture' }));
    else console.log(JSON.stringify({ project: fs.readFileSync(path.join(state, 'project.fixture'), 'utf8'),
      inherited: process.env.${namespace}ACCOUNT }));
  `);
  const a = await service.create(key, { tags: ['工作'] });
  const b = await service.create(key, { tags: ['个人'] });
  for (const row of [a, b]) { await service.connect(key, row); await settled(service, key, row); }
  const { ask, requests, resolve } = ordinaryChat(app, service, state);
  const label = runtime.LABELS[key];
  assert.doesNotMatch((await ask('查看' + label + '消息')).guide, /--config/);
  assert.doesNotMatch((await ask(label + ' #不存在')).guide, /--config/);
  const invoke = async row => {
    const account = fs.realpathSync(runtime.paths(app, key, profile(key, row).scope).account);
    fs.writeFileSync(path.join(account, 'project.fixture'), row.tags[0]);
    const turn = await resolve({ text: label + ' #' + row.tags[0] });
    assert.doesNotMatch(turn.guide, /platform-connections|--state|--prefix/);
    const [command, ...args] = JSON.parse(turn.guide.match(/\[".*?,"run"\]/)[0]);
    const config = args[args.indexOf('--config') + 1];
    assert.doesNotMatch(fs.readFileSync(leaseFiles.location(config), 'utf8'), /session.fixture|platform-connections/);
    const env = { ...process.env, [namespace + 'CONFIG_DIR']: 'not-allowed', [namespace + 'ACCOUNT']: 'not-allowed' };
    const run = list => execFile(command, [...args, JSON.stringify({ args: list })], { env, timeout: 10000 });
    try {
      const { stdout } = await run(['project', 'list']);
      assert.ok(stdout.includes(row.tags[0]));
      assert.doesNotMatch(stdout, /not-allowed|platform-connections/);
      for (const restricted of [['auth', 'show'], ['whoami'], ['project', 'private'],
        ['project', '--config', 'other'], ['project', '--endpoint=https://other.invalid']]) {
        await assert.rejects(run(restricted), error => {
          assert.equal(error.code, 1);
          assert.equal(error.killed, false);
          assert.doesNotMatch([error.message, error.stdout, error.stderr].join('\n'), /private-fixture/);
          return true;
        });
      }
      return stdout;
    } finally {
      turn.cleanup();
      assert.equal(fs.existsSync(leaseFiles.location(config)), false);
    }
  };
  assert.notEqual(await invoke(a), await invoke(b));
  const live = await resolve({ text: label + ' #工作' });
  const [command, ...args] = JSON.parse(live.guide.match(/\[".*?,"run"\]/)[0]);
  const read = () => execFile(command, [...args, JSON.stringify({ args: ['project', 'list'] })], { timeout: 10000 });
  const initial = state.user;
  state.user = identity('two');
  await assert.rejects(read());
  state.user = initial;
  await service.disconnect(key, a);
  await assert.rejects(read());
  live.cleanup();
  assert.doesNotMatch((await ask(label + ' #工作')).guide, /--config/);
  await invoke(b);
  assert.deepEqual(requests, []);
});

test('two Feishu QR flows restore distinct MCPs after restart, route calls through separate local proxies and disable only their own registration', async t => {
  const { app, service: initial, profile, state, options } = setup(t);
  let count = 0;
  const records = new Map(), access = new Map(), forwarded = [];
  let raced = false;
  const original = global.fetch;
  t.mock.method(auth, 'registerApp', async () => ({ appId: 'fixture_' + ++count, appSecret: 'fixture-secret' }));
  t.mock.method(auth, 'authorize', async value => ({ accessToken: 'fixture-access-' + value.appId, expiresAt: Date.now() + 3600000 }));
  t.mock.method(auth, 'userInfo', async accessToken => ({ openId: accessToken.slice(-1), name: 'Member ' + accessToken.slice(-1) }));
  t.mock.method(runtime, 'adapter', async () => ({
    plan: (_, opt, env) => ({ args: ['--token-mode', 'tenant_access_token', String(opt.port)], env }),
  }));
  t.mock.method(runtime, 'execute', (_, args, options) => {
    assert.equal(args[1], 'user_access_token');
    const server = http.createServer((request, response) => {
      if (request.method === 'POST') forwarded.push({ process: options.env.APP_ID, token: request.headers.authorization });
      response.end('ok');
    });
    server.listen(Number(args[2]), '127.0.0.1');
    let close;
    const completion = new Promise(resolve => { close = resolve; });
    return { child: { exitCode: null }, completion, cancel() { server.closeAllConnections(); server.close(); close(); } };
  });
  t.mock.method(global, 'fetch', async (url, options) => {
    if (new URL(url).hostname === '127.0.0.1') return original(url, options);
    assert.equal(new URL(url).hostname, 'fixture.invalid');
    const body = options.body && JSON.parse(options.body);
    if (url.endsWith('/probe')) return { ok: true, json: async () => ({ tools: ['fixture'] }) };
    if (url.endsWith('/upsert')) {
      const row = body.server;
      access.set(row.id, row.headers.Authorization);
      records.set(row.id, { ...row, headers: { Authorization: '••••' } });
    } else if (url.endsWith('/tags')) {
      const row = records.get(url.split('/').at(-2));
      assert.deepEqual(row.tags, body.originalTags);
      if (raced) return { ok: false, status: 409, json: async () => ({ ok: false }) };
      row.tags = body.tags;
    } else if (url.endsWith('/selection')) {
      for (const change of body.changes) records.get(change.id).enabled = change.enabled;
    }
    return { ok: true, json: async () => ({ ok: true, personal: [...records.values()], company: [] }) };
  });
  const a = await initial.create('feishu', { tags: ['个人'] });
  const b = await initial.create('feishu', { tags: ['工作'] });
  for (const item of [a, b]) {
    await initial.connect('feishu', item);
    const row = await settled(initial, 'feishu', item);
    assert.equal(row.draft, false);
    assert.equal(row.registrationName, records.get(row.registrationId).name);
    assert.deepEqual(row.tags, records.get(row.registrationId).tags);
  }
  assert.equal(a.registrationName, 'feishu');
  assert.match(b.registrationName, /^feishu-[0-9a-f]{16}$/);
  initial.close();
  const service = platform.create(options);
  t.after(() => service.close());
  const { items } = await service.list('feishu');
  assert.deepEqual(items.map(row => row.connected), [true, true]);
  assert.deepEqual(items.map(row => row.tags), [['个人'], ['工作']]);
  assert.equal(auth.authorize.mock.callCount(), 2);
  const left = records.get(a.registrationId), right = records.get(b.registrationId);
  const { ask, requests } = ordinaryChat(app, service, state, () => [...records.values()]);
  assert.deepEqual((await ask('查看飞书消息')).servers, []);
  assert.deepEqual((await ask('飞书 #工作')).servers, [right.name]);
  assert.deepEqual(requests.map(body => body.connectorSelection), [{ id: right.id, name: right.name, kind: 'personal' }]);
  assert.notEqual(left.url, right.url);
  assert.notEqual(access.get(left.id), access.get(right.id));
  const invoke = async (row, id) => (await original(row.url, { method: 'POST', headers: { Authorization: access.get(id) } })).status;
  assert.equal(await invoke(left, right.id), 401);
  assert.equal(await invoke(right, left.id), 401);
  assert.equal(await invoke(left, left.id), 200);
  assert.equal(await invoke(right, right.id), 200);
  assert.deepEqual(forwarded, [1, 2].map(n => ({ process: 'fixture_' + n, token: 'Bearer fixture-access-fixture_' + n })));
  const edit = { ...b, originalTags: b.tags, tags: ['市场'] };
  right.tags = ['法务'];
  await assert.rejects(service.update('feishu', edit), /标签已在其他位置修改/);
  assert.deepEqual(right.tags, ['法务']);
  right.tags = b.tags;
  raced = true;
  await assert.rejects(service.update('feishu', edit), /标签已在其他位置修改/);
  assert.deepEqual((await service.status('feishu', b)).tags, b.tags);
  raced = false;
  assert.deepEqual((await service.update('feishu', edit)).tags, ['市场']);
  assert.ok((await service.guide('feishu', b)).includes(b.registrationName));
  assert.deepEqual(right.tags, ['市场']);
  assert.deepEqual(left.tags, ['个人']);
  assert.deepEqual((await ask('飞书 #工作')).servers, []);
  assert.deepEqual((await ask('飞书 #市场')).servers, [right.name]);
  const pathOf = item => path.join(runtime.paths(app, 'feishu', profile('feishu', item).scope).account, 'connection.json');
  const cipher = fs.readFileSync(pathOf(b));
  fs.copyFileSync(pathOf(a), pathOf(b));
  assert.throws(() => feishu.read(app, profile('feishu', b).scope, safe));
  fs.writeFileSync(pathOf(b), cipher);
  assert.ok((await service.disconnect('feishu', b)).disconnected);
  assert.equal(right.enabled, false);
  assert.equal(left.enabled, true);
  assert.deepEqual((await ask('飞书 #市场')).servers, []);
  assert.deepEqual((await ask('飞书 #个人')).servers, [left.name]);
  assert.equal(fs.existsSync(pathOf(b)), false);
  assert.equal(await invoke(left, left.id), 200);
  state.user = identity('two');
  assert.equal(await invoke(left, left.id), 403);
});
