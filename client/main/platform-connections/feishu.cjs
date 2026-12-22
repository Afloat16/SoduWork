'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { assertNoLinks } = require('../plugin-resources');
const runtime = require('./runtime.cjs');
const auth = require('./feishu-auth.cjs');
const lifecycle = require('./account-lifecycle.cjs');
const profiles = require('./profiles.cjs');
const refreshes = new Map();
const servers = new Map();
const starting = new Map();

function credentialFile(app, scope) {
  const p = runtime.paths(app, 'feishu', scope);
  const file = path.join(p.account, 'connection.json');
  assertNoLinks(p.root, file);
  return file;
}
function hasCredential(app, scope) {
  // Pre-profile installations may have only the encrypted app registration.
  const { account } = runtime.paths(app, 'feishu', scope);
  return fs.lstatSync(path.join(account, 'connection.json'), { throwIfNoEntry: false })?.isFile() === true;
}
function secureStorage(safeStorage) {
  if (!safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw Error('系统安全存储不可用，无法保存飞书连接');
  }
}
function read(app, scope, safeStorage, profile) {
  const file = credentialFile(app, scope);
  if (!fs.existsSync(file)) return null;
  secureStorage(safeStorage);
  try {
    const value = JSON.parse(safeStorage.decryptString(
      Buffer.from(JSON.parse(fs.readFileSync(file, 'utf8')).cipher, 'base64')));
    if ((profile && !profile.isDefault || Object.hasOwn(value, 'credentialScope')) && value.credentialScope !== scope) throw Error();
    delete value.credentialScope;
    return value;
  } catch (_) { throw Error('飞书连接凭据无法解密，请重新连接'); }
}
function save(app, scope, value, safeStorage) {
  secureStorage(safeStorage);
  const file = credentialFile(app, scope);
  const temp = file + '.' + crypto.randomBytes(6).toString('hex') + '.next';
  fs.writeFileSync(temp, JSON.stringify({
    cipher: safeStorage.encryptString(JSON.stringify({ ...value, credentialScope: scope })).toString('base64'),
  }), { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
async function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    const failed = error => { server.removeListener('listening', ready); reject(error); };
    const ready = () => { server.removeListener('error', failed); resolve(server.address().port); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen(port, '127.0.0.1');
  });
}
async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function verifyCredentials(appId, appSecret, fetchImpl = fetch) {
  if (!/^cli_[a-zA-Z0-9]{5,100}$/.test(appId) || !appSecret || appSecret.length > 512) {
    throw Error('请填写有效的飞书 App ID 和 App Secret');
  }
  let response, data;
  try {
    response = await fetchImpl('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    data = await response.json();
  } catch (_) { throw Error('暂时无法验证飞书应用，请检查网络后重试'); }
  if (!response.ok || data.code !== 0 || !data.tenant_access_token) {
    throw Error('飞书应用验证未通过，请检查 App ID、App Secret 和应用状态');
  }
  return true;
}
async function request(identity, method, route, body, headers = {}) {
  const local = require('../personal-connectors/index.cjs').current();
  if (local) return require('../personal-connectors/feishu.cjs').request(local, identity, method, route, body, headers);
  let response, data;
  try {
    response = await require('../device-auth-request').fetchWithDeviceAuthRetry(identity, identity.hub.replace(/\/+$/, '') + '/api/v1' + route, {
      method, headers: { ...headers, Authorization: 'Device ' + identity.session, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(40000),
    });
    data = await response.json();
  } catch (_) { throw Error('SoduWork 后台暂时无法连接，请恢复连接后重试'); }
  // Do not expose diagnostic responses that may reflect connection credentials.
  if (!response.ok || data.ok === false) {
    if (route === '/mcp-servers/upsert' && [404,405].includes(response.status))
      throw Error('当前 Hub 不支持单条连接更新，请升级 Hub 后再检查连接');
    if (method === 'DELETE' && response.status === 409) throw registrationConflict();
    if (route === '/mcp-servers/upsert' && response.status === 409)
      throw Error('连接已在其他位置修改，请刷新后再检查连接');
    if (route.endsWith('/tags') && response.status === 409)
      throw Error('连接标签已在其他位置修改，请刷新后重试');
    throw Error(route.endsWith('/probe')
      ? '飞书工具连接检查未通过，请确认本机 Runner 在线后重试'
      : 'SoduWork 连接设置保存失败，请检查登录状态与连接权限');
  }
  return data;
}
// Hub normalizes all MCP IDs to 36 characters; retain the IDs already saved by older clients.
function registrationId(scope) { return ('soduwork-feishu-' + scope).slice(0, 36); }
function scopedRegistration(id, scope) {
  const suffix = String(id).match(/([a-f0-9]{16,32})$/)?.[1];
  return Boolean(suffix && scope.startsWith(suffix));
}
function spec(scope, value, profile) {
  const url = 'http://127.0.0.1:' + value.port + '/mcp';
  return { id: registrationId(scope), name: profiles.registrationName(scope, profile), description: 'SoduWork 本机飞书个人账号连接',
    ...(profile?.recorded ? { tags: profile.tags } : {}),
    type: 'http', url, headers: { Authorization: 'Bearer ' + value.bearer },
    enabled: true, approved: true, approvedTarget: url, startupTimeoutSeconds: 20 };
}
async function registrationSnapshot(identity, scope, profile, restoring) {
  const current = await request(identity, 'GET', '/mcp-servers');
  if (!Array.isArray(current.personal) || !Array.isArray(current.company)) throw Error('无法确认现有连接，请刷新后重试');
  const personal = current.personal;
  const name = profiles.registrationName(scope, profile);
  if (current.company.some(x => String(x.name).toLowerCase() === name)) {
    throw Error('已有公司飞书连接，请在连接器设置中使用公司连接');
  }
  const named = personal.filter(x => String(x.name).toLowerCase() === name);
  const exact = personal.find(x => x.id === registrationId(scope));
  if ((exact && exact.name !== name) || named.length > 1) throw Error('飞书登记已变化，请刷新连接器列表');
  const existing = named[0];
  if (restoring) {
    // A cold start cannot undo a Hub-side removal, revocation or replacement.
    const binding = restoring.registration;
    if (binding && (!existing || existing.id !== binding.id || existing.url !== binding.url))
      throw Error('原飞书连接已移除或更改，请核对后重新连接');
    if (existing && (existing.enabled !== true || existing.approved !== true ||
        existing.approvedTarget !== existing.url || existing.type !== 'http' ||
        !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(existing.url)))
      throw Error('飞书连接已停用或尚未批准，请核对后重新连接');
  }
  return existing || null;
}
async function register(identity, scope, value, guard = async () => {}, verifyLocal = null, profile, snapshot) {
  await guard();
  const existing = snapshot === undefined ? await registrationSnapshot(identity, scope, profile) : snapshot;
  const selected = spec(scope, value, profile);
  // Upsert replaces a whole row. Preserve tool restrictions across renewals.
  if (existing) {
    for (const field of ['enabledTools', 'disabledTools', 'startupTimeoutSeconds', 'toolTimeoutSeconds']) {
      if (Object.hasOwn(existing, field)) selected[field] = existing[field];
    }
  }
  if (existing && existing.id !== selected.id) {
    const conflict = Object.assign(Error('已有同名个人连接。可管理原连接并更名，然后点击检查连接。'), { conflictId: existing.id });
    // Only try the stored masked credential on this exact loopback endpoint.
    // Require both the scoped ID suffix and an authenticated hit on our running proxy.
    if (selected.name !== 'feishu' || !verifyLocal || !scopedRegistration(existing.id, scope) || existing.type !== 'http' ||
        !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(existing.url) || existing.headers?.Authorization !== '••••') throw conflict;
    await guard();
    const proof = verifyLocal();
    try {
      const checked = await request(identity,'POST','/mcp-servers/probe',{
        ...selected, id:existing.id, url:proof.url, approvedTarget:proof.url, headers:{Authorization:existing.headers.Authorization}
      });
      if (!checked.tools?.length || !proof.confirmed()) throw conflict;
    } catch { throw conflict; } finally { proof.close(); }
    selected.id = existing.id;
  }
  // The directory wins over a stale profile on automatic restart.
  if (Array.isArray(existing?.tags)) selected.tags = require('../../core/connector-tags').normalize(existing.tags);
  // The real Runner performs initialize + tools/list before the connection is enabled.
  await guard();
  const probe = await request(identity, 'POST', '/mcp-servers/probe', selected);
  if (!(probe.tools || []).length) throw Error('飞书未返回可用工具，请检查应用配置');
  await guard();
  const saved = await request(identity, 'POST', '/mcp-servers/upsert', { server:selected, original:existing || null });
  await guard();
  const remote = saved.personal?.find(row => row.id === selected.id);
  if (selected.tags?.length && JSON.stringify(remote?.tags) !== JSON.stringify(selected.tags))
    throw Error('当前 Hub 未保存飞书标签，请升级后重试');
  return { toolCount: probe.tools.length, warning: saved.warning || '', registrationId:selected.id, tags: selected.tags };
}
async function updateTags(identity, scope, profile, binding, tags, expected, guard) {
  await guard();
  const current = await request(identity, 'GET', '/mcp-servers');
  const row = current.personal?.find(item => item.id === binding.id);
  if (!row || row.name !== profiles.registrationName(scope, profile) || row.url !== binding.url ||
      row.type !== 'http' || !scopedRegistration(row.id, scope)) throw Error('本机飞书注册记录已变化，请检查连接器设置');
  profiles.checkTags(row.tags || [], expected, tags);
  await guard();
  const saved = await request(identity, 'PATCH', '/mcp-servers/' + encodeURIComponent(row.id) + '/tags',
    { tags, originalTags: expected });
  await guard();
  if (JSON.stringify(saved.personal?.find(item => item.id === row.id)?.tags) !== JSON.stringify(tags))
    throw Error('当前 Hub 未保存飞书标签，请升级后重试');
  const active = servers.get(scope);
  if (active) active.tags = tags;
}
function createProxy(upstream, scope, value, app, identityOf, accessToken, acceptProof, profile) {
  return http.createServer(async (req, res) => {
    try {
      const active = await identityOf(app);
      if (!profiles.matches(app, active, 'feishu', scope, profile) || lifecycle.read(app, 'feishu', scope).disconnected) { res.writeHead(403); return res.end(); }
      const got = Buffer.from(String(req.headers.authorization || ''));
      const expected = Buffer.from('Bearer ' + value.bearer);
      if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
        res.writeHead(401); return res.end();
      }
      if (!['GET', 'POST', 'DELETE'].includes(req.method) || (req.url !== '/mcp' && !acceptProof?.(req.url))) {
        res.writeHead(404); return res.end();
      }
      let length = 0;
      const parts = [];
      for await (const part of req) {
        length += part.length;
        if (length > 8 * 1024 * 1024) { res.writeHead(413); return res.end(); }
        parts.push(part);
      }
      const headers = {};
      for (const key of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
        if (req.headers[key]) headers[key] = req.headers[key];
      }
      const ctl = new AbortController();
      res.on('close', () => ctl.abort());
      if (accessToken) headers.Authorization = 'Bearer ' + await accessToken();
      if (!profiles.matches(app, await identityOf(app), 'feishu', scope, profile) || lifecycle.read(app, 'feishu', scope).disconnected) { res.writeHead(403); return res.end(); }
      const response = await fetch('http://127.0.0.1:' + upstream + '/mcp', {
        method: req.method, headers, ...(parts.length ? { body: Buffer.concat(parts) } : {}),
        signal: ctl.signal, redirect: 'error',
      });
      const out = {};
      for (const key of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) {
        if (response.headers.get(key)) out[key] = response.headers.get(key);
      }
      res.writeHead(response.status, out);
      if (response.body) Readable.fromWeb(response.body).on('error', () => res.destroy()).pipe(res);
      else res.end();
    } catch (_) { if (!res.headersSent) res.writeHead(502); res.end('Connection unavailable'); }
  });
}
async function start(app, identity, scope, value, safeStorage, identityOf, signal, profile, options) {
  if (servers.has(scope)) return servers.get(scope);
  if (starting.has(scope)) return starting.get(scope);
  const pending = startService(app, identity, scope, value, safeStorage, identityOf, signal, profile, options);
  starting.set(scope, pending);
  try { return await pending; } finally { starting.delete(scope); }
}
async function startService(app, identity, scope, value, safeStorage, identityOf, signal, profile, { onActivated, snapshot }) {
  secureStorage(safeStorage);
  const ctl = new AbortController();
  const active = AbortSignal.any([signal || new AbortController().signal, ctl.signal]);
  const guard = () => sameOwner(app, scope, identityOf, active, profile);
  // Use a fresh grant only in memory until the probe succeeds. A cancelled
  // authorization must not become restorable on the next check or restart.
  async function accessToken() {
    if (!onActivated) return ensureToken(app, scope, value, safeStorage, identityOf, active, profile);
    await guard();
    if (!value.accessToken || !(value.expiresAt > Date.now())) throw auth.failure('invalid_grant');
    return value.accessToken;
  }
  await accessToken();
  const p = runtime.paths(app, 'feishu', scope);
  const adapter = await runtime.adapter('feishu');
  const upstream = await freePort();
  const plan = adapter.plan(p.provider, { action: 'serve', prefix: p.prefix, port: upstream, args: [] },
    { ...runtime.env(), APP_ID: value.appId, APP_SECRET: value.appSecret }, runtime.node());
  // Personal connections always use the consenting user's access token. The
  // shared plugin launcher retains tenant mode for separately configured company MCPs.
  const tokenMode = plan.args.indexOf('--token-mode');
  if (tokenMode < 0) throw Error('飞书运行环境不支持个人授权');
  plan.args[tokenMode + 1] = 'user_access_token';
  plan.env.USER_ACCESS_TOKEN = value.accessToken;
  await guard();
  const child = runtime.execute(plan.command, plan.args, { cwd: plan.cwd, env: plan.env, timeout: 0 });
  child.completion.catch(() => {});
  let challenge = null, boundPort;
  const verifyLocal = () => {
    const proof = { path:'/mcp/' + crypto.randomUUID(), seen:false };
    challenge = proof;
    return { url:'http://127.0.0.1:' + boundPort + proof.path, confirmed:() => proof.seen,
      close:() => { if (challenge === proof) challenge = null; } };
  };
  const proxy = createProxy(upstream, scope, value, app, identityOf, accessToken, path => {
    if (!challenge || challenge.path !== path) return false;
    challenge.seen = true;
    return true;
  }, profile);
  let stopFailed = false;
  const stop = () => {
    for (const action of [() => child.cancel(), () => proxy.closeAllConnections(), () => proxy.close()]) {
      try { if (action() === false) stopFailed = true; } catch (_) { stopFailed = true; }
    }
  };
  active.addEventListener('abort', stop, { once: true });
  let result;
  try {
    const preferredPort = Number.isInteger(value.port) ? value.port : 0;
    try { boundPort = await listen(proxy, preferredPort); }
    catch (error) {
      // Windows can reserve a previously usable port between launches (EACCES).
      if (!preferredPort || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
      await guard();
      boundPort = await listen(proxy);
    }
    let ready = false;
    for (let i = 0; i < 80; i++) {
      await guard();
      if (child.child.exitCode !== null) throw Error('飞书运行程序启动失败，请重新准备环境');
      try {
        await fetch('http://127.0.0.1:' + upstream + '/mcp', { method: 'GET', signal: AbortSignal.timeout(200) });
        ready = true; break;
      } catch (_) { /* Wait only for this managed child to bind its port. */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!ready) throw Error('飞书服务启动超时');
    // The live socket may have moved since the last successful registration.
    result = await register(identity, scope, {...value,port:boundPort}, guard, verifyLocal, profile, snapshot);
    await guard();
    value.port = boundPort;
    value.registration = { id: result.registrationId, url: spec(scope, value, profile).url };
    save(app, scope, value, safeStorage);
    lifecycle.bindRegistration(app, scope, value.registration.id, value.registration.url);
    onActivated?.();
    onActivated = null;
  } catch (error) {
    ctl.abort(); active.removeEventListener('abort', stop); stop(); throw error;
  }
  const handle = { connected: !result.warning, ...result, verifyLocal, port: boundPort,
    async verify() {
      const token = await accessToken();
      const account = await auth.userInfo(token, active);
      verifyAccount(value, account);
      await guard();
    },
    owns(identity, row) {
      if (active.aborted || !handle.connected || !proxy.listening ||
          !profiles.matches(app, identity, 'feishu', scope, profile)) return false;
      const saved = lifecycle.read(app, 'feishu', scope);
      return !saved.disconnected && !saved.connecting && row?.enabled === true && row.approved === true &&
        row.type === 'http' && row.id === handle.registrationId && row.id === saved.registration?.id &&
        row.name === profiles.registrationName(scope, profile) &&
        row.url === saved.registration.url && row.url === row.approvedTarget &&
        row.url === 'http://127.0.0.1:' + boundPort + '/mcp';
    },
    close() { ctl.abort(); active.removeEventListener('abort', stop); stop(); handle.connected = false;
      if (stopFailed) throw Error('飞书本机运行程序停止失败，请重试断开');
      if (servers.get(scope) === handle) servers.delete(scope); } };
  servers.set(scope, handle);
  const exited = () => { stopFailed = false; try { handle.close(); } catch (_) { /* Explicit disconnect reports a stop failure. */ } };
  child.completion.then(exited, exited);
  return handle;
}
async function sameOwner(app, scope, identityOf, signal, profile) {
  auth.check(signal);
  if (!profiles.matches(app, await identityOf(app), 'feishu', scope, profile)) throw Error('SoduWork 账号已切换，请重新连接');
  if (lifecycle.read(app, 'feishu', scope).disconnected) throw Error('本机连接已断开，请重新连接');
  auth.check(signal);
}
function verifyAccount(value, account) {
  if ((value.openId && value.openId !== account.openId) ||
      (value.registrationOpenId && value.registrationOpenId !== account.openId) ||
      (value.tenantKey && value.tenantKey !== account.tenantKey)) throw auth.failure('identity_mismatch');
}
async function ensureToken(app, scope, value, safeStorage, identityOf, signal, profile) {
  await sameOwner(app, scope, identityOf, signal, profile);
  if (!value.openId || !value.accessToken) throw auth.failure('invalid_grant');
  const stored = read(app, scope, safeStorage, profile);
  if (stored?.appId !== value.appId || stored?.openId !== value.openId) throw auth.failure('invalid_grant');
  verifyAccount(value, stored);
  Object.assign(value, stored);
  if (value.expiresAt > Date.now() + 60000) return value.accessToken;
  if (refreshes.has(scope)) {
    await refreshes.get(scope);
    await sameOwner(app, scope, identityOf, signal, profile);
    const latest = read(app, scope, safeStorage, profile);
    if (latest?.appId !== value.appId || latest?.openId !== value.openId) throw auth.failure('invalid_grant');
    verifyAccount(value, latest);
    Object.assign(value, latest);
    return value.accessToken;
  }
  const pending = (async () => {
    const next = await auth.refresh(value, signal);
    const account = await auth.userInfo(next.accessToken, signal);
    verifyAccount(value, account);
    await sameOwner(app, scope, identityOf, signal, profile);
    const updated = { ...value, ...next, ...account };
    save(app, scope, updated, safeStorage);
    Object.assign(value, updated);
    return value.accessToken;
  })();
  refreshes.set(scope, pending);
  try { return await pending; } finally { if (refreshes.get(scope) === pending) refreshes.delete(scope); }
}
async function connect(app, identity, scope, options, safeStorage, identityOf) {
  const { signal, profile, progress = () => {}, onActivated = () => {} } = options || {};
  secureStorage(safeStorage);
  await sameOwner(app, scope, identityOf, signal, profile);
  if (starting.has(scope)) await starting.get(scope).catch(() => {});
  servers.get(scope)?.close();
  if (refreshes.has(scope)) await refreshes.get(scope).catch(() => {});
  await sameOwner(app, scope, identityOf, signal, profile);
  let value = read(app, scope, safeStorage, profile);
  if (!value?.appId || !value?.appSecret) {
    progress({ state: 'connecting', phase: 'app_registration', message: '正在获取飞书官方应用创建入口…' });
    const created = await auth.registerApp(app, { signal, progress });
    await sameOwner(app, scope, identityOf, signal, profile);
    value = { ...created, bearer: crypto.randomBytes(32).toString('base64url'), port: 0 };
    // Keep the successfully created app even if personal authorization is cancelled.
    save(app, scope, value, safeStorage);
  }
  progress({ state: 'connecting', phase: 'user_authorization', authUrl: '', userCode: '', expiresAt: 0,
    message: '应用配置已保存，正在获取个人账号授权入口…' });
  const granted = await auth.authorize(value, { signal, progress });
  await sameOwner(app, scope, identityOf, signal, profile);
  progress({ state: 'connecting', phase: 'verifying', authUrl: '', userCode: '', expiresAt: 0,
    message: '扫码已完成，正在验证个人身份与工具连接…' });
  const account = await auth.userInfo(granted.accessToken, signal);
  verifyAccount(value, account);
  await sameOwner(app, scope, identityOf, signal, profile);
  value = { ...value, ...granted, ...account, authMode: 'user' };
  // An older Hub may still hold the previous proxy credential. Never reuse
  // it for a new device-local registration after an explicit authorization.
  if (require('../personal-connectors/index.cjs').current()) value.bearer = crypto.randomBytes(32).toString('base64url');
  let result;
  try {
    result = await start(app, identity, scope, value, safeStorage, identityOf, signal, profile, { onActivated });
  } catch (error) {
    // A verified grant can be retried after an unrelated Runner or Hub failure.
    // Recheck both ownership and cancellation before making it restorable.
    await sameOwner(app, scope, identityOf, signal, profile);
    if (!error.authIssue) {
      save(app, scope, value, safeStorage);
      onActivated();
    }
    throw error;
  }
  return { connected: result.connected, tags: result.tags, account: value.name,
    description: result.warning || '个人账号与工具目录已验证；具体文档权限以飞书授权为准' };
}
async function restore(app, identity, scope, safeStorage, identityOf, signal, profile) {
  await sameOwner(app, scope, identityOf, signal, profile);
  const value = read(app, scope, safeStorage, profile);
  if (!value) return { connected: false };
  // Legacy app-only credentials are reusable, but are not a personal login.
  if (value.authMode !== 'user' || !value.openId || !value.accessToken) {
    return { connected: false, description: '应用配置已保存，请扫码授权个人账号' };
  }
  // Check the original binding before rotating a grant or starting the CLI.
  // The same masked snapshot guards the conditional write against concurrent edits.
  const snapshot = await registrationSnapshot(identity, scope, profile, value);
  await ensureToken(app, scope, value, safeStorage, identityOf, signal, profile);
  const account = await auth.userInfo(value.accessToken, signal);
  verifyAccount(value, account);
  await sameOwner(app, scope, identityOf, signal, profile);
  if (!value.tenantKey && account.tenantKey) {
    value.tenantKey = account.tenantKey;
    save(app, scope, value, safeStorage);
  }
  const result = await start(app, identity, scope, value, safeStorage, identityOf, signal, profile, { snapshot });
  if (result.warning) {
    const latest = await registrationSnapshot(identity, scope, profile, value);
    const checked = await register(identity, scope, {...value,port:result.port}, () => sameOwner(app, scope, identityOf, signal, profile), result.verifyLocal, profile, latest);
    Object.assign(result, checked, { connected: !checked.warning });
  }
  return { connected: result.connected, tags: result.tags, account: value.name || '飞书用户', description: result.warning };
}

function recoverRegistration(app, scope, safeStorage, profile) {
  let value;
  try { value = read(app, scope, safeStorage, profile); }
  catch (_) { return null; }
  if (!value?.bearer || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return null;
  const { id, url } = spec(scope, value);
  const saved = value.registration;
  // A legacy registration is authoritative only if an earlier successful
  // connection saved that exact, independently verified binding.
  if (saved?.url === url && typeof saved.id === 'string' && scopedRegistration(saved.id, scope))
    return { id: saved.id, url };
  return { id, url };
}

async function disableRegistration(identity, scope, guard = async () => {}, binding, recovering = false, profile) {
  await guard();
  const current = await request(identity, 'GET', '/mcp-servers');
  const id = binding?.id || registrationId(scope);
  const name = profiles.registrationName(scope, profile);
  if (!Array.isArray(current.personal)) throw Error('无法确认现有连接，请刷新后重试');
  if (recovering) {
    const unresolved = current.personal.some(row => row.name === name && row.enabled !== false &&
      scopedRegistration(row.id, scope) &&
      (row.id !== binding?.id || row.url !== binding?.url || row.type !== 'http'));
    if (unresolved) throw Error('本机授权已清理，请在连接器设置中核对原飞书登记，停用后重试断开');
    if (!binding) return;
  }
  const row = current.personal.find(item => item.id === id);
  if (!row) return;
  if (row.name !== name || (binding && row.url !== binding.url)) throw Error('本机飞书注册记录已变化，请检查连接器设置');
  if (row.enabled === false) return;
  await guard();
  const result = await request(identity, 'PATCH', '/mcp-servers/selection',
    { changes: [{ kind: 'personal', id, enabled: false }] });
  await guard();
  if (!Array.isArray(result.personal) || result.personal.some(item => item.id === id && item.enabled !== false))
    throw Error('本机授权已清理，后台飞书连接仍未停用，请重试断开');
}
function registrationConflict() {
  return Object.assign(Error('无法确认原飞书登记，请核对连接器后重试卸载'), { registrationConflict: true });
}
async function removeRegistration(identity, scope, guard, binding, profile) {
  await guard();
  const current = await request(identity, 'GET', '/mcp-servers', undefined, { 'X-SoduWork-Deletion-Revision': '1' });
  if (!Array.isArray(current.personal)) throw Error('无法确认现有连接，请刷新后重试');
  const name = profiles.registrationName(scope, profile);
  const rows = current.personal.filter(row => (binding?.id && row.id === binding.id) ||
    (row.name === name && scopedRegistration(row.id, scope)));
  // An already removed registration is a successful retry. A name alone never proves ownership.
  if (!rows.length) return;
  const [row] = rows;
  if (rows.length !== 1 || !binding || row.id !== binding.id || !scopedRegistration(row.id, scope) ||
      row.name !== name || row.type !== 'http' || row.url !== binding.url ||
      !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(row.url))
    throw registrationConflict();
  if (typeof row.deletionRevision !== 'string' || !row.deletionRevision)
    throw Error('当前 Hub 不支持安全移除飞书登记，请升级 Hub 后重试卸载');
  await guard();
  const result = await request(identity, 'DELETE', '/mcp-servers/' + encodeURIComponent(row.id), { original: row });
  await guard();
  if (!Array.isArray(result.personal) || result.personal.some(item => item.id === row.id))
    throw Error('后台飞书登记仍未移除，请重试卸载');
}
function closeScope(scope) { servers.get(scope)?.close(); }

// A name and a loopback URL in a personal directory are not evidence that
// the current desktop started the official MCP process for this account.
async function ownsActiveRegistration(identity, row, { verify = false } = {}) {
  for (const handle of servers.values()) {
    if (row?.id !== handle.registrationId) continue;
    try {
      if (!handle.owns(identity, row)) continue;
      if (!verify) return true;
      await handle.verify();
      return handle.owns(identity, row);
    } catch (error) {
      if (error.authIssue === 'network') throw error;
      // A changed account, draft or damaged marker fails closed.
    }
  }
  return false;
}

function closeAll() { for (const server of [...servers.values()]) server.close(); }
module.exports = { verifyCredentials, hasCredential, read, save, connect, restore, closeAll, closeScope, registrationId, recoverRegistration, disableRegistration, removeRegistration, register, updateTags, createProxy, ensureToken, ownsActiveRegistration };
