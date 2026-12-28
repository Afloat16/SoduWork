'use strict';

const crypto = require('node:crypto');
const { publicLookup } = require('../package-media-request.cjs');
const { fetchWithDeviceAuthRetry } = require('../device-auth-request');
const { failure } = require('./oauth-provider.cjs');
const api = require('./api-oauth.cjs');
const mcp = require('./mcp-oauth.cjs');
const linear = require('./linear-login.cjs');
const { publicUrl } = require('./oauth-transport.cjs');

function requireValid(value) { if (!value) throw failure(); }
const personal = id => typeof id === 'string' && /^managed:self-[a-f0-9]{32}$/.test(id);

function callback(env) {
  const port = Number(env.SODUWORK_CONNECTOR_REDIRECT_PORT || 43731);
  requireValid(Number.isInteger(port) && port >= 1024 && port <= 65535);
  return 'http://127.0.0.1:' + port + '/';
}

// A new request carries no destination, account or credential to the Hub.
// Check unpublished managed origins too, even when the user cannot see them.
async function policy(identity, resource, fetchImpl) {
  const host = publicUrl(resource).hostname;
  const digest = crypto.createHash('sha256').update(host).digest('hex');
  try {
    const response = await fetchWithDeviceAuthRetry(identity, identity.hub.replace(/\/+$/, '') +
      '/api/v1/mcp-servers/oauth/desktop-policy', { method: 'GET', redirect: 'error',
      signal: AbortSignal.timeout(10000) }, fetchImpl);
    const data = response.ok && await response.json();
    requireValid(data?.version === 1 && data.enabled === true &&
      (host !== new URL(linear.resource).hostname || data.linear === true) && Array.isArray(data.reserved) &&
      data.reserved.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key)) && !data.reserved.includes(digest));
  } catch { throw Error('无法确认个人连接策略，请检查网络或使用企业连接'); }
}

async function addresses(resource) {
  const url = publicUrl(resource);
  return new Promise((resolve, reject) => publicLookup(url.hostname, { all: true }, (err, records) => {
    if (err) return reject(failure('temporary'));
    resolve(records.map(row => row.address));
  }));
}

function profile(entry) {
  const { grant, spec } = entry;
  const app = grant.application;
  return { id: grant.provider, label: spec.name, actor: 'user', environment: 'OAuth', source: 'local',
    managed: true, personal: true, available: true, flow: 'authorizationCodePkce', transport: 'mcpHttp',
    credentialHeaders: ['Authorization', app.header].filter(Boolean), issuer: app.issuer,
    url: app.resource, resource: app.resource, revision: entry.summary.readRevision,
    tools: spec.enabledTools, scopes: app.scopes, authorizationUrl: app.authorization,
    redirectUri: app.redirectUri, clientId: app.clientId };
}

function providers(entries, env) {
  const saved = entries.filter(row => row.grant?.application?.family === 'mcp').map(profile);
  try {
    saved.push({ id: 'api', available: true, source: 'local', readOnly: true, redirectUri: callback(env) });
    if (env.SODUWORK_CONNECTOR_LINEAR_CLIENT_ID) {
      const app = linear.application(env, callback(env));
      saved.push({ id: 'linear', source: 'local', available: true, label: 'Linear MCP', readOnly: true,
        scopes: app.scopes, tokenField: 'LINEAR_API_KEY' });
    }
  } catch { /* Invalid application settings do not hide other providers. */ }
  return saved;
}

async function discover(input, env, context) {
  const { preview } = await mcp.discover(input, callback(env), context);
  return preview;
}

async function application(provider, id, spec, previous, env, context) {
  if (provider === 'linear') {
    const app = linear.application(env, callback(env));
    requireValid(!previous || previous.application?.clientId === app.clientId);
    await mcp.recheck({ ...app, family: 'mcp' }, context);
    return app;
  }
  if (provider === 'api') {
    requireValid(spec?.id === id && !previous);
    return api.application(spec, callback(env));
  }
  requireValid(personal(provider) && provider === 'managed:self-' + id.replaceAll('-', '').toLowerCase());
  if (previous) {
    const app = previous.application;
    requireValid(app?.family === 'mcp' && previous.subject && !spec.personal && !spec.register && !spec.key);
    await mcp.recheck(app, context);
    return app;
  }
  const input = spec?.personal;
  const header = input?.header || '';
  const key = spec?.key || '';
  requireValid(input && (header ? typeof key === 'string' && key.trim() && key.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(key) : !key));
  const { app, preview } = await mcp.discover(input, callback(env), context);
  requireValid(app && spec.revision === preview.revision &&
    (preview.mode === 'register' ? spec.register === true : preview.mode === 'registered' && spec.register === false));
  return { ...app, header, gatewayKey: key, enabledTools: input.enabledTools || [],
    disabledTools: input.disabledTools || [], needsRegistration: preview.mode === 'register' };
}

function headers(grant) {
  const app = grant.application;
  return { Authorization: 'Bearer ' + grant.accessToken, ...(app.header ? { [app.header]: app.gatewayKey } : {}) };
}

function credentials(spec, grant, include) {
  const app = grant.application;
  if (app.family === 'linear') return linear.credentials(spec);
  if (app.family === 'api') {
    requireValid(api.match(spec, app));
    // The desktop exchanges and refreshes tokens. A resource request never needs the OAuth application secret.
    return { ...spec, oauth: undefined, env: { ...spec.env, [app.clientSecretKey]: '',
      [app.tokenField]: include ? grant.accessToken : '' } };
  }
  requireValid(app.family === 'mcp' && spec.type === 'http' && spec.approvedTarget === app.resource &&
    spec.url === app.resource && (!spec.templateKey || spec.templateKey === grant.provider) &&
    !spec.command && !spec.args?.length && !spec.apiDefinition && !spec.disabledTools?.length &&
    [spec.headers, spec.keycloak, spec.env].every(obj => !Object.keys(obj || {}).length) &&
    Array.isArray(spec.enabledTools) && spec.enabledTools.length > 0 &&
    spec.enabledTools.every(name => grant.reviewed?.some(tool => tool.name === name)));
  // The managed-looking key is for the existing setup UI only. The trusted
  // directory always routes this registration to a device-local HTTP worker.
  return { ...spec, oauth: undefined, templateKey: '', headers: include ? headers(grant) : {} };
}

async function tokens(app, fields, previous, context) {
  const driver = { api, linear, mcp }[app.family];
  return driver.exchange(app, fields, previous, context);
}

async function refresh(grant, force, context) {
  if (grant.application.family === 'linear') {
    const app = linear.application(context.env, callback(context.env));
    requireValid(app.clientId === grant.application.clientId && app.redirectUri === grant.application.redirectUri);
  }
  if (!force && grant.accessToken && grant.expiresAt > Date.now() + (grant.refreshToken ? 60000 : 0)) return grant;
  requireValid(grant.refreshToken);
  const value = await tokens(grant.application, {
    grant_type: 'refresh_token', refresh_token: grant.refreshToken,
  }, grant, context);
  return { ...grant, ...value };
}

module.exports = { personal, policy, addresses, providers, discover, application, credentials, headers,
  register: mcp.register, tokens, refresh };
