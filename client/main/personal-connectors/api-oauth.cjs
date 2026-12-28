'use strict';
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { failure } = require('./oauth-provider.cjs');
const transport = require('./oauth-transport.cjs');

function check(condition) {
  if (!condition) throw failure();
}

function definition(source) {
  // Resolve only the product's compiler. Never load code from the imported
  // document or an installed user skill, including in a packaged app.
  const root = process.versions.electron && require('electron').app.isPackaged
    ? path.join(process.resourcesPath, 'skills') : path.resolve(__dirname, '../../../skills');
  try {
    return require(path.join(root, 'mcp-tools/connectors/api-definition.cjs')).compile(source);
  } catch { throw failure(); }
}

function credential(value) {
  return typeof value === 'string' && value.trim() && value.length <= 4096 &&
    value !== '••••' && !/[\x00-\x1f\x7f]/.test(value);
}

function application(spec, redirectUri) {
  check(typeof redirectUri === 'string');
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/$/.exec(redirectUri)?.[1]);
  check(port >= 1024 && port <= 65535 && typeof spec?.id === 'string' && spec.id.trim() && spec.id.length <= 36 &&
    spec.type === 'stdio' && spec.command === 'soduwork-api' && Array.isArray(spec.args) && !spec.args.length &&
    !spec.url && !Object.keys(spec.headers || {}).length && !Object.keys(spec.keycloak || {}).length &&
    (!spec.oauth || spec.oauth.provider === 'api') && spec.approved === true &&
    [undefined, '', 'false'].includes(spec.env?.ALLOW_WRITES));
  const compiled = definition(spec.apiDefinition);
  const target = 'api:' + compiled.id;
  check(spec.approvedTarget === target && (!spec.templateKey || spec.templateKey === target) &&
    compiled.baseUrl.startsWith('https://'));
  const schemes = Object.entries(compiled.securitySchemes).filter(([, auth]) => auth.flow === 'authorizationCode');
  check(schemes.length === 1);
  const [scheme, auth] = schemes[0];
  transport.publicUrl(auth.authorizationUrl);
  transport.publicUrl(auth.tokenUrl);
  const clientId = spec.env?.[auth.clientIdKey], clientSecret = spec.env?.[auth.clientSecretKey] || '';
  check(credential(clientId) && (auth.tokenAuth === 'none' ? !clientSecret : credential(clientSecret)));
  const { enabledTools = [], disabledTools = [] } = spec;
  for (const list of [enabledTools, disabledTools])
    check(Array.isArray(list) && list.length <= 100 && list.every(name => typeof name === 'string' && name && name === name.trim()));
  check(!enabledTools.some(name => disabledTools.includes(name)));
  const tools = compiled.tools.filter(tool => tool.readOnly === true && ['GET', 'HEAD'].includes(tool.method) &&
    (!enabledTools.length || enabledTools.includes(tool.name)) && !disabledTools.includes(tool.name));
  const protectedTools = tools.filter(tool => Object.hasOwn(tool.security, scheme));
  const scopes = [...new Set(protectedTools.flatMap(tool => tool.security[scheme]))].sort();
  check(protectedTools.length && scopes.join(' ').length <= 4096);
  return { family: 'api', provider: 'api', connectorId: spec.id, port, redirectUri, clientId, clientSecret,
    authorization: auth.authorizationUrl, token: auth.tokenUrl, tokenAuth: auth.tokenAuth,
    tokenField: auth.tokenKey, clientSecretKey: auth.clientSecretKey, scheme, definitionId: compiled.id,
    scopes, requested: [...scopes], tools: tools.map(tool => tool.name) };
}

function match(spec, app) {
  try {
    if (spec.id !== app.connectorId || spec.approvedTarget !== 'api:' + app.definitionId) return false;
    const env = { ...spec.env };
    if (env[app.clientSecretKey] === '••••') env[app.clientSecretKey] = app.clientSecret;
    const current = application({ ...spec, env }, app.redirectUri);
    // A narrower selection may reuse consent. New tools need consent even
    // when they happen to share their scopes with an existing operation.
    return ['family', 'provider', 'definitionId', 'scheme', 'clientId', 'clientSecret', 'authorization', 'token',
      'tokenAuth', 'tokenField', 'clientSecretKey'].every(key => app[key] === current[key]) &&
      current.scopes.every(scope => app.scopes.includes(scope)) && current.tools.every(tool => app.tools.includes(tool));
  } catch { return false; }
}

function token(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\s\x00-\x1f\x7f]/.test(value);
}

function sameScopes(scopes, expected) {
  return Array.isArray(scopes) && scopes.length === expected.length && expected.every(scope => scopes.includes(scope));
}

function grant(app, fields, previous) {
  if (previous) {
    if (previous.application) check(isDeepStrictEqual(app, previous.application));
    check(fields.grant_type === 'refresh_token' && token(previous.refreshToken) &&
      fields.refresh_token === previous.refreshToken && sameScopes(previous.scopes, app.scopes));
    return new URLSearchParams({ grant_type: 'refresh_token', refresh_token: previous.refreshToken });
  }
  check(fields.grant_type === 'authorization_code' && token(fields.code) && fields.redirect_uri === app.redirectUri &&
    typeof fields.code_verifier === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(fields.code_verifier));
  return new URLSearchParams({ grant_type: 'authorization_code', code: fields.code,
    redirect_uri: app.redirectUri, code_verifier: fields.code_verifier });
}

async function exchange(app, fields, previous, { request = transport.request, signal } = {}) {
  check(app?.family === 'api' && fields && !signal?.aborted);
  const body = grant(app, fields, previous);
  const headers = { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' };
  if (app.tokenAuth === 'client_secret_basic') {
    const encode = value => new URLSearchParams({ v: value }).toString().slice(2);
    headers.Authorization = 'Basic ' + Buffer.from(encode(app.clientId) + ':' + encode(app.clientSecret)).toString('base64');
  } else {
    check(['client_secret_post', 'none'].includes(app.tokenAuth));
    body.set('client_id', app.clientId);
    if (app.tokenAuth === 'client_secret_post') body.set('client_secret', app.clientSecret);
  }
  let response;
  try {
    response = await request(app.token, { method: 'POST', headers, body: body.toString(), signal });
  } catch (error) { throw failure(error?.code === 'needs_auth' ? 'needs_auth' : 'temporary'); }
  const { status, data } = response || {};
  if (signal?.aborted || status >= 500 || status === 429 || ['temporarily_unavailable', 'server_error'].includes(data?.error))
    throw failure('temporary');
  check(status === 200 && data && !Object.hasOwn(data, 'error') && typeof data.token_type === 'string' &&
    /^bearer$/i.test(data.token_type) && token(data.access_token));
  const ttl = typeof data.expires_in === 'string' && /^\d+$/.test(data.expires_in) ? Number(data.expires_in) : data.expires_in;
  check(Number.isSafeInteger(ttl) && ttl >= 1 && ttl <= 2678400);
  // A missing scope retains the requested set. Explicit grants must match it.
  if (Object.hasOwn(data, 'scope')) check(typeof data.scope === 'string' &&
    sameScopes(data.scope.split(/\s+/).filter(Boolean), app.scopes));
  const refreshToken = Object.hasOwn(data, 'refresh_token') ? data.refresh_token : previous?.refreshToken || '';
  check(token(refreshToken) || !previous && !Object.hasOwn(data, 'refresh_token'));
  // A generic OAuth authorization code conveys no verified account identity.
  return { accessToken: data.access_token, refreshToken, expiresAt: Date.now() + ttl * 1000, scopes: app.scopes, subject: '' };
}

module.exports = { application, match, exchange };
