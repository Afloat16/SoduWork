'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { compile } = require('../../skills/mcp-tools/connectors/api-definition.cjs');
const { application, match, exchange } = require('../main/personal-connectors/api-oauth.cjs');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { backendAvailable, identity } = require('./helpers/platform-session-fixture.cjs');

const redirect = 'http://127.0.0.1:21761/';
const fields = { grant_type: 'authorization_code', code: 'fixture-code', code_verifier: 'x'.repeat(43), redirect_uri: redirect };
const success = { token_type: 'Bearer', access_token: 'fixture-access', expires_in: 1800 };
const denied = { code: 'needs_auth' };

function fixture(auth = 'client_secret_basic') {
  const apiDefinition = compile({ name: 'Orders', baseUrl: 'https://orders.example/v1',
    securitySchemes: { login: { type: 'oauth2', 'x-token-endpoint-auth-method': auth, flows: { authorizationCode: {
      authorizationUrl: 'https://login.example/authorize', tokenUrl: 'https://login.example/token',
      scopes: { read: '', write: '', audit: '' },
    } } } },
    endpoints: [
      { method: 'GET', path: '/orders', operationId: 'list_orders', security: [{ login: ['read'] }] },
      { method: 'HEAD', path: '/orders', operationId: 'check_orders', security: [{ login: ['read'] }] },
      { method: 'GET', path: '/history', operationId: 'history', security: [{ login: ['audit'] }] },
      { method: 'POST', path: '/orders', operationId: 'create_order', security: [{ login: ['write'] }] },
      { method: 'GET', path: '/public', operationId: 'availability', security: [] },
    ] });
  return { id: 'api-fixture', name: 'Orders', type: 'stdio', command: 'soduwork-api', args: [], approved: true,
    approvedTarget: 'api:' + apiDefinition.id, apiDefinition, enabled: true, disabledTools: ['history'],
    env: { AUTH_LOGIN_CLIENT_ID: 'sample:app +', AUTH_LOGIN_CLIENT_SECRET: auth === 'none' ? '' : 'fixture:secret +',
      ALLOW_WRITES: 'false' } };
}

test('OAuth endpoints, read scopes and tool ceilings come only from the recompiled OpenAPI contract', () => {
  const spec = fixture();
  spec.apiDefinition.tools[0].security = { login: ['write'] };
  spec.apiDefinition.securitySchemes.login.tokenUrl = 'https://unapproved.invalid/token';
  const app = application(spec, redirect);
  assert.equal(app.token, 'https://login.example/token');
  assert.deepEqual(app.scopes, ['read']);
  assert.deepEqual(app.tools, ['list_orders', 'check_orders', 'availability']);
  assert.equal(match({ ...spec, name: 'Renamed', enabledTools: ['list_orders'] }, app), true);
  assert.equal(match({ ...spec, disabledTools: [] }, app), false);
  const narrow = application({ ...spec, enabledTools: ['list_orders'] }, redirect);
  assert.equal(match({ ...spec, enabledTools: ['check_orders'] }, narrow), false);
  for (const change of [{ id: 'other' }, { command: 'other' }, { args: ['other'] }, { type: 'http' },
    { approvedTarget: 'api:other' }, { templateKey: 'connector-gmail' }, { approved: false },
    { url: 'https://other.example' }, { headers: { Authorization: 'fixture' } }, { enabledTools: ['availability'] },
    { enabledTools: ['create_order'] }, { disabledTools: 'list_orders' }])
    assert.equal(match({ ...spec, ...change }, app), false);
  for (const edit of [{ AUTH_LOGIN_CLIENT_ID: 'changed' }, { AUTH_LOGIN_CLIENT_SECRET: 'changed' }, { ALLOW_WRITES: 'true' }])
    assert.equal(match({ ...spec, env: { ...spec.env, ...edit } }, app), false);
  const masked = { ...spec, env: { ...spec.env, AUTH_LOGIN_CLIENT_SECRET: '••••' } };
  assert.throws(() => application(masked, redirect), denied);
  assert.equal(match(masked, app), true);
  spec.apiDefinition.openapiDocument.servers[0].url = 'https://replacement.example';
  assert.equal(match(masked, app), false);
  masked.approvedTarget = 'api:' + compile(masked.apiDefinition).id;
  assert.equal(match(masked, app), false);
});

test('OAuth refuses ambiguous schemes, insecure endpoints and unregistered callbacks before opening the browser', () => {
  for (const callback of [[redirect], 'https://hub.invalid/callback', 'http://localhost:21761/', 'http://127.0.0.1:65536/',
    redirect + 'path', redirect + '?x=y']) assert.throws(() => application(fixture(), callback), denied);
  for (const change of ['resource', 'authorization', 'token', 'duplicate']) {
    const spec = fixture();
    const source = spec.apiDefinition.openapiDocument;
    const schemes = source.components.securitySchemes;
    if (change === 'resource') source.servers[0].url = 'http://127.0.0.1:4080/api';
    if (change === 'authorization') schemes.login.flows.authorizationCode.authorizationUrl = 'https://localhost/app';
    if (change === 'token') schemes.login.flows.authorizationCode.tokenUrl = 'http://127.0.0.1/token';
    if (change === 'duplicate') schemes.second = schemes.login;
    spec.approvedTarget = 'api:' + compile(source).id;
    assert.throws(() => application(spec, redirect), denied);
  }
});

for (const auth of ['none', 'client_secret_post', 'client_secret_basic']) {
  test('OpenAPI token endpoint receives only the configured method ' + auth, async () => {
    const app = application(fixture(auth), redirect);
    const requests = [];
    const request = async (url, opts) => { requests.push([url, opts]); return { status: 200, data: success }; };
    const before = Date.now();
    const reply = await exchange(app, fields, null, { request });
    assert.equal(requests.length, 1);
    const [[url, { method, headers, body }]] = requests;
    assert.equal(method, 'POST');
    assert.equal(url, app.token);
    const posted = Object.fromEntries(new URLSearchParams(body));
    if (auth === 'client_secret_basic') {
      assert.equal(Buffer.from(headers.Authorization.slice(6), 'base64').toString(), 'sample%3Aapp+%2B:fixture%3Asecret+%2B');
      assert.deepEqual(posted, fields);
    } else {
      assert.equal(headers.Authorization, undefined);
      assert.deepEqual(posted, { ...fields, client_id: app.clientId,
        ...(auth === 'none' ? {} : { client_secret: app.clientSecret }) });
    }
    assert.equal(reply.refreshToken, '');
    assert.deepEqual(reply.scopes, ['read']);
    assert.equal(reply.subject, '');
    assert.ok(reply.expiresAt >= before + 1800000 && reply.expiresAt <= Date.now() + 1800000);
    await assert.rejects(exchange(app, { grant_type: 'refresh_token', refresh_token: '' }, reply, { request }), denied);
    assert.equal(requests.length, 1);
  });
}

test('OpenAPI refresh preserves the approved scopes and only adopts valid rotated refresh tokens', async () => {
  const app = application(fixture('none'), redirect);
  const previous = { refreshToken: 'old', scopes: ['read'], application: app };
  const rotate = { grant_type: 'refresh_token', refresh_token: 'old' };
  const run = (patch, status = 200) => exchange(app, rotate, previous, {
    request: async (_, options) => {
      assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), { ...rotate, client_id: app.clientId });
      return { status, data: { ...success, ...patch } };
    },
  });
  assert.equal((await run({})).refreshToken, 'old');
  assert.equal((await run({ scope: 'read', refresh_token: 'new' })).refreshToken, 'new');
  for (const invalid of [{ token_type: 'MAC' }, { token_type: ['Bearer'] }, { scope: ['read'] }, { scope: '' },
    { scope: 'read write' }, { scope: 'read read' }, { access_token: 'bad\r\nheader' }, { refresh_token: '' },
    { refresh_token: null }, { expires_in: true }, { expires_in: 0 }, { expires_in: '3.5' }, { expires_in: 2678401 }])
    await assert.rejects(run(invalid), denied);
  await assert.rejects(run({ error: 'invalid_grant' }, 400), denied);
  await assert.rejects(run({}, 503), { code: 'temporary' });
  let calls = 0;
  const request = async () => { calls++; throw Error('fixture-sensitive-diagnostic'); };
  await assert.rejects(exchange(app, { ...fields, redirect_uri: 'http://127.0.0.1:8888/' }, null, { request }), denied);
  await assert.rejects(exchange(app, { ...rotate, refresh_token: 'other' }, previous, { request }), denied);
  await assert.rejects(exchange(app, rotate, { ...previous, scopes: ['write'] }, { request }), denied);
  await assert.rejects(exchange({ ...app, connectorId: 'other' }, rotate, previous, { request }), denied);
  await assert.rejects(exchange({ ...app, token: 'https://other.example/token' }, rotate, previous, { request }), denied);
  assert.equal(calls, 0);
  await assert.rejects(exchange(app, fields, null, { request }), err =>
    err.code === 'temporary' && !err.message.includes('fixture-sensitive-diagnostic'));
  assert.equal(calls, 1);
});

test('short-lived access without a refresh token works until expiry or provider rejection', async t => {
  const { refresh } = require('../main/personal-connectors/document-oauth.cjs');
  t.mock.method(Date, 'now', () => 100000);
  const app = application(fixture('none'), redirect);
  const reply = await exchange(app, fields, null, {
    request: async () => ({ status: 200, data: { ...success, expires_in: 5 } }),
  });
  const grant = { application: app, ...reply };
  let calls = 0;
  const context = { request: async () => { calls++; } };
  assert.equal(await refresh(grant, false, context), grant);
  await assert.rejects(refresh(grant, true, context), denied);
  await assert.rejects(refresh({ ...grant, expiresAt: Date.now() }, false, context), denied);
  assert.equal(calls, 0);
});

function runner(t) {
  const runtime = require('../main/runner-runtime');
  const bin = runtime.connectorRuntime;
  if (process.env.SODUWORK_TEST_PYTHON)
    t.mock.method(runtime, 'connectorRuntime', app => ({ ...bin(app), bin: process.env.SODUWORK_TEST_PYTHON }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-api-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { getPath: () => root };
}

test('the private Runner preserves the approved OpenAPI identity across normalization and masking',
  { skip: !backendAvailable() }, async t => {
    const { run } = require('../main/personal-connectors/runner.cjs');
    const spec = fixture();
    const app = application(spec, redirect);
    const entry = await run(runner(t), { action: 'prepare', spec });
    assert.equal(entry.view.env.AUTH_LOGIN_CLIENT_SECRET, '••••');
    assert.equal(match(entry.view, app), true);
    assert.equal(match(entry.spec, app), true);
    assert.equal(entry.summary.readAvailable, true);
    assert.equal(entry.summary.writeTool, '');
    assert.doesNotMatch(JSON.stringify(entry.summary), /fixture:secret|sample:app|login[.]example/);
  });

test('local API login persists rotated refresh tokens without exposing them to IPC, model tools or plaintext files',
  { skip: !backendAvailable() }, async t => {
    const crypto = require('node:crypto');
    const { once } = require('node:events');
    const { create } = require('../main/personal-connectors/directory.cjs');
    const oauth = require('../main/personal-connectors/oauth.cjs');
    const reservation = require('node:net').createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const env = { SODUWORK_CONNECTOR_REDIRECT_PORT: String(port) };
    const app = runner(t), actor = identity(), keys = new Map(), calls = [];
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: value => {
        const key = crypto.randomUUID();
        keys.set(key, value);
        return Buffer.from(key);
      },
      decryptString: key => keys.get(key.toString()),
    };
    let page;
    function restart() {
      const login = oauth.create({ env, openExternal: async value => { page = new URL(value); },
        request: async (url, options) => {
          calls.push({ url, form: Object.fromEntries(new URLSearchParams(options.body)) });
          return { status: 200, data: calls.length === 1
            ? { ...success, refresh_token: 'fixture-original', expires_in: 25 }
            : { ...success, access_token: 'fixture-renewed', refresh_token: 'fixture-rotated', expires_in: 120 } };
        } });
      t.after(() => login.close());
      return create({ app, oauth: login, identityOf: async () => actor, safeStorage,
        run: (application, command, signal) => {
          assert.doesNotMatch(JSON.stringify(command), /fixture:secret/);
          return require('../main/personal-connectors/runner.cjs').run(application, command, signal);
        } });
    }
    const service = restart(), spec = fixture();
    const input = { id: spec.id, provider: 'api', authorization: spec };
    const started = await service.manage(actor, 'start', input);
    assert.equal(page.origin, 'https://login.example');
    assert.equal(page.searchParams.get('scope'), 'read');
    assert.equal(page.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(page.searchParams.has('client_secret'), false);
    const callback = new URL(page.searchParams.get('redirect_uri'));
    assert.equal(callback.href, 'http://127.0.0.1:' + port + '/');
    callback.search = new URLSearchParams({ state: page.searchParams.get('state'), code: 'fixture-code' });
    assert.equal((await fetch(callback)).status, 200);
    let authorized;
    for (let i = 0; i < 40; i++) {
      authorized = await service.manage(actor, 'status', started);
      if (authorized.state !== 'pending') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(authorized.state, 'connected');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://login.example/token');
    const challenge = crypto.createHash('sha256').update(calls[0].form.code_verifier).digest('base64url');
    assert.equal(page.searchParams.get('code_challenge'), challenge);
    const server = { ...spec, oauth: authorized.oauth };
    await assert.rejects(service.manage(actor, 'save', { server: { ...server, disabledTools: [] } }));
    const report = await service.manage(actor, 'probe', { server });
    assert.equal(report.connectionState, 'configured');
    const saved = await service.manage(actor, 'save', { server });
    assert.equal(saved.personal[0].env.AUTH_LOGIN_CLIENT_SECRET, '••••');
    await service.manage(actor, 'name', { id: server.id, originalName: server.name, name: 'Orders renamed' });
    assert.equal(saved.personal[0].requiresNewConnection, true);
    assert.equal((await service.manage(actor, 'status', started)).state, 'expired');
    const [row] = restart().list(actor, true);
    const selection = { id: row.id, server: row.name, revision: row.readRevision, mode: 'read' };
    const list = () => restart().invoke(actor, selection, { action: 'list' });
    const first = await list();
    assert.deepEqual(first.tools.map(item => item.name).sort(), ['availability', 'check_orders', 'list_orders']);
    assert.deepEqual(await list(), first);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].form.refresh_token, 'fixture-original');
    const later = Date.now() + 90000;
    t.mock.method(Date, 'now', () => later);
    assert.deepEqual(await list(), first);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].form.refresh_token, 'fixture-rotated');
    await assert.rejects(restart().manage(actor, 'start', input));
    const secret = /fixture:secret|fixture-(?:access|original|rotated|renewed|code)/;
    assert.doesNotMatch(JSON.stringify([started, authorized, saved, row, first]), secret);
    const folder = path.join(app.getPath('userData'), 'platform-connections', 'personal');
    for (const file of fs.readdirSync(folder)) assert.doesNotMatch(fs.readFileSync(path.join(folder, file), 'utf8'), secret);
  });
