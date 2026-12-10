'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { accountScopeKey, fetchWithDeviceAuthRetry } = require('./device-auth-request');

async function submit({ app, identityOf, fetchImpl, access, signArchive }, pluginId, options) {
  const personal = require('./personal-plugins');
  const identity = await identityOf(app);
  if (!identity?.session || !identity.hub) throw Error('请登录后再提交审核');
  async function check() {
    await access.ids([pluginId], 'edit');
    const current = await identityOf(app);
    if (current?.hub !== identity.hub || current?.clientId !== identity.clientId ||
        accountScopeKey(current) !== accountScopeKey(identity)) throw Error('当前账号已变化，请重新提交审核');
    const item = personal.get(app, pluginId);
    if (!options?.checksum || item.checksum !== options.checksum) throw Error('应用版本已变化，请重新打开审核窗口');
  }
  await check();
  const draft = personal.exportDraft(app, pluginId);
  if (!Object.keys(draft.sharedMedia || {}).length) throw Error('应用没有待发布的共享媒体');
  const publisher = personal.publisherIdentity(app).identity;
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sw-app-publication-'));
  const archive = path.join(directory, 'application.soduwork-plugin');
  try {
    await personal.writeArchive(app, archive, draft, checksum => signArchive(draft, publisher, checksum));
    await check();
    const form = new FormData();
    form.append('metadata', JSON.stringify({ publisher, visibility: options.visibility,
      userIds: options.userIds, orgUnitIds: options.orgUnitIds, sourcePluginId: draft.sourcePluginId }));
    form.append('file', await fs.openAsBlob(archive, { type: 'application/zip' }), draft.key + '-' + draft.version + '.soduwork-plugin');
    const url = identity.hub.replace(/\/+$/, '') + '/api/v1/plugins/personal-publish/archive';
    const result = await fetchWithDeviceAuthRetry(identity, url, { method: 'POST', body: form,
      redirect: 'error', signal: AbortSignal.timeout(15 * 60 * 1000) }, fetchImpl);
    if (!result.ok) {
      const detail = (await result.json().catch(() => ({}))).detail;
      throw Error(typeof detail === 'string' ? detail : '应用提交审核失败 (HTTP ' + result.status + ')');
    }
    return await result.json();
  } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
}
module.exports = { submit };
