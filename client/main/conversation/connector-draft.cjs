'use strict';

const path = require('node:path');
const metadata = require('./metadata-snapshot.cjs');
const credentials = require('../../core/creation-credentials');
const configurations = new WeakMap();
const maxBytes = 1024 * 1024;
const revision = /^[a-f0-9]{64}$/;

// Older Studio versions only described login requirements in prose. A hint can
// require a Hub policy, but can never provide an issuer, login URL or grant.
function httpAuthHint(row) {
  if (row.type !== 'http') return;
  if (row.authHint) return row.authHint;
  const description = row.description || '';
  const login = /\b(?:keycloak|oidc|oauth(?:2(?:\.0)?)?|sso|pkce|openid connect)\b|单点登录|网页登录|浏览器登录|授权码登录/i;
  if (!login.test(description)) return;
  const alternative = /\b(?:no|not|without|optional|or|instead)\b|无[需须]|不(?:需要|要求|支持|使用)|可选|或者?|二选一/i;
  const mixed = /(?:api[ _-]?key|固定密钥|静态凭据)/i.test(description) &&
    (!Object.keys(row.headers).some(name => name.toLowerCase() === 'authorization') || /[;；]/.test(description));
  return alternative.test(description) || mixed ? 'ask' : 'login';
}

function prepare(bytes) {
  // The compiler is bundled with the client. Never load code from a conversation.
  const root = process.resourcesPath && !process.defaultApp ? process.resourcesPath : path.resolve(__dirname, '../../..');
  const studio = require(path.join(root, 'skills/mcp-studio/scripts/mcp-config.cjs'));
  const doc = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!doc?.mcpServers || Object.keys(doc).length !== 1 || Object.keys(doc.mcpServers).length !== 1) return;
  const [name, input] = Object.entries(doc.mcpServers)[0];
  if (input?.enabled !== false || ['headers', 'http_headers', 'env'].some(key =>
    Object.values(input[key] || {}).some(value => value !== ''))) return;
  const { servers, report } = studio.normalize(doc);
  if (report.requiresAdminReview.length) return;
  const row = servers[name];
  const authHint = httpAuthHint(row);
  delete row.authHint;
  delete row.description;
  const template = row.command === 'soduwork-connector' ? studio.catalog().find(entry => entry.id === row.args[0]) : null;
  const url = row.url || row.apiDefinition?.baseUrl;
  if (url && new URL(url).search) return;
  const tools = (template?.tools || row.apiDefinition?.tools || []).filter(tool => !row.disabledTools.includes(tool.name) &&
    (!row.enabledTools.length || row.enabledTools.includes(tool.name)));
  const schemes = Object.values(row.apiDefinition?.securitySchemes || {});
  const authentication = schemes.some(scheme => scheme.type === 'oauth2' || scheme.flow) ? 'oauth' :
    Object.keys(row.headers || {}).length ? 'headers' : report.requiredCredentials.length ? 'fields' : '';
  const summary = { name, target: url ? new URL(url).host : template.name, authentication,
    ...(authHint ? { authHint } : {}),
    type: template ? 'template' : row.apiDefinition ? 'api' : 'http',
    requiredFields: report.requiredCredentials.length, reads: tools.filter(tool => tool.readOnly).length,
    writes: tools.filter(tool => !tool.readOnly).length };
  const text = JSON.stringify({ mcpServers: servers });
  if (Buffer.byteLength(text) > maxBytes || credentials.contains(text) ||
      /(?:sk|pk|pat|ghp|glpat)-[a-z0-9_-]{12,}|(?:token|password|secret|api.?key)\s*[:=]\s*[^\s"]{8,}/i.test(text)) return;
  return { summary, text };
}

async function annotate(items, readers) {
  // A more recent Studio output supersedes prior confirmations, including when
  // the replacement is malformed. Never infer provenance from a file name alone.
  const drafts = items.filter(item => item.historicalSource?.connectorDigest && Number.isSafeInteger(item.userMessageIndex));
  if (!drafts.length) return;
  const latest = Math.max(...drafts.map(item => item.userMessageIndex));
  const current = drafts.filter(item => item.userMessageIndex === latest);
  if (current.length !== 1) return;
  if (items.some(item => item.relative === current[0].relative && item.userMessageIndex > latest)) return;
  const [item] = current, source = item.historicalSource, reader = readers.get(item);
  if (!reader || item.userMessageIndex < 0 || source.userMessageIndex !== item.userMessageIndex ||
      !source.completedTurn || source.failedTurn || source.requirementTurn || source.turnId !== item.turnId ||
      source.connectorDigest !== item.versionHash || !revision.test(item.versionHash) ||
      path.basename(item.relative) !== 'mcp-config.json' || item.size > maxBytes) return;
  try {
    if (!reader.verify(item.path)) return;
    const file = await metadata.readAsync(reader.rootFor?.(item) || reader.root, item.path, { maxBytes, singleLink: true });
    if (file.revision !== item.versionHash || !reader.verify(item.path, file.stat)) return;
    const result = prepare(file.bytes);
    if (!result) return;
    await reader.authorize();
    configurations.set(item, result.text);
    item.connectorDraft = result.summary;
  } catch { /* Unavailable, invalid or untrusted files get no connection action. */ }
}

async function read(session, ref, target, expected) {
  if (typeof ref !== 'string' || typeof target !== 'string' || typeof expected !== 'string' ||
      !/^version:[a-f0-9]{64}$/.test(target) || !revision.test(expected)) return;
  const handle = session.get(ref);
  const active = () => handle && session.get(ref) === handle && !handle.taskRef && !handle.historyPreview &&
    !handle.readOnly && !handle.inFlight?.();
  if (!active()) return;
  const snapshot = await require('./artifact-runtime').viewSnapshotAsync(handle);
  const item = snapshot?.items.find(row => row.artifactId === target && row.versionHash === expected && configurations.has(row));
  if (item && active()) {
    const { name, authHint } = item.connectorDraft;
    return { ok: true, name, text: configurations.get(item), ...(authHint ? { authHint } : {}) };
  }
}

module.exports = { read, annotate, prepare };
