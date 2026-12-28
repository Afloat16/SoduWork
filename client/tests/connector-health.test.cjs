'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { probe } = require('../../skills/mcp-tools/connectors/health.cjs');
const spec = (id, env) => ({ command: 'soduwork-connector', args: [id], env });
test('身份探测请求固定身份接口，只返回状态，不泄漏响应或令牌', async () => {
  let request;
  const out = await probe(spec('figma', { FIGMA_PAT: 'fixture-pat' }), { fetchImpl: async (url, init) => {
    request = { url: String(url), init }; return new Response(JSON.stringify({ id: 'private-identity', email: 'private@example.invalid' }));
  }});
  assert.equal(request.url, 'https://api.figma.com/v1/me'); assert.equal(request.init.method, 'GET');
  assert.equal(out.connectionState, 'verified'); assert.equal(out.authenticationTested, true);
  assert.doesNotMatch(JSON.stringify(out), /fixture-pat|private-identity|private@example/);
});
test('授权失效和网络失败分开，HTTP200中的失效凭据也不能通过', async () => {
  for (const status of [401, 403]) {
    const out = await probe(spec('figma', { FIGMA_PAT: 'fixture-pat' }), { fetchImpl: async () => new Response('secret detail', { status }) });
    assert.equal(out.ok, false); assert.equal(out.connectionState, 'needs_auth');
    assert.doesNotMatch(JSON.stringify(out), /secret detail/);
  }
  const failed = await probe(spec('figma', { FIGMA_PAT: 'fixture-pat' }), { fetchImpl: async () => { throw Error('internal-network-secret'); } });
  assert.equal(failed.connectionState, 'error');
  const slack = await probe(spec('slack', { BOT_TOKEN: ['xoxb', 'fixture', 'health', 'token'].join('-') }), { fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'invalid_auth' })) });
  assert.equal(slack.connectionState, 'needs_auth');
});
test('未提供身份探测的平台只标记配置就绪，不调用任意工具', async () => {
  let calls = 0;
  const out = await probe(spec('google-sheets', { GOOGLE_ACCESS_TOKEN: 'fixture-token' }), { fetchImpl: async () => { calls++; throw Error('must not fetch'); } });
  assert.equal(calls, 0); assert.equal(out.connectionState, 'configured'); assert.equal(out.authenticationTested, false);
});
test('Google/Graph 身份探测限制返回字段，不读文件/邮件', async () => {
  for (const [id, env, expected] of [['google-drive',{ GOOGLE_ACCESS_TOKEN:'fixture-token' },'/drive/v3/about'], ['outlook',{MSFT_ACCESS_TOKEN:'fixture-token'},'/v1.0/me']]) {
    let target;
    const out = await probe(spec(id,env), { fetchImpl: async url => { target = new URL(url); return new Response(JSON.stringify(id === 'google-drive' ? {user:{permissionId:'fixture-id'}} : {id:'fixture-id'})); } });
    assert.equal(target.pathname,expected); assert.equal(out.connectionState,'verified');
    assert.equal([...target.searchParams.keys()].length,1);
  }
});

test('Drive rejects invalid subjects and contradictory success responses without leaking identity details', async () => {
  const drive = spec('google-drive', { GOOGLE_ACCESS_TOKEN: 'fixture-token' });
  for (const payload of [{ user: { permissionId: 'private-identity' }, error: 'private-error' },
    ...[true, 1, ' ', 'x'.repeat(257), 'x\ny', {}, []].map(permissionId => ({ user: { permissionId } }))]) {
    const result = await probe(drive, { fetchImpl: async () => new Response(JSON.stringify(payload)) });
    assert.equal(result.authenticationTested, false);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /fixture-token|private-/);
  }
});

test('空身份响应不能伪装授权成功', async () => {
  for (const payload of ['{}', 'null', '[]', '"success"']) {
    const out = await probe(spec('figma', { FIGMA_PAT: 'fixture-pat' }), { fetchImpl: async () => new Response(payload) });
    assert.equal(out.ok, false); assert.equal(out.authenticationTested, false);
  }
});

test('Gmail checks only the signed-in profile and returns neither the account nor the token', async () => {
  const gmail = spec('gmail', { GOOGLE_ACCESS_TOKEN: 'fixture-token' });
  let calls = 0;
  for (const filter of [{}, { enabledTools: ['get_message'] }, { allowedTools: ['list_messages'] }]) {
    const result = await probe({ ...gmail, ...filter }, { fetchImpl: async (url, request) => {
      ++calls;
      assert.equal(String(url), 'https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress');
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.Authorization, 'Bearer fixture-token');
      return new Response(JSON.stringify({ emailAddress: 'user@example.invalid', historyId: 'private-id' }));
    } });
    assert.equal(result.connectionState, 'verified');
    assert.equal(result.authenticationTested, true);
    assert.doesNotMatch(JSON.stringify(result), /user@|private-id|fixture-token/);
  }
  assert.equal(calls, 3);
});

test('Gmail profile verification rejects missing identities and explicit read failures without exposing the body', async () => {
  const gmail = { ...spec('gmail', { GOOGLE_ACCESS_TOKEN: 'fixture-token', ALLOW_WRITES: 'true' }),
    enabledTools: ['get_message', 'send_message'] };
  for (const [status, body] of [[200, '{}'], [200, '{"emailAddress":"private-detail"}'], [401, 'private-detail'], [403, 'private-detail']]) {
    const result = await probe(gmail, { fetchImpl: async () => new Response(body, { status }) });
    assert.equal(result.connectionState, status === 200 ? 'error' : 'needs_auth');
    assert.equal(result.ok, false);
    assert.equal(result.authenticationTested, false);
    assert.doesNotMatch(JSON.stringify(result), /private-detail|fixture-token/);
  }
});

test('Gmail send-only and label-only policies skip the profile request and never claim verification', async () => {
  const gmail = spec('gmail', { GOOGLE_ACCESS_TOKEN: 'fixture-token', ALLOW_WRITES: 'true' });
  let calls = 0;
  for (const filter of [{ enabledTools: ['send_message'] }, { allowedTools: ['list_labels'] },
    { allowedTools: [] }, { disabledTools: ['list_messages', 'get_message'] }]) {
    const result = await probe({ ...gmail, ...filter }, { fetchImpl: async () => { ++calls; throw Error(); } });
    assert.equal(result.connectionState, 'configured');
    assert.equal(result.authenticationTested, false);
  }
  assert.equal(calls, 0);
  for (const [status, state] of [[403, 'configured'], [401, 'needs_auth']]) {
    const result = await probe(gmail, { fetchImpl: async () => new Response('', { status }) });
    assert.equal(result.connectionState, state);
    assert.equal(result.authenticationTested, false);
  }
});
