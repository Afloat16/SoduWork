'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const dns = require('node:dns');
const transport = require('../main/personal-connectors/oauth-transport.cjs');
const { discover, register, exchange, recheck } = require('../main/personal-connectors/mcp-oauth.cjs');

const url = 'https://docs.example/mcp';
const issuer = 'https://auth.example/realms/test';
const redirect = 'http://127.0.0.1:45678/';
const code = { grant_type: 'authorization_code', code: 'fixture-code', code_verifier: 'x'.repeat(43) };
const refresh = { grant_type: 'refresh_token', refresh_token: 'fixture-refresh' };
const needsAuth = error => error.code === 'needs_auth' && !/fixture|secret|example/.test(error.message);
const temporary = error => error.code === 'temporary' && !/fixture|secret|example/.test(error.message);

function fixture() {
  const registration = { client_id: 'desktop', redirect_uris: [redirect], token_endpoint_auth_method: 'none' };
  const server = { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    registration_endpoint: issuer + '/register', userinfo_endpoint: issuer + '/me', scopes_supported: ['openid'],
    response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true };
  const token = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer',
    resource: url, iss: issuer, scope: 'openid', expires_in: 3600 };
  const input = { url, header: 'X-Gateway', enabledTools: ['search'], disabledTools: ['update'] };
  const calls = [];
  const f = { input, calls, registration, server, token, sub: 'member', challenge: '',
    resource: { resource: url, authorization_servers: [issuer] },
    async request(target, options) {
      calls.push({ target, ...options });
      if (target === url) return { status: 401, headers: { 'www-authenticate': f.challenge } };
      if (target.includes('oauth-protected-resource') || target.endsWith('/private-metadata'))
        return f.resource ? { status: 200, data: f.resource } : { status: 404 };
      if (target.includes('/.well-known/')) {
        if (f.oidcOnly && target !== issuer + '/.well-known/openid-configuration') return { status: 404 };
        return { status: 200, data: server };
      }
      if (target === server.registration_endpoint) return { status: 201, data: registration };
      if (target === server.token_endpoint) return { status: 200, data: token };
      if (target === server.userinfo_endpoint) return { status: f.identityStatus || 200, data: { sub: f.sub } };
      throw Error('unexpected fixture URL');
    },
  };
  f.discover = () => discover(input, redirect, f);
  return f;
}

test('metadata discovery offers explicit DCR and never registers, submits secrets or follows website redirects', async () => {
  const f = fixture();
  f.challenge = 'Basic realm="docs, scope=admin", scope="all", Bearer resource_metadata="https://docs.example/private-metadata", scope="openid"';
  f.oidcOnly = true;
  const { preview, app } = await f.discover();
  assert.equal(preview.mode, 'register');
  assert.deepEqual(preview.scopes, ['openid']);
  assert.match(preview.revision, /^[a-f0-9]{64}$/);
  assert.equal(preview.revision, (await f.discover()).preview.revision);
  f.input.enabledTools = ['fetch'];
  assert.notEqual(preview.revision, (await f.discover()).preview.revision);
  assert.ok(f.calls.every(call => call.method === 'GET' && !call.body && !call.headers?.Authorization));
  assert.doesNotMatch(JSON.stringify(f.calls), /X-Gateway|45678|fixture-/);
  assert.ok(f.calls.some(call => call.target.endsWith('/private-metadata')));
  const issued = await register(app, f);
  assert.equal(issued.clientId, 'desktop');
  assert.equal(app.clientId, '');
  assert.equal(f.calls.at(-1).method, 'POST');
  assert.deepEqual(JSON.parse(f.calls.at(-1).body).redirect_uris, [redirect]);
  await assert.rejects(register(issued, f), needsAuth);
  for (const change of [{ client_secret: 'fixture-secret' }, { token_endpoint_auth_method: 'client_secret_post' },
    { redirect_uris: ['http://127.0.0.1:45679/'] }, { client_id: '' }]) {
    const g = fixture();
    Object.assign(g.registration, change);
    await assert.rejects(register(app, g), needsAuth);
  }
});

test('discovery asks for ambiguous issuers, scopes and clients, isolates callback paths and validates limits', async () => {
  const f = fixture();
  f.resource.authorization_servers.push('https://other.example');
  assert.equal((await f.discover()).preview.mode, 'issuer');
  f.input.issuer = issuer;
  f.resource.scopes_supported = ['read', 'admin'];
  assert.equal((await f.discover()).preview.mode, 'scope');
  f.input.scopes = ['read'];
  delete f.server.registration_endpoint;
  delete f.server.authorization_response_iss_parameter_supported;
  const first = (await f.discover()).preview;
  assert.equal(first.mode, 'client');
  assert.match(first.redirectUri, /^http:\/\/127\.0\.0\.1:45678\/[a-f0-9]{64}$/);
  f.input.clientId = 'desktop-2';
  const { app, preview } = await f.discover();
  assert.equal(preview.mode, 'registered');
  assert.equal(app.redirectUri, first.redirectUri);
  assert.equal(app.requireIssuer, false);
  assert.equal(app.identity, '');
  f.input.scopes = ['unexpected'];
  await assert.rejects(f.discover(), needsAuth);
  for (const malformed of [{ key: 'fixture-secret' }, { url: 'http://docs.example/mcp' },
    { website: 'https://other.example/' }, { clientId: 'not a client' }, { header: 'X-Rewrite-URL' },
    { enabledTools: ['search', 'search'] }, { disabledTools: ['search'] }, { scopes: ['read write'] }]) {
    const g = fixture();
    Object.assign(g.input, malformed);
    await assert.rejects(g.discover(), needsAuth);
    assert.equal(g.calls.length, 0);
  }
});

test('challenge confusion, weak PKCE and endpoints outside the exact issuer realm are rejected', async () => {
  for (const challenge of ['Bearer scope="read", scope="other"', 'Bearer scope="one", Bearer scope="two"',
    'Bearer scope="unterminated', 'Bearer resource_metadata="https://other.example/md"']) {
    const f = fixture();
    f.challenge = challenge;
    await assert.rejects(f.discover(), needsAuth);
    assert.equal(f.calls.length, 1);
  }
  for (const change of [{ token_endpoint: 'https://other.example/token' }, { authorization_endpoint: issuer + '-other/auth' },
    { registration_endpoint: issuer + '/%2e%2e/register' }, { userinfo_endpoint: issuer + '//me' },
    { code_challenge_methods_supported: ['plain'] }, { response_types_supported: ['token'] }]) {
    const f = fixture();
    Object.assign(f.server, change);
    await assert.rejects(f.discover(), needsAuth);
    assert.ok(!f.calls.some(call => call.method === 'POST'));
  }
});

test('token exchange uses the approved resource, public client and callback and verifies the OIDC subject', async () => {
  const f = fixture();
  f.input.clientId = 'public-client';
  const { app } = await f.discover();
  const initial = await exchange(app, { ...code, client_id: 'changed', resource: 'other', redirect_uri: 'other' }, null, f);
  const form = Object.fromEntries(new URLSearchParams(f.calls.at(-2).body));
  assert.deepEqual(form, { ...code, client_id: 'public-client', resource: url, redirect_uri: redirect });
  assert.equal(initial.subject, 'member');
  delete f.token.scope;
  delete f.token.refresh_token;
  const next = await exchange(app, refresh, initial, f);
  assert.equal(next.refreshToken, 'fixture-refresh');
  assert.equal(f.calls.at(-1).headers.Authorization, 'Bearer fixture-access');
  f.sub = 123;
  await assert.rejects(exchange(app, refresh, next, f), needsAuth);
  f.sub = 'another-member';
  await assert.rejects(exchange(app, refresh, next, f), needsAuth);
  const count = f.calls.length;
  await assert.rejects(exchange(app, { ...refresh, refresh_token: 'other' }, next, f), needsAuth);
  assert.equal(f.calls.length, count);
  for (const change of [{ resource: url + '-other' }, { iss: issuer + '/other' }, { expires_in: true },
    { scope: 'openid admin' }, { token_type: 'mac' }, { access_token: 'invalid token' }]) {
    const g = fixture();
    Object.assign(g.token, change);
    await assert.rejects(exchange(app, code, null, g), needsAuth);
  }
});

test('refresh verifies live metadata before posting and persists only a pending rotation on identity outages', async () => {
  const f = fixture();
  f.input.clientId = 'desktop';
  const { app } = await f.discover();
  const previous = await exchange(app, code, null, f);
  let pending;
  f.savePending = value => { pending = value; };
  f.identityStatus = 503;
  f.token.refresh_token = 'rotated';
  await assert.rejects(exchange(app, refresh, previous, f), temporary);
  assert.deepEqual(pending, { ...previous, refreshToken: 'rotated', expiresAt: 0, accessToken: '' });
  f.calls.length = 0;
  f.server.token_endpoint = issuer + '/other-token';
  await assert.rejects(exchange(app, refresh, previous, f), needsAuth);
  assert.ok(!f.calls.some(call => call.method === 'POST'));
  f.resource = null;
  await assert.rejects(recheck(app, f), needsAuth);
  f.request = () => { throw Error('fixture-secret'); };
  await assert.rejects(f.discover(), temporary);
});

test('the OAuth transport rejects literal, ambiguous, mixed DNS and non-public targets', async t => {
  for (const target of ['https://127.1', 'https://[::1]', 'https://100.100.100.200/token', 'https://metadata.google.internal/',
    'https://user@service.example/', 'https://public.example/../dev', 'https://pub.example./', 'https://public.example:8443/',
    'https://service.example/%2fmetadata', 'https://service.example/auth?user=fixture', 'https://public.example#state'])
    assert.throws(() => transport.publicUrl(target), needsAuth);
  const { publicLookup } = require('../main/package-media-request.cjs');
  let records = [{ address: '8.8.8.8', family: 4 }];
  t.mock.method(dns, 'lookup', (_host, _options, callback) => callback(null, records));
  const lookup = () => new Promise((resolve, reject) =>
    publicLookup('provider.example', { all: true }, (error, rows) => error ? reject(error) : resolve(rows)));
  assert.deepEqual(await lookup(), records);
  for (const address of ['10.1.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', '64:ff9b::a00:1', '169.254.169.254']) {
    records = [records[0], { address, family: address.includes(':') ? 6 : 4 }];
    await assert.rejects(lookup());
  }
});

test('the OAuth socket enforces TLS, pinned lookup, size limits and no cookies or redirects', async t => {
  const calls = [];
  let status = 200, payload = '{"issuer":"ok"}';
  t.mock.method(https, 'request', (target, options, callback) => {
    calls.push({ target, ...options });
    const req = new EventEmitter();
    req.end = () => callback(Object.assign(Readable.from([Buffer.from(payload)]), { statusCode: status,
      headers: { 'set-cookie': 'fixture-secret', location: 'https://other.example/' } }));
    return req;
  });
  assert.deepEqual((await transport.request(url)), { headers: {}, status: 200, data: { issuer: 'ok' } });
  assert.equal(calls[0].agent, false);
  assert.equal(calls[0].rejectUnauthorized, true);
  assert.equal(calls[0].lookup, require('../main/package-media-request.cjs').publicLookup);
  await assert.rejects(transport.request(url, { headers: { Cookie: 'fixture-secret' } }), needsAuth);
  status = 302;
  await assert.rejects(transport.request(url), needsAuth);
  assert.equal(calls.length, 2);
  status = 200;
  payload = '{"issuer":"a","\\u0069ssuer":"b"}';
  await assert.rejects(transport.request(url), needsAuth);
  payload = 'fixture-secret';
  await assert.rejects(transport.request(url), temporary);
  payload = 'x'.repeat(128 * 1024 + 1);
  await assert.rejects(transport.request(url), needsAuth);
});

test('an explicit issuer without protected metadata still requires scope consent and never borrows a website client', async () => {
  const f = fixture();
  f.resource = null;
  f.input.website = 'https://docs.example/login';
  delete f.server.userinfo_endpoint;
  assert.equal((await f.discover()).preview.mode, 'issuer');
  f.input.issuer = issuer;
  assert.equal((await f.discover()).preview.mode, 'scope');
  f.input.scopes = ['read'];
  const { app } = await f.discover();
  assert.equal(app.protected, false);
  assert.equal(app.clientId, '');
  assert.ok(!f.calls.some(call => call.target === f.input.website));
  f.calls.length = 0;
  await assert.rejects(register({ ...app, redirectUri: redirect + 'other' }, f), needsAuth);
  f.signal = AbortSignal.abort();
  await assert.rejects(register(app, f), temporary);
  assert.equal(f.calls.length, 0);
});

test('read-only resource metadata with an HTTPS client document still requires a registered desktop client', async () => {
  const host = 'https://linear.example';
  const resource = host + '/mcp/readonly';
  const input = { url: resource };
  const context = { async request(target) {
    if (target === resource) return { status: 405 };
    if (target === host + '/.well-known/oauth-protected-resource/mcp/readonly')
      return { status: 200, data: { authorization_servers: [host], resource, scopes_supported: ['read'] } };
    if (target === host + '/.well-known/oauth-authorization-server')
      return { status: 200, data: { issuer: host, authorization_endpoint: host + '/authorize',
        token_endpoint: host + '/token', response_types_supported: ['code'],
        client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] } };
    throw Error('unexpected fixture URL');
  } };
  assert.equal((await discover(input, redirect, context)).preview.mode, 'client');
  input.clientId = 'desktop';
  const { app } = await discover(input, redirect, context);
  assert.equal(app.resource, resource);
  assert.deepEqual(app.requested, ['read']);
  assert.equal(app.identity, '');
});

const { identity, backendAvailable } = require('./helpers/platform-session-fixture.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Use the production private pipe and Runner dispatch. Replace only the two
// remote MCP operations, after the broker has validated transport and scope.
const fakeProvider = `
import sys
sys.path.insert(0, sys.argv[1])
from app.services import mcp_http, personal_connector

def tools(spec, timeout, *, pinned_ips):
    assert pinned_ips == ("8.8.8.8",)
    assert spec["headers"]["Authorization"].startswith("Bearer ") and spec["headers"]["X-Gateway"]
    schema = {"type": "object", "required": ["query"],
              "properties": {"query": {"type": "string", "description": sys.argv[2]}}}
    return [{"name": name, "inputSchema": schema, "annotations": {"readOnlyHint": name != "update"}}
            for name in ("search", "other", "update")]

def call(spec, tool, arguments, timeout, *, pinned_ips):
    assert pinned_ips == ("8.8.8.8",)
    return {"item": 71}

mcp_http.list_tools = tools
mcp_http.call = call
personal_connector.main()
`;

test('real loopback login, directory and Python Runner bind approved tools to the same account and resource',
  { skip: !backendAvailable() }, async t => {
    const f = fixture();
    const runtime = require('../main/runner-runtime');
    const worker = require('../main/personal-connectors/runner.cjs');
    const directory = require('../main/personal-connectors/directory.cjs');
    const target = runtime.connectorRuntime;
    let schema = 'old';
    t.mock.method(runtime, 'connectorRuntime', app => ({
      bin: process.env.SODUWORK_TEST_PYTHON || target(app).bin,
      args: ['-c', fakeProvider, path.resolve(__dirname, '../../hub-backend'), schema],
    }));
    const listener = require('node:net').createServer();
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));
    f.registration.redirect_uris = ['http://127.0.0.1:' + port + '/'];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { SODUWORK_CONNECTOR_REDIRECT_PORT: String(port) };
    const pages = [], actions = [], keys = [];
    const oauth = require('../main/personal-connectors/oauth.cjs').create({
      request: f.request, env, openExternal: async page => pages.push(new URL(page)),
    });
    t.after(() => oauth.close());
    let owner = identity(), allowed = true;
    const options = { app: { getPath: () => root }, oauth, identityOf: async () => owner,
      safeStorage: { isEncryptionAvailable: () => true, encryptString: key => Buffer.from(String(keys.push(key))),
        decryptString: bytes => keys[Number(bytes.toString()) - 1] },
      checkPolicy: async (_identity, resource) => {
        assert.equal(resource, url);
        if (!allowed) throw Error('Policy disabled');
      },
      addresses: async () => ['8.8.8.8'],
      run: async (app, command, signal) => {
        actions.push(command.action);
        if (command.action === 'prepare') assert.doesNotMatch(JSON.stringify(command), /fixture|gateway-key/);
        else {
          assert.equal(command.spec.url, url);
          assert.equal(command.spec.headers.Authorization, 'Bearer fixture-access');
          assert.equal(command.spec.headers['X-Gateway'], 'gateway-key');
        }
        return worker.run(app, command, signal);
      } };
    const service = directory.create(options);
    const manage = (action, input) => service.manage(owner, action, input);
    const id = crypto.randomUUID();
    const provider = 'managed:self-' + id.replaceAll('-', '');
    const preview = await manage('discover', { request: f.input });
    const start = { id, provider, authorization: {
      personal: f.input, register: true, revision: preview.revision, key: 'gateway-key',
    } };
    owner = identity('two');
    await assert.rejects(manage('start', start));
    owner = identity();
    const started = await manage('start', start);
    await assert.rejects(manage('start', start));
    assert.equal(pages.length, 1);
    const params = pages[0].searchParams;
    assert.equal(params.get('resource'), url);
    assert.equal(params.get('scope'), 'openid');
    assert.equal(params.get('redirect_uri'), preview.redirectUri);
    const callback = new URL(preview.redirectUri);
    callback.search = new URLSearchParams({ code: 'fixture-code', state: params.get('state') });
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set('iss', 'https://other.example');
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set('iss', issuer);
    assert.equal((await fetch(callback)).status, 200);
    let status = await manage('status', started);
    for (let i = 0; status.state === 'pending' && i < 50; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      status = await manage('status', started);
    }
    assert.equal(status.state, 'connected');
    const server = { id, name: 'Docs', type: 'http', templateKey: provider, url, approvedTarget: url,
      approved: true, enabled: true, enabledTools: ['search'], oauth: status.oauth };
    await assert.rejects(manage('save', { server }));
    owner = identity('two');
    await assert.rejects(manage('review', status.oauth));
    assert.equal((await manage('status', started)).state, 'expired');
    owner = identity();
    const review = () => manage('review', status.oauth);
    const expected = { provider, tools: ['search'] };
    assert.deepEqual(await Promise.all([review(), review()]), [expected, expected]);
    assert.equal(actions.filter(action => action === 'review').length, 1);
    for (const change of [{ url: url + '/other', approvedTarget: url + '/other' },
      { enabledTools: ['other'] }, { enabledTools: [] }, { headers: { Extra: 'changed' } }, { id: 'another' }])
      await assert.rejects(manage('save', { server: { ...server, ...change } }));
    assert.equal((await manage('probe', { server })).ok, true);
    const saved = await manage('save', { server });
    await assert.rejects(review());
    const restarted = directory.create(options);
    const [row] = restarted.list(owner, true);
    assert.equal(row.readAvailable, true);
    assert.equal(row.writeTool, '');
    assert.equal(saved.personal[0].templateKey, provider);
    assert.doesNotMatch(JSON.stringify([saved, status, row, pages, await manage('providers')]),
      /fixture-(access|refresh|code)|gateway-key|member/);
    assert.doesNotMatch(JSON.stringify(row), /docs\.example|X-Gateway|auth\.example/);
    const choice = { id, server: row.name, revision: row.readRevision, mode: 'read' };
    const call = (tool, args = { query: 'sample' }) => restarted.invoke(owner, choice, {
      action: 'call', tool, arguments: args,
    });
    assert.deepEqual((await call('search')).result, { item: 71 });
    await assert.rejects(call('other'));
    await assert.rejects(call('update'));
    await assert.rejects(call('search', { query: 123 }));
    await assert.rejects(call('search', { query: 'q', extra: true }));
    schema = 'changed';
    await assert.rejects(call('search'));
    allowed = false;
    const count = actions.length;
    await assert.rejects(call('search'), /Policy disabled/);
    assert.equal(actions.length, count);
    await restarted.manage(owner, 'delete', { id, original: saved.personal[0] });
    assert.deepEqual(restarted.list(owner, true), []);
  });
