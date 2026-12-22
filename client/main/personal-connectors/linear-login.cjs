'use strict';

// Use the same fixed, read-only resource as the Runner's Linear adapter.
// A desktop must have its own registered public client; never borrow a Hub callback.
const { failure } = require('./oauth-provider.cjs');
const mcp = require('./mcp-oauth.cjs');
const issuer = 'https://mcp.linear.app';
const resource = issuer + '/mcp/readonly';
const tools = ['get_viewer', 'list_teams', 'list_issues'];

function application(env, redirectUri) {
  const clientId = env.SODUWORK_CONNECTOR_LINEAR_CLIENT_ID;
  if (!clientId || !/^[a-zA-Z0-9._~-]{1,256}$/.test(clientId)) throw failure();
  return { family: 'linear', clientId, redirectUri, issuer, resource, scopes: ['read'], requested: ['read'],
    requireIssuer: true, authorization: issuer + '/authorize', token: issuer + '/token', identity: '', protected: true };
}

function credentials(spec) {
  const enabledTools = spec.enabledTools?.length ? spec.enabledTools : tools;
  if (spec.type !== 'stdio' || spec.templateKey !== 'connector-linear' || spec.approvedTarget !== spec.templateKey ||
      spec.env?.LINEAR_API_KEY || spec.env?.ALLOW_WRITES === 'true' || spec.apiDefinition || spec.url ||
      Object.keys(spec.headers || {}).length || !Array.isArray(enabledTools) ||
      !enabledTools.every(name => tools.includes(name))) throw failure();
  return { ...spec, enabledTools, oauth: undefined, env: { LINEAR_API_KEY: '', ALLOW_WRITES: 'false' } };
}

async function exchange(app, fields, previous, context) {
  const tokens = await mcp.exchange({ ...app, family: 'mcp' }, fields,
    previous && { ...previous, subject: '' }, context);
  let subject;
  try {
    subject = await context.identify(tokens.accessToken, context.signal);
  } catch {
    if (previous && tokens.refreshToken !== previous.refreshToken)
      await context.savePending?.({ ...previous, refreshToken: tokens.refreshToken, accessToken: '', expiresAt: 0 });
    throw failure('temporary');
  }
  if (typeof subject !== 'string' || !/^[a-zA-Z0-9_-]{1,128}:[a-zA-Z0-9_-]{1,128}$/.test(subject) ||
      previous && previous.subject !== subject) throw failure();
  return { ...tokens, subject };
}

module.exports = { application, credentials, exchange, resource };
