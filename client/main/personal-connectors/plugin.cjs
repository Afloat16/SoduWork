'use strict';

const directory = require('./index.cjs');
const { fetchWithDeviceAuthRetry } = require('../device-auth-request');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const reserved = new Set(['soduwork-media', 'soduwork-jiyong']);
const unavailable = () => Object.assign(Error('无法确认插件绑定的本机连接，请检查名称、权限和账号'), { status: 409 });

// A name-only plugin binding cannot borrow another account's grant or resolve
// a collision by dropping a disabled row. Pinned OAuth requires an explicit turn.
function match(identity, names) {
  const keys = new Set(names.map(name => name.toLowerCase()).filter(name => !reserved.has(name)));
  if (!keys.size) return;
  const hits = directory.localRows(identity).filter(row => keys.has(row.name.toLowerCase()));
  if (!hits.length) return;
  if (names.length !== keys.size || hits.length !== names.length ||
      new Set(hits.map(row => row.id)).size !== names.length) throw unavailable();
  return names.map(name => {
    const row = hits.find(item => item.name === name);
    if (!row?.id || !row.readRevision || row.enabled !== true || row.approved !== true ||
        row.readAvailable !== true || row.oauth) throw unavailable();
    return row;
  });
}

async function checkPlatform(identity, row, verify) {
  // An active desktop platform profile owns this proxy, never a connector name.
  if (require('../../core/connector-tags').kind(row) !== 'feishu') return;
  const platform = require('../platform-connections/feishu.cjs');
  if (!await platform.ownsActiveRegistration(identity, row, { verify }))
    throw Object.assign(Error('本机飞书连接已变化，请从平台账号重新连接后重试'), { status: 409 });
}

async function select(identity, names, { fetchImpl, signal, openingConnection, localBindings }) {
  // Check before lookup. An empty directory in another account must not
  // turn a local plugin binding into a remote grant for the same name.
  if (openingConnection && openingConnection !== connectionScope(identity)) throw unavailable();
  const rows = match(identity, names);
  // Only the open conversation/workflow remembers the origin. A deletion
  // must not silently redirect the next turn to a remote or replacement row.
  for (const name of names) {
    const previous = localBindings?.get(name.toLowerCase());
    if (previous && rows?.find(row => row.name === name)?.id !== previous) throw unavailable();
  }
  if (!rows) return;
  if (openingConnection === '') throw unavailable();
  await Promise.all(rows.map(row => checkPlatform(identity, row, true)));
  // Never send the local target to the Hub. Only check for conflicting names.
  const url = identity.hub.replace(/\/+$/, '') + '/api/v1/mcp-servers?conversation=true';
  let data, status;
  try {
    const response = await fetchWithDeviceAuthRetry(identity, url, { method: 'GET', redirect: 'error', signal }, fetchImpl);
    status = response.status;
    if (response.ok) data = await response.json();
  } catch { /* Discard transport and parsing errors that could contain service details. */ }
  if (!data && ![401, 403].includes(status)) throw Error('暂时无法核对后台连接器名称，请检查网络后重试');
  if (data?.conversationReads !== 1 || data.ok === false || !Array.isArray(data.company) || !Array.isArray(data.personal) ||
      [...data.company, ...data.personal].some(item => typeof item?.name !== 'string' || !item.name)) throw unavailable();
  const { company, personal } = directory.merge(identity, data);
  const all = [...company, ...personal];
  for (const row of rows) {
    const matches = all.filter(item => item.name.toLowerCase() === row.name.toLowerCase());
    if (company.some(item => item.id === row.id) || matches.length !== 1 ||
        matches[0].storage !== 'local' || matches[0].id !== row.id ||
        matches[0].readRevision !== row.readRevision) throw unavailable();
  }
  for (const row of rows) localBindings?.set(row.name.toLowerCase(), row.id);
  return rows;
}

async function lease(identity, rows, item, options, lifetime) {
  const owner = connectionScope(identity);
  const names = rows.map(row => row.name);
  if (!item?.checksum) throw unavailable();
  async function currentOwner() {
    const current = await options.identityOf(options.app);
    if (connectionScope(current) !== owner || current.hub !== identity.hub) throw unavailable();
    return current;
  }
  async function authorize(signal) {
    signal?.throwIfAborted();
    lifetime?.throwIfAborted();
    // Includes live source authorization for enterprise-derived local plugins.
    const { items } = await require('../personal-plugins').resolveForUse(options.app, [item.pluginId], {
      identityOf: currentOwner, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs,
    });
    const current = await currentOwner();
    signal?.throwIfAborted();
    lifetime?.throwIfAborted();
    if (items[0]?.checksum !== item.checksum || names.some(name => !items[0].capabilities.mcpServers.includes(name)))
      throw unavailable();
    const actual = match(current, names);
    if (!actual || actual.some((row, index) => row.id !== rows[index].id ||
        row.readRevision !== rows[index].readRevision)) throw unavailable();
    await Promise.all(actual.map(row => checkPlatform(current, row, false)));
    return current;
  }
  await authorize();
  return directory.pluginLease(identity, rows, authorize);
}

module.exports = { select, lease };
