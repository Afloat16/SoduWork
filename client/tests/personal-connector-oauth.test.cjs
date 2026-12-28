'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create } = require('../main/personal-connectors/oauth.cjs');
const { identity, backendAvailable } = require('./helpers/platform-session-fixture.cjs');

const google = 'fixture.apps.googleusercontent.com';
const microsoft = '52a6a851-38d5-467c-b659-e35b2cd6b77e';
const gmail = 'openid https://www.googleapis.com/auth/gmail.readonly';

function fixture(t, overrides = {}) {
  const env = { SODUWORK_CONNECTOR_GOOGLE_CLIENT_ID: google, ...overrides };
  const calls = [], pages = [];
  const state = { tokens: { token_type: 'Bearer', access_token: 'fixture-access', refresh_token: 'fixture-refresh',
    expires_in: 3600, scope: gmail }, subject: 'synthetic-member' };
  const oauth = create({ env, openExternal: async url => { pages.push(new URL(url)); },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === 'POST') return Response.json(state.tokens, { status: state.tokenStatus || 200 });
      if (state.networkDown) throw Error('private network diagnostic');
      return Response.json({ sub: state.subject, id: state.subject, user: { permissionId: state.subject } });
    } });
  t.after(() => oauth.close());
  const start = async (provider = 'gmail', previous) => {
    const response = await oauth.start('owner', provider, 'connector', previous);
    const params = pages.at(-1).searchParams;
    const url = new URL(params.get('redirect_uri'));
    url.search = new URLSearchParams({ state: params.get('state'), code: 'fixture-code' });
    return { response, url, params, status: () => oauth.status('owner', response.attemptId) };
  };
  const finish = async attempt => {
    const result = await fetch(attempt.url);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await result.text(), /fixture|private/);
    for (let i = 0; i < 30 && attempt.status().state === 'pending'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    return attempt.status();
  };
  return { env, pages, calls, state, oauth, start, finish };
}

test('local login uses an ephemeral loopback listener, single-use state, S256 PKCE and opaque references', async t => {
  const { start, finish, oauth, pages, calls } = fixture(t);
  const meta = oauth.providers();
  assert.equal(meta.providers.length, 6);
  assert.equal(meta.providers.find(x => x.id === 'outlook').available, false);
  assert.doesNotMatch(JSON.stringify(meta), /fixture|clientId|redirectUri/);
  await assert.rejects(start('linear'));
  const attempt = await start();
  const { response, params, url } = attempt;
  assert.deepEqual(Object.keys(response).sort(), ['attemptId', 'openedExternally', 'source']);
  assert.match(response.attemptId, /^local-/);
  assert.equal(response.openedExternally, true);
  assert.equal(pages[0].origin, 'https://accounts.google.com');
  assert.equal(params.get('scope'), gmail);
  assert.equal(params.get('client_id'), google);
  assert.match(params.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(oauth.status('other', response.attemptId).state, 'expired');
  oauth.cancel('other', response.attemptId);
  for (const invalid of [url.href + '&state=duplicate', url.href + '&error=denied', url.href + '&code=duplicate',
    url.href.replace('fixture-code', ''), url.href.replace(params.get('state'), 'invalid'), url.href.replace('/?', '/wrong?')]) {
    assert.equal((await fetch(invalid)).status, 400);
  }
  assert.equal((await new Promise((resolve, reject) => http.get(url, { headers: { Host: 'invalid.example' } },
    res => { res.resume(); resolve(res.statusCode); }).on('error', reject))), 400);
  assert.equal(calls.length, 0);
  const status = await finish(attempt);
  assert.equal(status.state, 'connected');
  assert.match(status.oauth.connectionId, /^local-/);
  assert.doesNotMatch(JSON.stringify(status), /fixture|synthetic|secret|token/i);
  await assert.rejects(fetch(url));
  assert.deepEqual(calls.map(c => c.url), ['https://oauth2.googleapis.com/token',
    'https://openidconnect.googleapis.com/v1/userinfo']);
  assert.ok(calls.every(c => c.options.redirect === 'error' && c.options.credentials === 'omit'));
  const { body } = calls[0].options;
  assert.equal(body.has('client_secret'), false);
  assert.equal(body.get('redirect_uri'), params.get('redirect_uri'));
  assert.equal(body.get('code'), 'fixture-code');
  assert.equal(crypto.createHash('sha256').update(body.get('code_verifier')).digest('base64url'), params.get('code_challenge'));
  assert.throws(() => oauth.grant('other', status.oauth, 'connector'));
  assert.throws(() => oauth.grant('owner', status.oauth, 'other'));
  assert.throws(() => oauth.grant('owner', { ...status.oauth, provider: 'google-drive' }, 'connector'));
  const grant = oauth.grant('owner', status.oauth, 'connector');
  assert.equal(grant.subject, 'synthetic-member');
  assert.equal(grant.tokenField, 'GOOGLE_ACCESS_TOKEN');
  const now = t.mock.method(Date, 'now', () => grant.expiresAt);
  assert.throws(() => oauth.grant('owner', status.oauth, 'connector'));
  now.mock.restore();
  assert.equal(oauth.grant('owner', status.oauth, 'connector').connectionId, grant.connectionId);
  oauth.consume('owner', status.oauth);
  assert.throws(() => oauth.grant('owner', status.oauth, 'connector'));
});

test('a local grant survives a directory restart without entering the renderer or changing connector',
  { skip: !backendAvailable() }, async t => {
    const { oauth, pages, calls } = fixture(t);
    const directory = require('../main/personal-connectors/directory.cjs');
    const runtime = require('../main/runner-runtime');
    const spec = runtime.connectorRuntime;
    if (process.env.SODUWORK_TEST_PYTHON)
      t.mock.method(runtime, 'connectorRuntime', app => ({ ...spec(app), bin: process.env.SODUWORK_TEST_PYTHON }));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-oauth-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const options = { app: { getPath: () => root }, identityOf: async () => identity(), oauth,
      safeStorage: { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(n => n ^ 187),
        decryptString: bytes => bytes.map(n => n ^ 187).toString() } };
    const service = directory.create(options);
    const id = crypto.randomUUID(), owner = identity();
    const started = await service.manage(owner, 'start', { provider: 'gmail', id });
    const params = pages[0].searchParams;
    const url = new URL(params.get('redirect_uri'));
    url.search = new URLSearchParams({ state: params.get('state'), code: 'fixture-code' });
    assert.equal((await fetch(url)).status, 200);
    const authorized = await service.manage(owner, 'status', started);
    assert.equal(authorized.state, 'connected');
    const server = { id, name: 'Mail', type: 'stdio', templateKey: 'connector-gmail',
      approvedTarget: 'connector-gmail', enabled: true, approved: true, enabledTools: ['list_labels'],
      env: { GOOGLE_ACCESS_TOKEN: '', ALLOW_WRITES: 'false' }, oauth: authorized.oauth };
    for (const change of [{ id: 'another' }, { env: { ALLOW_WRITES: 'true' } },
      { templateKey: 'connector-google-drive', approvedTarget: 'connector-google-drive' }])
      await assert.rejects(service.manage(owner, 'save', { server: { ...server, ...change } }));
    const saved = await service.manage(owner, 'save', { server });
    assert.equal((await service.manage(owner, 'status', started)).state, 'expired');
    const restarted = directory.create(options);
    const [row] = restarted.list(owner, true);
    assert.doesNotMatch(JSON.stringify([row, saved]), /fixture-(access|refresh)|synthetic-member/);
    assert.equal(row.readAvailable, true);
    assert.equal(row.writeTool, '');
    assert.deepEqual(restarted.list(identity('two'), true), []);
    const result = await restarted.invoke(owner, { id, server: row.name, revision: row.readRevision, mode: 'read' },
      { action: 'list' });
    assert.deepEqual(result.tools.map(tool => tool.name), ['list_labels']);
    assert.equal(calls.length, 2);

    // Exercise the same account and target checks used when a conversation resumes after login.
    const catalog = () => ({ company: [], personal: restarted.list(owner, true), conversationReads: 1 });
    let probes = 0;
    const selected = await require('../main/conversation/connector-routing.cjs').resolve({
      text: '查询 Gmail 最近邮件', catalog: catalog(), permitted: data => data.personal, refresh: catalog,
      verify: async () => ++probes === 1 ? 'needs_auth' : 'verified',
      ask: async question => {
        assert.equal(question.reconnectId, id);
        const next = await restarted.manage(owner, 'start', { provider: 'gmail', id });
        const params = pages.at(-1).searchParams;
        const callback = new URL(params.get('redirect_uri'));
        callback.search = new URLSearchParams({ state: params.get('state'), code: 'fixture-next' });
        assert.equal((await fetch(callback)).status, 200);
        const renewed = await restarted.manage(owner, 'status', next);
        assert.equal(renewed.previousConnectionId, server.oauth.connectionId);
        await restarted.manage(owner, 'save', {
          server: { ...server, oauth: renewed.oauth }, original: saved.personal[0],
        });
        return { action: 'connected', id };
      },
    });
    const [fresh] = restarted.list(owner, true);
    assert.equal(selected?.id, id);
    assert.equal(probes, 2);
    assert.equal(fresh.approvedTarget, row.approvedTarget);
    assert.notEqual(fresh.oauth.connectionId, row.oauth.connectionId);
    assert.notEqual(fresh.readRevision, row.readRevision);
    await assert.rejects(restarted.invoke(owner, { id, server: row.name, revision: row.readRevision, mode: 'read' },
      { action: 'list' }));
    await restarted.manage(owner, 'name', { id, originalName: row.name, name: 'New name' });
    const [renamed] = restarted.list(owner, true);
    assert.notEqual(renamed.readRevision, fresh.readRevision);
    assert.equal(renamed.oauth.connectionId, fresh.oauth.connectionId);
    await restarted.manage(owner, 'delete', { id, original: restarted.list(owner)[0] });
    assert.deepEqual(restarted.list(owner, true), []);
  });

test('a pending login cannot be saved after cancellation or expiry during configuration validation',
  { skip: !backendAvailable() }, async t => {
    const { oauth, pages, state } = fixture(t);
    state.tokens.expires_in = 120;
    const runtime = require('../main/runner-runtime'), target = runtime.connectorRuntime;
    if (process.env.SODUWORK_TEST_PYTHON)
      t.mock.method(runtime, 'connectorRuntime', app => ({ ...target(app), bin: process.env.SODUWORK_TEST_PYTHON }));
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'personal-cancel-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const actor = identity(), id = 'mail';
    let invalidate;
    const service = require('../main/personal-connectors/directory.cjs').create({
      app: { getPath: () => root }, oauth, identityOf: async () => actor,
      safeStorage: { isEncryptionAvailable: () => true, encryptString: () => Buffer.from('fixture') },
      run: async (app, command) => {
        assert.equal(command.action, 'prepare');
        const result = await require('../main/personal-connectors/runner.cjs').run(app, command);
        await invalidate();
        return result;
      },
    });
    for (const reason of ['cancel-probe', 'cancel-save', 'expire-save']) {
      const attempt = await service.manage(actor, 'start', { id, provider: 'gmail' });
      const params = pages.at(-1).searchParams;
      const url = new URL(params.get('redirect_uri'));
      url.search = new URLSearchParams({ state: params.get('state'), code: 'fixture-code' });
      assert.equal((await fetch(url)).status, 200);
      const status = await service.manage(actor, 'status', attempt);
      assert.equal(status.state, 'connected');
      invalidate = () => {
        if (reason !== 'expire-save') return service.manage(actor, 'cancel', attempt);
        const later = Date.now() + 120001;
        t.mock.method(Date, 'now', () => later);
      };
      const server = { id, name: 'Mail', type: 'stdio', templateKey: 'connector-gmail',
        approvedTarget: 'connector-gmail', enabled: true, approved: true, env: {}, oauth: status.oauth };
      if (reason === 'cancel-probe') {
        const probe = await service.manage(actor, 'probe', { server });
        assert.equal(probe.connectionState, 'needs_auth');
      } else await assert.rejects(service.manage(actor, 'save', { server }), { code: 'needs_auth' });
      assert.deepEqual(service.list(actor), []);
    }
  });

test('concurrent rotations persist both grants without replaying either exchange or reviving a deleted connection', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'personal-rotation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const actor = identity(), owner = require('../main/platform-connections/runtime.cjs').connectionScope(actor);
  const keys = [];
  const options = { app: { getPath: () => root }, identityOf: async () => actor,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: key => Buffer.from(String(keys.push(key))),
      decryptString: bytes => keys[Number(bytes.toString()) - 1] } };
  const store = require('../main/personal-connectors/vault.cjs').vault(options);
  const state = store.read(owner);
  for (const id of ['one', 'two', 'removed']) {
    state.entries.push({
      spec: { id, name: id, type: 'stdio', templateKey: 'connector-gmail', approvedTarget: 'connector-gmail',
        approved: true, enabled: true, env: {} },
      summary: { readRevision: 'revision-' + id }, view: { canDelete: true },
      grant: { provider: 'gmail', tokenField: 'GOOGLE_ACCESS_TOKEN', connectionId: 'local-' + id,
        expiresAt: 0, refreshToken: 'old-' + id },
    });
  }
  await store.save(owner, state);
  let exchanges = 0;
  const service = require('../main/personal-connectors/directory.cjs').create({ ...options,
    oauth: { refresh: async grant => {
      exchanges++;
      if (grant.connectionId === 'local-removed') await service.manage(actor, 'delete', { id: 'removed' });
      return { ...grant, refreshToken: 'new-' + grant.connectionId, accessToken: 'fixture-access' };
    } },
    run: async () => ({ tools: [] }),
  });
  const list = id => service.invoke(actor, { id, server: id, revision: 'revision-' + id, mode: 'read' }, { action: 'list' });
  await Promise.all([list('one'), list('two'), list('one')]);
  assert.equal(exchanges, 2);
  await assert.rejects(list('removed'), /连接已变化/);
  assert.equal(exchanges, 3);
  assert.deepEqual(store.read(owner).entries.map(row => row.grant.refreshToken), ['new-local-one', 'new-local-two']);
});

test('closing the client while binding a callback never starts the browser or leaves a pending login', async t => {
  const { oauth, pages, calls } = fixture(t);
  const starting = oauth.start('owner', 'gmail');
  oauth.close();
  await assert.rejects(starting, { code: 'temporary' });
  assert.equal(pages.length, 0);
  assert.equal(calls.length, 0);
});

test('cancel and scope errors never publish credentials or permit wider Google access', async t => {
  const { start, finish, oauth, state, calls } = fixture(t);
  const attempt = await start();
  oauth.cancel('owner', attempt.response.attemptId);
  assert.equal(attempt.status().state, 'expired');
  await assert.rejects(fetch(attempt.url));
  for (const scope of [gmail + ' https://www.googleapis.com/auth/gmail.send', 'openid', undefined]) {
    state.tokens.scope = scope;
    assert.equal((await finish(await start())).state, 'failed');
  }
  assert.equal(calls.length, 3);
  state.tokens.scope = 'https://www.googleapis.com/auth/drive.readonly';
  const drive = await finish(await start('google-drive'));
  assert.equal(drive.state, 'connected');
  assert.equal(calls.at(-1).url, 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)');
});

test('restore checks the original client, account and exact scope and preserves only a pending rotated refresh token', async t => {
  const { start, finish, oauth, env, state, calls } = fixture(t);
  const status = await finish(await start());
  const grant = oauth.grant('owner', status.oauth, 'connector');
  oauth.consume('owner', status.oauth);
  const restarted = create({ env });
  assert.equal(await restarted.refresh(grant), grant);
  await assert.rejects(restarted.refresh({ ...grant, clientId: 'other' }), { code: 'needs_auth' });
  assert.equal(calls.length, 2);
  delete state.tokens.scope;
  state.tokens.refresh_token = 'rotated';
  const refreshed = await oauth.refresh({ ...grant, expiresAt: Date.now() + 5000 });
  assert.equal(refreshed.refreshToken, 'rotated');
  assert.equal(calls.at(-2).options.body.get('grant_type'), 'refresh_token');
  assert.equal(calls.at(-2).options.body.get('refresh_token'), 'fixture-refresh');
  state.tokens.refresh_token = 'next';
  state.networkDown = true;
  let pending;
  await assert.rejects(oauth.refresh(refreshed, true, value => { pending = value; }), { code: 'temporary' });
  assert.equal(pending.accessToken, '');
  assert.equal(pending.expiresAt, 0);
  assert.equal(pending.refreshToken, 'next');
  state.networkDown = false;
  state.subject = 'another-member';
  await assert.rejects(oauth.refresh(pending), { code: 'needs_auth' });
  state.tokens.scope = gmail;
  assert.equal((await finish(await start('gmail', grant))).state, 'account_changed');
  state.subject = grant.subject;
  const renewed = await finish(await start('gmail', grant));
  assert.equal(renewed.previousConnectionId, grant.connectionId);
  assert.throws(() => oauth.grant('owner', renewed.oauth, 'connector', 'local-another-grant'));
  assert.throws(() => oauth.grant('owner', renewed.oauth, 'connector', null));
  assert.equal(oauth.grant('owner', renewed.oauth, 'connector', grant.connectionId).subject, grant.subject);
  state.tokens.scope += ' additional';
  await assert.rejects(oauth.refresh(refreshed, true), { code: 'needs_auth' });
  state.tokens = { error: 'invalid_grant', error_description: 'private' };
  state.tokenStatus = 400;
  await assert.rejects(oauth.refresh(refreshed, true), { code: 'needs_auth' });
  state.tokenStatus = 503;
  await assert.rejects(oauth.refresh(refreshed, true), { code: 'temporary' });
});

test('Microsoft uses only a registered loopback port, delegated Graph permissions and the selected tenant', async t => {
  const reserve = http.createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  t.after(() => reserve.close());
  const port = reserve.address().port;
  const { start, finish, state, calls, pages, oauth, env } = fixture(t, {
    SODUWORK_CONNECTOR_MICROSOFT_CLIENT_ID: microsoft, SODUWORK_CONNECTOR_MICROSOFT_REDIRECT_PORT: String(port),
  });
  await assert.rejects(start('outlook'), { code: 'temporary' });
  assert.equal(pages.length, 0);
  await new Promise(resolve => reserve.close(resolve));
  for (const provider of ['outlook', 'sharepoint', 'microsoft-teams', 'onedrive']) {
    const attempt = await start(provider);
    const scopes = oauth.providers().providers.find(row => row.id === provider).scopes;
    assert.equal(attempt.params.get('scope'), ['offline_access', ...scopes].join(' '));
    assert.equal(attempt.params.get('redirect_uri'), 'http://127.0.0.1:' + port + '/');
    assert.equal(pages.at(-1).pathname, '/organizations/oauth2/v2.0/authorize');
    state.tokens.scope = scopes.map(s => 'https://graph.microsoft.com/' + s).join(' ');
    const status = await finish(attempt);
    assert.equal(status.state, 'connected');
    assert.equal(calls.at(-1).url, 'https://graph.microsoft.com/v1.0/me?$select=id');
    const grant = oauth.grant('owner', status.oauth, 'connector');
    state.tokens.scope += ' Mail.Send';
    await assert.rejects(oauth.refresh(grant, true), { code: 'needs_auth' });
  }
  env.SODUWORK_CONNECTOR_MICROSOFT_TENANT = 'invalid/tenant';
  await assert.rejects(start('outlook'), { code: 'needs_auth' });
});

test('Linear uses its registered desktop client, fixed resource and original workspace account',
  { skip: !backendAvailable() }, async t => {
    const runtime = require('../main/runner-runtime');
    const spec = runtime.connectorRuntime;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-linear-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const backend = path.resolve(__dirname, '../../hub-backend');
    // Keep the production Runner and adapter. Only the remote identity checks are fixtures.
    const mock = `
import sys
sys.path.insert(0, sys.argv[1])
from app.services import personal_connector, connector_linear_mcp as linear
linear._catalog = lambda remote, timeout: None
class Session:
    def __init__(self, remote, timeout):
        assert remote["url"] == linear.RESOURCE
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def call(self, method, params):
        assert method == "tools/call" and params["name"] in ("get_workspace", "get_user")
        return {"structuredContent": {"id": "workspace" if params["name"] == "get_workspace" else "member"}}
linear.mcp_http.HttpSession = Session
personal_connector.main()
`;
    t.mock.method(runtime, 'connectorRuntime', app => ({
      bin: process.env.SODUWORK_TEST_PYTHON || spec(app).bin, args: ['-c', mock, backend],
    }));
    const listener = require('node:net').createServer();
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const actor = identity(), app = { getPath: () => root }, pages = [], keys = [];
    const issuer = 'https://mcp.linear.app', resource = issuer + '/mcp/readonly';
    const settings = { SODUWORK_CONNECTOR_REDIRECT_PORT: String(port), SODUWORK_CONNECTOR_LINEAR_CLIENT_ID: 'test-public' };
    let allowed = true, exchanges = 0;
    const transport = require('../main/personal-connectors/runner.cjs');
    const oauth = create({ env: settings, openExternal: async url => pages.push(new URL(url)),
      identify: accessToken => transport.run(app, { action: 'linear-identity', accessToken }),
      request: async (url, options) => {
        if (url === resource) return { status: 401, headers: {} };
        if (url.includes('oauth-protected-resource'))
          return { status: 200, data: { resource, authorization_servers: [issuer], scopes_supported: ['read'] } };
        if (url === issuer + '/.well-known/oauth-authorization-server') return { status: 200, data: {
          issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
          authorization_response_iss_parameter_supported: true, code_challenge_methods_supported: ['S256'],
          response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'] } };
        exchanges++;
        assert.equal(url, issuer + '/token');
        assert.equal(new URLSearchParams(options.body).get('resource'), resource);
        return { status: 200, data: { access_token: 'synthetic-access', refresh_token: 'synthetic-renew',
          scope: 'read', expires_in: 3600, token_type: 'Bearer' } };
      } });
    t.after(() => oauth.close());
    const directory = require('../main/personal-connectors/directory.cjs').create({
      app, oauth, identityOf: async () => actor, checkPolicy: async (_, value) => {
        assert.equal(value, resource);
        if (!allowed) throw Error('disabled');
      },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: key => Buffer.from(String(keys.push(key))),
        decryptString: bytes => keys[Number(bytes.toString()) - 1] },
    });
    const manage = (action, input) => directory.manage(actor, action, input);
    assert.equal((await manage('providers')).providers.find(item => item.id === 'linear').readOnly, true);
    const { attemptId } = await manage('start', { provider: 'linear', id: 'sample' });
    const params = pages[0].searchParams;
    assert.equal(params.get('resource'), resource);
    assert.equal(params.get('scope'), 'read');
    const callback = new URL(params.get('redirect_uri'));
    callback.search = new URLSearchParams({ code: 'sample', state: params.get('state') });
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set('iss', issuer);
    assert.equal((await fetch(callback)).status, 200);
    let status;
    for (let i = 0; i < 160; i++) {
      status = await manage('status', { attemptId });
      if (status.state !== 'pending') break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(status.state, 'connected');
    const server = { id: 'sample', name: 'Tickets', type: 'stdio', templateKey: 'connector-linear',
      approvedTarget: 'connector-linear', approved: true, enabled: true, env: {}, oauth: status.oauth };
    await assert.rejects(manage('preflight', { server: { ...server, enabledTools: ['create_issue'] } }));
    const probe = await manage('probe', { server });
    assert.equal(probe.connectionState, 'verified');
    const saved = await manage('save', { server });
    assert.doesNotMatch(JSON.stringify(saved), /synthetic-access|synthetic-renew|workspace:member/);
    const choice = { server: server.name, id: server.id, revision: saved.personal[0].localRevision, mode: 'read' };
    const visible = await directory.invoke(actor, choice, { action: 'list' });
    // The model policy reserves get_viewer for identity checks.
    assert.deepEqual(visible.tools.map(tool => tool.name).sort(), ['list_issues', 'list_teams']);
    await assert.rejects(directory.invoke(actor, choice, { action: 'call', tool: 'get_viewer', arguments: {} }));
    await assert.rejects(directory.invoke(actor, choice, { action: 'call', tool: 'create_issue', arguments: {} }));
    const another = await manage('start', { provider: 'linear', id: 'another' });
    allowed = false;
    callback.searchParams.set('state', pages[1].searchParams.get('state'));
    assert.equal((await fetch(callback)).status, 200);
    for (let i = 0; i < 30 && (await manage('status', another)).state === 'pending'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await manage('status', another)).state, 'failed');
    assert.equal(exchanges, 1);
    allowed = true;
    settings.SODUWORK_CONNECTOR_LINEAR_CLIENT_ID = 'other';
    await assert.rejects(directory.invoke(actor, choice, { action: 'list' }));
  });

test('desktop policy does not send a resource to the Hub and handles equivalent Linear hostnames', async () => {
  const { policy } = require('../main/personal-connectors/document-oauth.cjs');
  const actor = identity();
  const resource = 'https://MCP.LINEAR.app:443/mcp/readonly';
  let requests = 0;
  const send = async (url, options) => {
    requests++;
    assert.equal(url, actor.hub + '/api/v1/mcp-servers/oauth/desktop-policy');
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    return Response.json({ version: 1, enabled: true, linear: false, reserved: [] });
  };
  await policy(actor, 'https://service.example/resource', send);
  await assert.rejects(policy(actor, resource, send));
  assert.equal(requests, 2);
});
