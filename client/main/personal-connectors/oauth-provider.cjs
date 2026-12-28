'use strict';

const { accountLogin } = require('../../core/connector-setup');

const labels = {
  gmail: 'Gmail', 'google-drive': 'Google Drive', outlook: 'Outlook', onedrive: 'OneDrive',
  sharepoint: 'SharePoint', 'microsoft-teams': 'Microsoft Teams',
};
const guid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function failure(code = 'needs_auth') {
  return Object.assign(Error(code === 'temporary' ? '平台暂时无法验证授权，请稍后重试' :
    '本机授权已失效或账号不匹配，请使用原账号重新授权'), { code });
}

function application(provider, env) {
  const profile = accountLogin(provider);
  if (!Object.hasOwn(labels, provider) || !profile) throw failure();
  if (profile.family === 'google') {
    const clientId = env.SODUWORK_CONNECTOR_GOOGLE_CLIENT_ID || '';
    if (!/^[a-z0-9_-]{1,256}\.apps\.googleusercontent\.com$/i.test(clientId)) throw failure();
    return { ...profile, provider, clientId, tenant: '', port: 0, requested: profile.scopes,
      authorization: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
      identity: provider === 'gmail' ? 'https://openidconnect.googleapis.com/v1/userinfo' :
        'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)' };
  }
  const clientId = env.SODUWORK_CONNECTOR_MICROSOFT_CLIENT_ID || '';
  const tenant = env.SODUWORK_CONNECTOR_MICROSOFT_TENANT || 'organizations';
  const port = Number(env.SODUWORK_CONNECTOR_MICROSOFT_REDIRECT_PORT);
  if (profile.family !== 'microsoft' || !guid.test(clientId) || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !(guid.test(tenant) || ['common', 'organizations', 'consumers'].includes(tenant))) throw failure();
  const base = 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/';
  return { ...profile, provider, clientId, tenant, port, requested: ['offline_access', ...profile.scopes],
    authorization: base + 'authorize', token: base + 'token', identity: 'https://graph.microsoft.com/v1.0/me?$select=id' };
}

function providers(env) {
  return { providers: Object.entries(labels).map(([id, label]) => {
    const { scopes, tokenField } = accountLogin(id);
    let available = true;
    try { application(id, env); } catch { available = false; }
    return { id, label, source: 'local', scopes, tokenField, readOnly: true, available,
      connectionState: available ? 'disconnected' : 'needs_setup',
      message: available ? '在系统浏览器完成只读授权，凭据仅保存在本机' :
        '本机未配置桌面 OAuth 应用，请使用已有访问令牌或先配置本机登录' };
  }) };
}

function loginUrl(app, redirect, state, challenge) {
  const url = new URL(app.authorization);
  url.search = new URLSearchParams({ client_id: app.clientId, redirect_uri: redirect, response_type: 'code',
    ...(app.requested.length ? { scope: app.requested.join(' ') } : {}),
    state, code_challenge: challenge, code_challenge_method: 'S256',
    ...(app.resource ? { resource: app.resource } : {}),
    ...(app.family === 'google' ? { access_type: 'offline', prompt: 'consent' } :
      app.family === 'microsoft' ? { response_mode: 'query', prompt: 'select_account' } : {}) });
  return url.href;
}

async function request(fetchImpl, url, options, signal) {
  let response, data;
  try {
    const deadline = AbortSignal.timeout(15000);
    response = await fetchImpl(url, { ...options, credentials: 'omit', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 128 * 1024) throw failure();
      chunks.push(chunk);
    }
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw failure('temporary'); }
  if (response.status === 401 || (response.status === 400 &&
      ['invalid_grant', 'invalid_client', 'invalid_scope', 'unauthorized_client', 'access_denied'].includes(data?.error)))
    throw failure();
  if (!response.ok || !data || typeof data !== 'object' || data.error) throw failure('temporary');
  return data;
}

function validToken(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/\s/.test(value);
}

function exactScopes(app, scopes) {
  return Array.isArray(scopes) && scopes.length === app.scopes.length && app.scopes.every(s => scopes.includes(s));
}

async function exchange(fetchImpl, app, fields, previous, signal) {
  const data = await request(fetchImpl, app.token, { method: 'POST',
    body: new URLSearchParams({ client_id: app.clientId, ...fields }) }, signal);
  // A refresh may omit unchanged scopes. Never infer them on the initial exchange.
  const scopes = data.scope === undefined && previous ? previous.scopes : String(data.scope || '').split(/\s+/).filter(Boolean);
  const microsoft = app.family === 'microsoft';
  const granted = microsoft ? scopes.filter(s => s !== 'offline_access')
    .map(s => s.replace(/^https:\/\/graph\.microsoft\.com\//, '')) : scopes;
  const refreshToken = data.refresh_token ?? previous?.refreshToken;
  const ttl = Number(data.expires_in);
  if (!exactScopes(app, granted) || !validToken(data.access_token) || !validToken(refreshToken) ||
      !/^bearer$/i.test(data.token_type) || !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw failure();
  return { accessToken: data.access_token, refreshToken, scopes: app.scopes, expiresAt: Date.now() + ttl * 1000 };
}

async function subject(fetchImpl, app, accessToken, signal) {
  const data = await request(fetchImpl, app.identity, { headers: { Authorization: 'Bearer ' + accessToken } }, signal);
  const id = app.family === 'microsoft' ? data.id : app.provider === 'gmail' ? data.sub : data.user?.permissionId;
  if (typeof id !== 'string' || !id.trim() || id.length > 512) throw failure();
  return id;
}

async function refresh(fetchImpl, env, grant, force, savePending) {
  const app = application(grant.provider, env);
  if (grant.clientId !== app.clientId || grant.tenant !== app.tenant || grant.tokenField !== app.tokenField ||
      !grant.subject || !validToken(grant.refreshToken) || !exactScopes(app, grant.scopes)) throw failure();
  if (!force && validToken(grant.accessToken) && grant.expiresAt > Date.now() + 60000) return grant;
  const tokens = await exchange(fetchImpl, app, {
    grant_type: 'refresh_token', refresh_token: grant.refreshToken,
    ...(app.family === 'microsoft' ? { scope: app.requested.join(' ') } : {}),
  }, grant);
  try {
    if (await subject(fetchImpl, app, tokens.accessToken) !== grant.subject) throw failure();
  } catch (error) {
    // The provider may have invalidated the old refresh token. Never persist
    // or dispatch an unverified access token after an identity outage.
    if (error.code === 'temporary' && tokens.refreshToken !== grant.refreshToken)
      await savePending?.({ ...grant, accessToken: '', expiresAt: 0, refreshToken: tokens.refreshToken });
    throw error;
  }
  return { ...grant, ...tokens };
}

module.exports = { application, providers, loginUrl, failure, exchange, subject, refresh };
