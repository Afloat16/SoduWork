'use strict';
const { connectionScope } = require('../platform-connections/runtime.cjs');
const { create } = require('./directory.cjs');
const { changed } = require('./vault.cjs');
const leases = require('./lease.cjs');
let installed;

function localRows(identity) {
  return installed ? installed.list(identity, true) : [];
}

function merge(identity, catalog) {
  if (!installed) return catalog;
  const local = localRows(identity);
  if (!local.length) return catalog;
  const old = catalog.personal.filter(row => !local.some(item => item.id === row.id &&
    item.id.startsWith('soduwork-feishu-') && item.name === row.name)).map(row => ({ ...row, storage: 'hub' }));
  // A duplicated identity cannot be resolved by choosing the first row.
  if (local.some(item => old.some(row => row.id === item.id))) throw Error(changed);
  return { ...catalog, personal: [...local, ...old] };
}

function forTurn(identity, directory, choice, operationId) {
  if (choice.kind !== 'personal' || !installed) return;
  const local = localRows(identity).find(row => row.id === choice.id);
  const selected = directory.personal.find(row => row.id === choice.id);
  if (!local && selected?.storage !== 'local') return;
  if (!local || selected?.storage !== 'local' || local.readRevision !== choice.revision) throw Error(changed);
  return leases.grant(installed, identity, local, choice, operationId);
}

async function probe(identity, row, signal) {
  if (!installed || !localRows(identity).some(item => item.id === row.id && item.readRevision === row.readRevision))
    throw Error(changed);
  try {
    return await installed.invoke(identity, { id: row.id, server: row.name, revision: row.readRevision, mode: 'read' },
      { action: 'probe' }, signal);
  } catch (error) {
    if (error.code === 'needs_auth') return { ok: false, connectionState: 'needs_auth' };
    throw error;
  }
}

function pluginLease(identity, rows, authorize) {
  const live = localRows(identity);
  const actual = rows.map(row => {
    const current = live.find(item => item.id === row.id && item.readRevision === row.readRevision);
    if (!current || current.name !== row.name || !current.readAvailable || current.oauth) throw Error(changed);
    return current;
  });
  return leases.plugin(installed, identity, actual, authorize);
}

function install({ app, ipcMain, safeStorage, identityOf, shell, oauth, run }) {
  oauth ||= require('./oauth.cjs').create({ openExternal: url => shell.openExternal(url),
    identify: (accessToken, signal) => (run || require('./runner.cjs').run)(app,
      { action: 'linear-identity', accessToken }, signal) });
  const service = installed = create({ app, identityOf, safeStorage, oauth, run });
  app.once?.('before-quit', () => oauth.close());
  ipcMain.handle('personal-connector', async (event, action, input, expected) => {
    if (!require('../platform-connections/index.cjs').trustedSender(event) ||
        event.sender.mainFrame && event.senderFrame !== event.sender.mainFrame) throw Error('只允许桌面客户端访问');
    const identity = await identityOf(app);
    const owner = connectionScope(identity);
    if (expected?.clientId !== identity.clientId || expected?.hub !== identity.hub ||
        !expected.uid || expected.uid !== require('../device-auth-request').accountId(identity)) throw Error(changed);
    if ([input?.server?.id, input?.id].some(id => String(id || '').startsWith('soduwork-feishu-')) &&
        ['save', 'name', 'probe', 'delete'].includes(action)) throw Error('请通过平台账号管理飞书连接');
    const result = await service.manage(identity, action, input);
    if (owner !== connectionScope(await identityOf(app))) throw Error(changed);
    return result;
  });
  return service;
}

module.exports = { install, merge, localRows, forTurn, probe, pluginLease, current: () => installed };
