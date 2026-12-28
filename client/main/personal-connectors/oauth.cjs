'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const providerApi = require('./oauth-provider.cjs');
const documents = require('./document-oauth.cjs');

const localId = () => 'local-' + crypto.randomUUID();
const nonce = () => crypto.randomBytes(32).toString('base64url');
const host = '127.0.0.1';

function respond(response, status) {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", Connection: 'close',
  });
  response.end(status === 200 ? '请返回 SoduWork 查看授权结果。' : '授权回调无效。');
}

function create({ openExternal, env = process.env, fetchImpl = fetch, request, identify } = {}) {
  const attempts = new Map();

  function discard(attempt) {
    attempts.delete(attempt.id);
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    attempt.server.close();
    attempt.server.closeAllConnections();
    delete attempt.grant;
  }

  function cancel(owner, id) {
    const attempt = attempts.get(id);
    if (attempt && attempt.owner === owner) discard(attempt);
    return { ok: true };
  }

  async function start(owner, provider, connectorId = '', previous = null, spec, verify = async () => {}) {
    const dynamic = provider === 'api' || provider === 'linear' || documents.personal(provider);
    if (!owner || typeof owner !== 'string' || typeof connectorId !== 'string' || !openExternal ||
        (previous && (!connectorId || previous.provider !== provider || !previous.subject || !previous.connectionId)))
      throw providerApi.failure();
    if (attempts.size >= 16) throw providerApi.failure('temporary');
    const id = localId(), state = nonce(), verifier = nonce();
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const controller = new AbortController();
    const { signal } = controller;
    const context = { request, signal, identify };
    let app = dynamic ? await documents.application(provider, connectorId, spec, previous, env, context)
      : providerApi.application(provider, env);
    if (dynamic) await verify();
    const attempt = { owner, connectorId, id, controller, state: 'pending', previousConnectionId: previous?.connectionId };
    let redirect, claimed = false;
    async function exchange(code) {
      // The administrator can withdraw consent while the browser is open.
      await verify(app.resource);
      signal.throwIfAborted();
      const fields = { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier };
      const tokens = dynamic ? await documents.tokens(app, fields, null, context)
        : await providerApi.exchange(fetchImpl, app, fields, null, signal);
      if (signal.aborted) return;
      const subject = dynamic ? tokens.subject : await providerApi.subject(fetchImpl, app, tokens.accessToken, signal);
      await verify();
      if (signal.aborted) return;
      if (previous && previous.subject !== subject) {
        attempt.state = 'account_changed';
        return;
      }
      attempt.grant = { provider, connectionId: localId(), subject, clientId: app.clientId, tenant: app.tenant,
        tokenField: app.tokenField, ...tokens, ...(dynamic ? { application: app } : {}),
        ...(previous?.reviewed ? { reviewed: previous.reviewed } : {}) };
      attempt.state = 'connected';
    }

    // Only the system browser sees the authorization URL. The renderer receives
    // opaque attempt and connection references, never a code, state or token.
    const server = http.createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
      if (claimed || signal.aborted || !redirect || req.method !== 'GET' || req.socket.remoteAddress !== host ||
          req.headers.host !== new URL(redirect).host || !req.url.startsWith(new URL(redirect).pathname + '?')) return respond(res, 400);
      const params = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
      if ((app.requireIssuer || params.has('iss')) && app.resource &&
          (params.getAll('iss').length !== 1 || params.get('iss') !== app.issuer)) return respond(res, 400);
      const error = params.has('error');
      if (params.getAll('state').length !== 1 || params.get('state') !== state ||
          (error ? params.has('code') || params.getAll('error').length !== 1 :
            params.getAll('code').length !== 1 || !params.get('code'))) return respond(res, 400);
      claimed = true;
      respond(res, 200);
      server.close();
      if (error) attempt.state = 'failed';
      else exchange(params.get('code')).catch(() => { attempt.state = 'failed'; });
    });
    attempt.server = server;
    attempts.set(id, attempt);
    attempt.timer = setTimeout(() => discard(attempt), 10 * 60 * 1000);
    attempt.timer.unref();
    try {
      // Closing a server before it binds can suppress both listen and error events.
      const cancelled = new Promise((_, reject) => signal.addEventListener('abort', reject, { once: true }));
      await Promise.race([cancelled, new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(dynamic ? Number(new URL(app.redirectUri).port) : app.port, host, resolve);
      })]);
      if (signal.aborted) throw providerApi.failure();
      if (app.needsRegistration) {
        await verify(app.resource);
        signal.throwIfAborted();
        app = { ...await documents.register(app, context), needsRegistration: false };
      }
      if (dynamic) await verify();
      signal.throwIfAborted();
      redirect = dynamic ? app.redirectUri : 'http://' + host + ':' + server.address().port + '/';
      const opened = await Promise.race([cancelled, openExternal(providerApi.loginUrl(app, redirect, state, challenge))]);
      if (opened === false || signal.aborted) throw providerApi.failure();
      return { attemptId: id, source: 'local', openedExternally: true };
    } catch {
      discard(attempt);
      throw Object.assign(Error('无法启动本机授权，请检查系统浏览器和回调端口'), { code: 'temporary' });
    }
  }

  function status(owner, id) {
    const attempt = attempts.get(id);
    if (!attempt || attempt.owner !== owner) return { state: 'expired' };
    const { state, grant, previousConnectionId } = attempt;
    if (state === 'connected' && grant.expiresAt <= Date.now()) {
      discard(attempt);
      return { state: 'expired' };
    }
    if (state === 'connected') return { state, oauth: { provider: grant.provider, connectionId: grant.connectionId },
      ...(previousConnectionId ? { previousConnectionId } : {}) };
    if (state === 'account_changed') return { state, message: '请登录原账号，其他账号请新增连接' };
    if (state === 'failed') return { state, message: '本机授权失败，请检查应用配置和授权范围后重试' };
    return { state };
  }

  function find(owner, binding) {
    for (const item of attempts.values()) {
      if (item.owner === owner && item.grant && item.grant.provider === binding?.provider &&
          item.grant.connectionId === binding.connectionId) return item;
    }
  }

  function grant(owner, binding, connectorId = '', expectedPreviousId = null) {
    const item = find(owner, binding);
    if (!item || item.grant.expiresAt <= Date.now() || item.connectorId !== connectorId ||
        (item.previousConnectionId ?? null) !== expectedPreviousId)
      throw providerApi.failure();
    return { ...item.grant };
  }

  async function review(owner, connectionId, discover) {
    const pending = [...attempts.values()].find(item => item.owner === owner &&
      item.grant?.connectionId === connectionId && item.grant.application?.family === 'mcp');
    if (!pending || pending.grant.expiresAt <= Date.now()) throw providerApi.failure();
    const { grant } = pending;
    pending.review ||= discover(grant, pending.connectorId, pending.controller.signal);
    const tools = await pending.review;
    if (!tools?.length || pending.grant !== grant || pending.controller.signal.aborted) throw providerApi.failure();
    grant.reviewed = tools;
    return { provider: grant.provider, tools: tools.map(item => item.name) };
  }

  function consume(owner, binding) {
    const item = find(owner, binding);
    if (item) discard(item);
  }

  return { providers: () => providerApi.providers(env), start, status, cancel, grant, consume, review,
    documentProviders: entries => documents.providers(entries, env),
    discover: input => documents.discover(input, env, { request }),
    refresh: (saved, force = false, savePending) => saved.application
      ? documents.refresh(saved, force, { request, savePending, env, identify })
      : providerApi.refresh(fetchImpl, env, saved, force, savePending),
    close() { for (const attempt of attempts.values()) discard(attempt); } };
}

module.exports = { create };
