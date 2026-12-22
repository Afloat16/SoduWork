'use strict';

const crypto = require('node:crypto');
const transport = require('./oauth-transport.cjs');
const { failure } = require('./oauth-provider.cjs');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const publicClient = value => typeof value === 'string' && /^[a-zA-Z0-9._~-]{1,256}$/.test(value);
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const validText = (value, n) => typeof value === 'string' && value.length > 0 && value.length <= n &&
  !/[\x00-\x1f\x7f]/.test(value);

function check(ok) {
  if (!ok) throw failure();
}

function list(values, max, valid) {
  check(Array.isArray(values) && values.length <= max && new Set(values).size === values.length &&
    values.every(value => typeof value === 'string' && valid.test(value)));
  return values;
}

const scopes = values => list(values, 32, /^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/);
const subset = (requested, granted) => requested.every(value => granted.includes(value));
const endpoint = value => transport.publicUrl(value);

function withinIssuer(issuer, value) {
  const root = endpoint(issuer), target = endpoint(value);
  check(target.origin === root.origin && target.pathname.startsWith(root.pathname.replace(/\/$/, '') + '/') &&
    !/[%;]|\/\//.test(target.pathname));
  return value;
}

function callback(value, suffix = '') {
  const match = typeof value === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/([a-f0-9]*)$/.exec(value);
  check(match && Number(match[1]) >= 1024 && Number(match[1]) <= 65535 && match[2] === suffix);
}

function checkApplication(app) {
  check(app?.family === 'mcp' && typeof app.requireIssuer === 'boolean');
  endpoint(app.resource);
  withinIssuer(app.issuer, app.authorization);
  withinIssuer(app.issuer, app.token);
  if (app.identity) withinIssuer(app.issuer, app.identity);
  scopes(app.scopes);
  callback(app.redirectUri, app.requireIssuer ? '' : digest(app.issuer));
}

async function send(context, url, options) {
  const { request = transport.request, signal } = context;
  try {
    signal?.throwIfAborted();
    const reply = await request(url, { method: 'GET', ...options, signal });
    signal?.throwIfAborted();
    if (!reply || reply.status >= 500 || [408, 429].includes(reply.status) ||
        ['temporarily_unavailable', 'server_error'].includes(reply.data?.error)) throw failure('temporary');
    return reply;
  } catch (error) {
    throw failure(error?.code === 'needs_auth' ? 'needs_auth' : 'temporary');
  }
}

async function documentAt(context, urls) {
  for (const url of new Set(urls)) {
    const { status, data } = await send(context, url);
    if (status === 404) continue;
    check(status === 200 && object(data) && !('error' in data));
    return data;
  }
  return null;
}

// Split combined challenges only at unquoted commas. A Digest or Basic realm
// must never influence the resource metadata location or requested scopes.
function bearerHints(value) {
  check(typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value));
  const hints = {};
  let start = 0, quoted = false, bearer = false, seen = false;
  for (let i = 0; i <= value.length; i++) {
    if (quoted && value[i] === '\\') { i++; continue; }
    if (value[i] === '"') quoted = !quoted;
    if (quoted || (i < value.length && value[i] !== ',')) continue;
    let part = value.slice(start, i).trim();
    start = i + 1;
    const scheme = /^([\w-]+)(?: +|$)/.exec(part);
    if (scheme && !part.slice(scheme[0].length).startsWith('=')) {
      bearer = scheme[1].toLowerCase() === 'bearer';
      check(!bearer || !seen);
      if (bearer) seen = true;
      part = part.slice(scheme[0].length);
    }
    if (!bearer || !part) continue;
    const entry = /^([\w-]+) *= *(?:"([^"\\]+)"|([!#$%&'*+.^_~|a-zA-Z0-9-]+))$/.exec(part);
    check(entry);
    const key = entry[1].toLowerCase();
    if (key !== 'scope' && key !== 'resource_metadata') continue;
    check(!Object.hasOwn(hints, key));
    hints[key] = entry[2] || entry[3];
  }
  check(!quoted);
  return hints;
}

function supports(values, expected) {
  return Array.isArray(values) && values.every(item => typeof item === 'string') && values.includes(expected);
}

async function protectedResource(context, url) {
  const target = endpoint(url);
  const result = await send(context, url, { headers: { Accept: 'text/event-stream' } });
  check(result.status < 300 || [400, 401, 403, 404, 405, 406].includes(result.status));
  const hints = bearerHints(result.status === 401 ? result.headers?.['www-authenticate'] || '' : '');
  const base = target.origin + '/.well-known/oauth-protected-resource';
  const hint = hints.resource_metadata;
  if (hint) check(endpoint(hint).origin === target.origin);
  const doc = await documentAt(context, hint ? [hint] : [base + target.pathname.replace(/\/$/, ''), base]);
  if (hint) check(doc);
  const issuers = doc?.authorization_servers;
  if (doc) {
    check(doc.resource === url && Array.isArray(issuers) && issuers.length >= 1 && issuers.length <= 8 &&
      issuers.every(value => validText(value, 256) && endpoint(value)) &&
      (!('bearer_methods_supported' in doc) || supports(doc.bearer_methods_supported, 'header')));
    if ('scopes_supported' in doc) scopes(doc.scopes_supported);
  }
  return { doc, suggested: scopes(hints.scope ? hints.scope.split(' ') : []) };
}

async function metadata(context, issuer) {
  const root = endpoint(issuer);
  const base = root.origin + '/.well-known/';
  const path = root.pathname.replace(/\/$/, '');
  const server = await documentAt(context, [base + 'oauth-authorization-server' + path,
    base + 'openid-configuration' + path, root.origin + path + '/.well-known/openid-configuration']);
  check(server && server.issuer === issuer && supports(server.code_challenge_methods_supported, 'S256') &&
    supports(server.response_types_supported, 'code') &&
    (!('grant_types_supported' in server) || supports(server.grant_types_supported, 'authorization_code')));
  // Some issuers advertise only confidential-client methods. A registered
  // public PKCE client still never receives or sends a client secret.
  const methods = server.token_endpoint_auth_methods_supported;
  if (methods !== undefined) check(['none', 'client_secret_basic', 'client_secret_post'].some(m => supports(methods, m)));
  return server;
}

function pins(server, granted) {
  const issuer = server.issuer;
  return { authorization: withinIssuer(issuer, server.authorization_endpoint),
    token: withinIssuer(issuer, server.token_endpoint),
    identity: granted.includes('openid') && server.userinfo_endpoint ? withinIssuer(issuer, server.userinfo_endpoint) : '',
    requireIssuer: server.authorization_response_iss_parameter_supported === true };
}

function checkScopes(doc, suggested, requested) {
  check(subset(suggested, requested));
  if (doc?.scopes_supported?.length) check(subset(requested, doc.scopes_supported));
}

async function discover(input, redirectUri, context = {}) {
  const fields = ['url', 'website', 'issuer', 'clientId', 'header', 'scopes', 'enabledTools', 'disabledTools'];
  check(object(input) && Object.keys(input).every(key => fields.includes(key)));
  const { url, website = '', header = '', clientId = '', scopes: selected = [], enabledTools = [], disabledTools = [] } = input;
  let { issuer = '' } = input;
  check(validText(url, 400) && (issuer === '' || validText(issuer, 256) && endpoint(issuer)) &&
    (website === '' || validText(website, 400) && endpoint(website).origin === endpoint(url).origin) &&
    (clientId === '' || publicClient(clientId)) &&
    (header === '' || typeof header === 'string' && /^X-[a-z0-9_-]{1,61}$/i.test(header) &&
      !/^x-(?:forwarded|http|original|rewrite)-/i.test(header)));
  callback(redirectUri);
  for (const tools of [enabledTools, disabledTools]) list(tools, 100, /^[a-zA-Z0-9_.-]{1,128}$/);
  check(!enabledTools.some(name => disabledTools.includes(name)));
  scopes(selected);

  const { doc, suggested } = await protectedResource(context, url);
  const issuers = doc?.authorization_servers || [];
  const question = details => ({ preview: { source: 'local', redirectUri, ...details }, app: null });
  if (!issuer && issuers.length === 1) issuer = issuers[0];
  if (!issuer) return question({ mode: 'issuer', issuers });
  check(!doc || issuers.includes(issuer));
  const server = await metadata(context, issuer);
  let requested = selected.length ? selected : suggested;
  if (!requested.length) requested = doc?.scopes_supported || [];
  if (!requested.length && server.userinfo_endpoint && supports(server.scopes_supported, 'openid')) requested = ['openid'];
  check(requested.join(' ').length <= 4096);
  checkScopes(doc, suggested, requested);
  const endpoints = pins(server, requested);
  if (!endpoints.requireIssuer) redirectUri += digest(issuer);
  if (!requested.length && !doc) return question({ mode: 'scope', issuer });
  if (!selected.length && !suggested.length && requested.length > 1)
    return question({ mode: 'scope', issuer, scopeOptions: requested });

  const registration = !clientId && server.registration_endpoint ?
    withinIssuer(issuer, server.registration_endpoint) : '';
  if (!clientId && !registration) return question({ mode: 'client', issuer });
  const mode = clientId ? 'registered' : 'register';
  const app = { family: 'mcp', issuer, clientId, resource: url, protected: !!doc, scopes: [...requested],
    requested: [...requested], redirectUri, registration, ...endpoints };
  const revision = digest(JSON.stringify({ app, header, enabledTools, disabledTools }));
  const preview = { source: 'local', mode, revision, issuer, resource: url, clientId, redirectUri,
    authorizationUrl: app.authorization, scopes: [...requested] };
  return { preview, app };
}

async function register(app, context = {}) {
  checkApplication(app);
  check(!app.clientId && app.registration);
  const registration = withinIssuer(app.issuer, app.registration);
  const body = JSON.stringify({ client_name: 'SoduWork', redirect_uris: [app.redirectUri],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  const { status, data } = await send(context, registration,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  check(status === 201 && object(data) && !('error' in data) && !('client_secret' in data) && publicClient(data.client_id) &&
    data.token_endpoint_auth_method === 'none' && Array.isArray(data.redirect_uris) && data.redirect_uris.length === 1 &&
    data.redirect_uris[0] === app.redirectUri);
  return { ...app, clientId: data.client_id, registration: '' };
}

async function recheck(app, context = {}) {
  checkApplication(app);
  const { doc, suggested } = await protectedResource(context, app.resource);
  check(!!doc === app.protected && (!doc || doc.authorization_servers.includes(app.issuer)));
  checkScopes(doc, suggested, app.scopes);
  const next = pins(await metadata(context, app.issuer), app.scopes);
  check(Object.keys(next).every(key => next[key] === app[key]));
}

async function exchange(app, fields, previous, context = {}) {
  checkApplication(app);
  check(publicClient(app.clientId) && object(fields));
  const form = { client_id: app.clientId, resource: app.resource, grant_type: fields.grant_type };
  if (previous) {
    check(fields.grant_type === 'refresh_token' && validText(fields.refresh_token, 16384) &&
      fields.refresh_token === previous.refreshToken && Array.isArray(previous.scopes) &&
      previous.scopes.length === app.scopes.length && subset(app.scopes, previous.scopes));
    await recheck(app, context);
    form.refresh_token = previous.refreshToken;
  } else {
    check(fields.grant_type === 'authorization_code' && validText(fields.code, 8192) &&
      typeof fields.code_verifier === 'string' && /^[\w.~-]{43,128}$/.test(fields.code_verifier));
    Object.assign(form, { code: fields.code, code_verifier: fields.code_verifier, redirect_uri: app.redirectUri });
  }
  const started = Date.now();
  const { status, data } = await send(context, app.token, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  check(status === 200 && object(data) && !('error' in data) && (!('iss' in data) || data.iss === app.issuer) &&
    (!('resource' in data) || data.resource === app.resource) &&
    typeof data.token_type === 'string' && /^bearer$/i.test(data.token_type) &&
    validText(data.access_token, 16384) && /^[a-zA-Z0-9._~+/-]+={0,2}$/.test(data.access_token) &&
    (!('refresh_token' in data) || validText(data.refresh_token, 16384)));
  const ttl = typeof data.expires_in === 'string' && /^\d+$/.test(data.expires_in) ?
    Number(data.expires_in) : data.expires_in;
  check(Number.isInteger(ttl) && ttl >= 1 && ttl <= 2678400);
  if ('scope' in data) {
    check(typeof data.scope === 'string');
    const granted = scopes(data.scope ? data.scope.split(' ') : []);
    check(granted.length === app.scopes.length && subset(app.scopes, granted));
  }
  const refreshToken = data.refresh_token || previous?.refreshToken || '';
  let subject = '';
  if (app.identity) {
    try {
      const reply = await send(context, app.identity, { headers: { Authorization: 'Bearer ' + data.access_token } });
      check(reply.status === 200 && object(reply.data) && !('error' in reply.data) &&
        validText(reply.data.sub, 512) && reply.data.sub.trim());
      subject = reply.data.sub;
    } catch (error) {
      if (previous && error.code === 'temporary' && refreshToken !== previous.refreshToken)
        await context.savePending?.({ ...previous, accessToken: '', expiresAt: 0, refreshToken });
      throw error;
    }
  }
  if (previous) check(subject === previous.subject);
  const expiresAt = started + ttl * 1000;
  check(expiresAt > Date.now());
  return { accessToken: data.access_token, expiresAt, refreshToken, subject, scopes: [...app.scopes] };
}

module.exports = { discover, register, exchange, recheck };
