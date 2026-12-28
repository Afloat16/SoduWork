'use strict';

const { isTrusted } = require('./access-control/preferences');
const { accountId } = require('./device-auth-request');
const personalSkills = require('./conversation/personal-skills.cjs');

// Resolve the signed-in desktop account from local state. A package review
// must never start a network session or accept credentials from the renderer.
function localIdentity(app) {
  const auth = require('./device-auth');
  if (!auth.localOwner(app)) throw Error('请先登录本机 SoduWork');
  return auth.requestAdmission(app, auth.identity(app)).identity;
}

function install({ app, ipcMain, identityOf = localIdentity, trusted = isTrusted }) {
  ipcMain.handle('personal-skill', (event, action, input, owner) => {
    if (!trusted(event)) throw Error('无权访问本机技能');
    const identity = identityOf(app);
    if (!owner?.uid || owner.uid !== accountId(identity) || owner.clientId !== identity.clientId ||
        owner.hub !== identity.hub) throw Error('当前账号或设备已切换，请重新打开后再操作');
    const store = personalSkills.create({ app, identity });
    switch (action) {
      case 'list': return store.list(input?.verifyName);
      case 'preflight': return store.preflight(input.bytes, input.filename);
      case 'preview': return store.preview(input.bytes, input.path, input.offset);
      case 'install': return store.install(input.bytes, input.checksum, input.previous);
      case 'create': return store.createSkill(input);
      case 'details': return store.details(input.name);
      case 'content': return store.content(input.name, input.checksum, input.path, input.offset);
      case 'download': return store.download(input.name, input.checksum, input.path);
      case 'enable': return store.setEnabled(input.names, input.visibleNames);
      case 'remove': return store.remove(input.name, input.checksum);
      default: throw Error('不支持的本机技能操作');
    }
  });
}

module.exports = { install };
