'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const runtime = require('../main/platform-connections/runtime.cjs');
const platform = require('../main/platform-connections/index.cjs');
const feishu = require('../main/platform-connections/feishu.cjs');
const { identity } = require('./helpers/platform-session-fixture.cjs');

// Freeze the schema-1 paths emitted by 09df2238 for identity('one'). Using today's
// profile or credential writers here would hide incompatible storage changes.
const environment = '004b32534f9f8cd71445fc147f70c7e7';
const owner = 'e17d107a964837190672206ecd11b0e3';
const secondary = 'b681afb7-f322-4366-8641-b393e23a8d02';
const scopes = { wecom: 'c796937dfadfbfe3adbe94d17ca60b2c', feishu: 'bfff0a8e9cf3b6547204bb90223b0e06' };
const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'fixture-secure',
  encryptString: text => Buffer.from(text).map(n => n ^ 187),
  decryptString: bytes => bytes.map(n => n ^ 187).toString(),
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-upgrade-account-'));
  const app = { getPath: () => root };
  const state = { user: identity(), installed: true };
  const options = { app, safeStorage, identityOf: async () => state.user };
  const start = () => {
    const service = platform.create(options);
    t.after(() => service.close());
    return service;
  };
  t.after(() => {
    feishu.closeAll();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(runtime, 'inspect', async (_, key) => ({
    status: state.installed ? 'installed' : 'needs_update', label: runtime.LABELS[key],
  }));
  t.mock.method(runtime, 'prepare', async (_, key) => { state.installed = true; return runtime.inspect(app, key); });
  t.mock.method(global, 'fetch', async () => assert.fail('Unexpected request during account upgrade'));
  return { app, state, start };
}

function seed(app, provider, connectionId, tags) {
  const root = path.join(app.getPath(), 'platform-connections');
  const scope = connectionId === 'default' ? environment : scopes[provider];
  const account = path.join(root, 'accounts', scope, provider);
  const dir = path.join(root, 'profiles', environment, provider);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(account, { recursive: true, mode: 0o700 });
  const file = path.join(dir, connectionId + '.json');
  const generation = connectionId === 'default' ? '' : '13949b6b-66c6-4370-a666-b871284c095a';
  fs.writeFileSync(file, JSON.stringify({ schema: 1, environment, provider, connectionId, tags, draft: false, generation }));
  const marker = path.join(account, '.soduwork-connection-state.json');
  const saved = { schema: 1, revision: '35dabe4b-6bad-4708-af14-a01c5d070550', disconnected: false,
    connecting: false, cleanupPending: false };
  fs.writeFileSync(marker, JSON.stringify(saved));
  return { account, file, marker, saved, scope };
}

function wecomFixture(t) {
  const f = fixture(t);
  const a = seed(f.app, 'wecom', 'default', ['团队', '华东']);
  const b = seed(f.app, 'wecom', secondary, ['研发', '华北']);
  for (const row of [a, b]) fs.writeFileSync(path.join(row.account, 'session.fixture'), row.scope);
  const launch = t.mock.method(runtime, 'launch', async (app, key, scope, args) => {
    assert.equal(key, 'wecom');
    assert.deepEqual(args, ['auth', 'show', '--status']);
    const file = path.join(runtime.paths(app, key, scope).account, 'session.fixture');
    const output = fs.readFileSync(file, 'utf8') === scope ? 'authorized' : 'unauthorized';
    return { completion: Promise.resolve({ code: 0, output }), cancel() {} };
  });
  return { ...f, a, b, launch };
}

test('two old WeCom profiles survive a tag edit, restart and session renewal without sharing grants', async t => {
  const { start, state, launch, a, b } = wecomFixture(t);
  const first = start();
  const { items } = await first.list('wecom');
  assert.deepEqual(items.map(r => [r.connectionId, r.tags, r.connected]), [
    ['default', ['团队', '华东'], true], [secondary, ['研发', '华北'], true],
  ]);
  await first.update('wecom', { connectionId: secondary, originalTags: items[1].tags, tags: ['海外', '研发'] });
  first.close();

  const next = start();
  for (state.user of [identity('two'), { ...identity(), hub: 'https://other.invalid' },
    { ...identity('otherDevice'), clientId: 'device-two' }]) {
    const { items: isolated } = await next.list('wecom');
    assert.deepEqual(isolated.map(r => [r.connectionId, r.added, r.connected, r.tags]), [['default', false, false, []]]);
    await assert.rejects(next.status('wecom', { connectionId: secondary }));
  }
  assert.equal(launch.mock.callCount(), 2);
  state.user = identity('renewed');
  const { items: restored } = await next.list('wecom');
  assert.deepEqual(restored.map(r => [r.tags, r.connected]), [[['团队', '华东'], true], [['海外', '研发'], true]]);
  assert.deepEqual(launch.mock.calls.map(c => c.arguments[2]).sort(), [a.scope, b.scope, a.scope, b.scope].sort());
  for (const row of [a, b]) assert.equal(fs.readFileSync(path.join(row.account, 'session.fixture'), 'utf8'), row.scope);
});

test('upgrading the provider runtime checks only the chosen account before asking to authorize', async t => {
  const { start, state, launch, b } = wecomFixture(t);
  state.installed = false;
  const service = start();
  const selected = (await service.list('wecom')).items[1];
  assert.equal(selected.state, 'needs_setup');
  assert.equal(launch.mock.callCount(), 0);
  const prepared = await service.prepare('wecom', selected);
  assert.equal(prepared.connected, true);
  assert.deepEqual(launch.mock.calls.map(c => c.arguments[2]), [b.scope]);
  assert.deepEqual((await service.list('wecom')).items.map(r => r.connected), [true, true]);
  assert.equal(launch.mock.callCount(), 2);
});

test('switching owners during provider preparation never verifies the prior owner under the new session', async t => {
  const { start, state, launch } = wecomFixture(t);
  state.installed = false;
  const service = start();
  runtime.prepare.mock.mockImplementationOnce(async () => { state.user = identity('two'); state.installed = true; });
  await assert.rejects(service.prepare('wecom', { connectionId: secondary }), /切换/);
  assert.equal(launch.mock.callCount(), 0);
  state.user = identity('renewed');
  assert.deepEqual((await service.list('wecom')).items.map(r => r.connected), [true, true]);
});

test('an alias above userData keeps the launcher executable and cleanup scoped to one account', async t => {
  const { app, start } = fixture(t);
  const root = app.getPath();
  const real = path.join(root, 'volume'), alias = path.join(root, 'alias');
  fs.mkdirSync(path.join(real, 'userData'), { recursive: true });
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  app.getPath = () => path.join(alias, 'userData');
  const first = seed(app, 'wecom', 'default', ['工作']);
  const other = seed(app, 'wecom', secondary, ['个人']);
  for (const row of [first, other]) fs.writeFileSync(path.join(row.account, 'session.fixture'), row.scope);
  const entry = runtime.entry(app, 'wecom');
  assert.equal(entry, fs.realpathSync(entry));
  const service = start();
  const original = await service.status('wecom', { connectionId: secondary });
  assert.equal((await service.uninstall('wecom', original)).removed, true);
  assert.deepEqual(fs.readdirSync(other.account), []);
  assert.equal(fs.readFileSync(path.join(first.account, 'session.fixture'), 'utf8'), first.scope);
  assert.ok(fs.existsSync(entry));
});

function feishuFixture(t) {
  const f = fixture(t);
  const row = seed(f.app, 'feishu', secondary, ['上海', '研发']);
  const id = 'soduwork-feishu-bfff0a8e9cf3b6547204';
  const url = 'http://127.0.0.1:50568/mcp';
  const registration = { id, url };
  const grant = { appId: 'cli_fixture', appSecret: 'fixture-secret', authMode: 'user', name: 'Fixture',
    openId: 'fixture-member', bearer: 'fixture-bearer', accessToken: 'fixture-access', expiresAt: 1,
    refreshToken: 'fixture-refresh', refreshExpiresAt: Date.now() + 3600000, registration, port: 50568,
    credentialScope: row.scope };
  const file = path.join(row.account, 'connection.json');
  const cipher = safeStorage.encryptString(JSON.stringify(grant)).toString('base64');
  fs.writeFileSync(file, JSON.stringify({ cipher }), { mode: 0o600 });
  fs.writeFileSync(row.marker, JSON.stringify({ ...row.saved, registration }));
  const hub = { row: { ...registration, name: 'feishu-bfff0a8e9cf3b654', type: 'http', tags: ['华北', '研发'],
    enabled: true, approved: true, approvedTarget: url, headers: { Authorization: '••••' },
    enabledTools: ['read'], disabledTools: ['write'], startupTimeoutSeconds: 50, toolTimeoutSeconds: 70 },
    refreshes: 0, probes: [], writes: [], tenant: 'fixture-team' };
  // Keep the production token, encrypted storage, proxy and registration paths.
  // Only the external runtime and network boundaries use offline substitutes.
  t.mock.method(runtime, 'node', () => process.execPath);
  t.mock.method(runtime, 'env', () => ({}));
  t.mock.method(runtime, 'adapter', async () => ({
    plan: (_, _options, env) => ({ args: ['--token-mode', 'tenant_access_token'], env }),
  }));
  t.mock.method(runtime, 'execute', (_, args, { env }) => {
    assert.deepEqual(args, ['--token-mode', 'user_access_token']);
    assert.equal(env.USER_ACCESS_TOKEN, 'fixture-rotated');
    return { child: { exitCode: null }, completion: new Promise(() => {}), cancel() {} };
  });
  const reply = value => ({ ok: true, json: async () => value });
  global.fetch.mock.mockImplementation(async (target, options) => {
    const { hostname, pathname } = new URL(target);
    if (hostname === '127.0.0.1') return reply({});
    if (hostname === 'open.feishu.cn' && pathname.endsWith('/token')) {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), 'fixture-refresh');
      hub.refreshes++;
      return reply({ access_token: 'fixture-rotated', refresh_token: 'fixture-next', expires_in: 7200 });
    }
    if (hostname === 'open.feishu.cn' && pathname.endsWith('/user_info')) {
      assert.equal(options.headers.Authorization, 'Bearer fixture-rotated');
      return reply({ code: 0, data: { open_id: grant.openId, name: grant.name, tenant_key: hub.tenant } });
    }
    assert.equal(hostname, 'fixture.invalid');
    if (pathname.endsWith('/probe')) {
      hub.probes.push(JSON.parse(options.body));
      return reply({ tools: ['read'] });
    }
    if (pathname.endsWith('/upsert')) {
      const { server, original } = JSON.parse(options.body);
      hub.writes.push(server);
      assert.deepEqual(original, hub.row);
      hub.row = { ...server, headers: { Authorization: '••••' } };
    } else assert.equal(options.method, 'GET');
    return reply({ personal: hub.row ? [hub.row] : [], company: [] });
  });
  return { ...f, row, file, hub };
}

test('upgrading a Feishu grant rotates it once and preserves Hub tags and tool restrictions after restart', async t => {
  const { app, start, state, hub, row, file } = feishuFixture(t);
  const original = hub.row;
  for (const user of ['one', 'renewed']) {
    state.user = identity(user);
    const service = start();
    const { items } = await service.list('feishu');
    assert.deepEqual(items.map(r => [r.connectionId, r.added, r.connected]), [
      ['default', false, false], [secondary, true, true],
    ], `Feishu restore (${user}): ${items[1]?.state}, refreshes=${hub.refreshes}, probes=${hub.probes.length}, writes=${hub.writes.length}`);
    assert.deepEqual(items[1].tags, original.tags);
    assert.equal(items[1].registrationId, original.id);
    assert.doesNotMatch(JSON.stringify(items), /fixture-(secret|rotated|next|refresh|bearer)/);
    assert.equal(await feishu.ownsActiveRegistration(state.user, hub.row), true);
    service.close();
    assert.equal(await feishu.ownsActiveRegistration(state.user, hub.row), false);
    assert.equal(hub.refreshes, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(row.file, 'utf8')).tags, original.tags);
    const saved = feishu.read(app, row.scope, safeStorage);
    assert.equal(saved.refreshToken, 'fixture-next');
    assert.equal(saved.tenantKey, hub.tenant);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fixture-/);
  }
  assert.equal(hub.probes.length, 2);
  for (const request of [...hub.probes, ...hub.writes]) {
    for (const key of ['enabledTools', 'disabledTools', 'startupTimeoutSeconds', 'toolTimeoutSeconds'])
      assert.deepEqual(request[key], original[key], key);
  }
  const saved = fs.readFileSync(file);
  hub.tenant = 'other-team';
  const mismatch = (await start().list('feishu')).items[1];
  assert.equal(mismatch.connected, false);
  assert.equal(mismatch.authIssue, 'identity_mismatch');
  assert.deepEqual(fs.readFileSync(file), saved);
});

for (const denyFallback of [false, true]) {
  test(`Feishu restore when a saved port is reserved and a new port is ${denyFallback ? 'denied' : 'available'}`, async t => {
    const { app, state, start, row, hub } = feishuFixture(t);
    const original = feishu.read(app, row.scope, safeStorage);
    const createServer = http.createServer;
    const attempts = [];
    let proxy;
    t.mock.method(http, 'createServer', (...args) => {
      const server = createServer(...args);
      // Leave the temporary server used to select the CLI port untouched.
      if (!server.listenerCount('request')) return server;
      proxy = server;
      const listen = server.listen.bind(server);
      t.mock.method(server, 'listen', (port, host) => {
        attempts.push([port, host]);
        if (port === original.port || denyFallback) {
          process.nextTick(() => server.emit('error', Object.assign(Error('Reserved port'), { code: 'EACCES' })));
          return server;
        }
        return listen(port, host);
      });
      return server;
    });
    const result = (await start().list('feishu')).items[1];
    assert.deepEqual(attempts, [[original.port, '127.0.0.1'], [0, '127.0.0.1']]);
    assert.equal(result.connected, !denyFallback);
    assert.equal(hub.refreshes, 1);
    assert.equal(hub.probes.length, denyFallback ? 0 : 1);
    assert.equal(hub.writes.length, denyFallback ? 0 : 1);
    assert.equal(await feishu.ownsActiveRegistration(state.user, hub.row), !denyFallback);
    const expected = denyFallback ? original.registration : {
      id: original.registration.id, url: 'http://127.0.0.1:' + proxy.address().port + '/mcp',
    };
    assert.equal(hub.row.approvedTarget, expected.url);
    assert.deepEqual(feishu.read(app, row.scope, safeStorage).registration, expected);
    assert.deepEqual(JSON.parse(fs.readFileSync(row.marker, 'utf8')).registration, expected);
  });
}

test('a saved Feishu grant cannot reactivate a disabled, unapproved, replaced or removed Hub registration', async t => {
  const { start, hub, file } = feishuFixture(t);
  const grant = fs.readFileSync(file);
  const original = hub.row;
  for (const change of [{ enabled: false }, { approved: false }, { approvedTarget: '' },
    { id: 'previous-' + scopes.feishu.slice(0, 23) },
    { url: 'http://127.0.0.1:50569/mcp', approvedTarget: 'http://127.0.0.1:50569/mcp' }, null]) {
    hub.row = change && { ...original, ...change };
    const service = start();
    const result = (await service.list('feishu')).items[1];
    assert.equal(result.connected, false);
    assert.equal(result.state, 'error');
    assert.equal(hub.refreshes, 0);
    assert.equal(runtime.execute.mock.callCount(), 0);
    assert.deepEqual(fs.readFileSync(file), grant);
    assert.equal(hub.probes.length, 0);
    assert.equal(hub.writes.length, 0);
    service.close();
  }
});

test('an owner change while loading the Feishu registration prevents token renewal and account writes', async t => {
  const { state, start, hub, file } = feishuFixture(t);
  const grant = fs.readFileSync(file);
  global.fetch.mock.mockImplementationOnce(async () => {
    state.user = identity('two');
    return { ok: true, json: async () => ({ personal: [hub.row], company: [] }) };
  });
  await assert.rejects(start().list('feishu'), /切换/);
  assert.equal(hub.refreshes, 0);
  assert.equal(runtime.execute.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(file), grant);
});

test('pre-profile Feishu credentials remain readable only in their bound default slot', async t => {
  const { app, start, state } = fixture(t);
  const dir = path.join(app.getPath(), 'platform-connections', 'accounts', owner, 'feishu');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.soduwork-hub-binding.json'), JSON.stringify({ schema: 1, scope: environment }));
  const saved = { appId: 'cli_fixture', appSecret: 'fixture-secret', bearer: 'fixture-bearer' };
  const cipher = safeStorage.encryptString(JSON.stringify(saved)).toString('base64');
  const file = path.join(dir, 'connection.json');
  fs.writeFileSync(file, JSON.stringify({ cipher }));
  const b = seed(app, 'feishu', secondary, ['研发']);
  fs.copyFileSync(file, path.join(b.account, 'connection.json'));
  const service = start();
  const { items } = await service.list('feishu');
  assert.deepEqual(items.map(r => [r.state, r.connected, r.added]), [['needs_auth', false, true], ['error', false, true]]);
  assert.deepEqual(feishu.read(app, owner, safeStorage), saved);
  state.user = { ...identity(), hub: 'https://other.invalid' };
  const { items: isolated } = await service.list('feishu');
  assert.deepEqual(isolated.map(r => [r.connectionId, r.added, r.tags]), [['default', false, []]]);
  assert.equal(global.fetch.mock.callCount(), 0);
});
