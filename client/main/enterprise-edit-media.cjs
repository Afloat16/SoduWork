'use strict';
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { fetchWithDeviceAuthRetry, accountScopeKey, grantLifetime } = require('./device-auth-request');
const contract = require('../core/plugin-shared-media.cjs');

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,64}$/.test(id);
}

async function hydrate({ app, identityOf, fetchImpl, allowInline = false }, pluginId, versionId) {
  if (!validId(pluginId) || (versionId !== undefined && !validId(versionId)))
    throw Error('请选择有效的企业插件版本');
  const identity = await identityOf?.(app);
  if (!identity?.hub || !identity.clientId || !identity.session) throw Error('请先登录以编辑企业插件');
  const active = grantLifetime(identity), deadline = AbortSignal.timeout(10 * 60 * 1000);
  const signal = active ? AbortSignal.any([active, deadline]) : deadline;
  async function owner() {
    signal.throwIfAborted();
    const current = await identityOf(app);
    if (current?.hub !== identity.hub || current?.clientId !== identity.clientId ||
        accountScopeKey(current) !== accountScopeKey(identity)) throw Error('账号已变化，请重新打开编辑器');
  }
  const base = identity.hub.replace(/\/+$/, '') + '/api/v1/plugins/' + encodeURIComponent(pluginId);
  async function get(endpoint, method = 'GET') {
    await owner();
    const response = await fetchWithDeviceAuthRetry(identity, base + endpoint, { method, redirect:'error', signal }, fetchImpl);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error('企业插件版本或编辑权限已变化 (' + response.status + ')');
    }
    return response;
  }
  const meta = await get('/draft');
  const parts = [];
  let length = 0;
  for await (const chunk of meta.body) {
    if ((length += chunk.length) > 24 * 1024 * 1024) throw Error('企业插件草稿超过大小限制');
    parts.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(parts).toString('utf8'));
  const body = result?.draft;
  if (!validId(result?.versionId) || (versionId && result.versionId !== versionId) ||
      result.pluginId !== pluginId || body?.sourcePluginId !== pluginId || body.template !== 'app')
    throw Error('企业插件版本已变化，请刷新后重试');
  versionId = result.versionId;
  require('./personal-plugins').build(body);
  const entries = Object.entries(contract.normalize(body.sharedMedia));
  if (!entries.length) {
    // The app editor also accepts drafts whose resources are entirely inline.
    // A version-pinned media request must still reject a missing manifest.
    if (!allowInline) throw Error('企业插件共享媒体清单已变化');
    await owner();
    return result;
  }
  const endpoint = name => '/versions/' + encodeURIComponent(versionId) + '/edit-media/' +
    name.split('/').slice(1).map(encodeURIComponent).join('/');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-edit-'));
  try {
    for (const [name, row] of entries) {
      const file = path.join(folder, name);
      await fs.mkdir(path.dirname(file), { recursive:true });
      const out = await fs.open(file, 'wx', 0o600);
      try {
        const remote = await get(endpoint(name));
        const hash = crypto.createHash('sha256');
        let received = 0;
        for await (const chunk of remote.body) {
          signal.throwIfAborted();
          if ((received += chunk.length) > row.size) throw Error('企业媒体大小超过已授权的版本');
          hash.update(chunk);
          await out.writeFile(chunk);
        }
        if (received !== row.size || hash.digest('hex') !== row.sha256) throw Error('企业媒体与源版本的摘要不一致');
      } finally { await out.close(); }
    }
    await get(endpoint(entries[0][0]), 'HEAD');
    await owner();
    await require('./app-resource-cache.cjs').request({ action:'stage-edit-media', profile:app.getPath('userData'),
      folder, key:body.key, sourcePluginId:pluginId, sharedMedia:body.sharedMedia });
    await owner();
    return result;
  } finally { await fs.rm(folder, { recursive:true, force:true }); }
}
module.exports = { hydrate };
