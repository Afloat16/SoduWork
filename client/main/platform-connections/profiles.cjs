'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const runtime = require('./runtime.cjs');
const { assertNoLinks } = require('../plugin-resources');
const normalize = tags => require('../../core/connector-tags').normalize(tags);
const DEFAULT = 'default';
const valid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const missing = () => Error('当前平台账号不存在或已切换，请重新选择');

// Never derive a path, account or MCP name from a user-supplied label.
// Existing accounts keep their original directory, including legacy bindings.
function directory(app, identity, key) {
  runtime.provider(key);
  const root = runtime.base(app);
  assertNoLinks(app.getPath('userData'), root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return runtime.privateDir(root, path.join(root, 'profiles', runtime.connectionScope(identity), key));
}
function location(app, identity, key, id) {
  if (id !== DEFAULT && !valid(id)) throw missing();
  const dir = directory(app, identity, key);
  const file = path.join(dir, id + '.json');
  assertNoLinks(dir, file);
  return file;
}
function ids(app, identity, key) {
  return [DEFAULT, ...fs.readdirSync(directory(app, identity, key)).filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -5)).filter(valid).sort()];
}
function resolve(app, identity, key, input = {}, claim = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw missing();
  if ((Object.hasOwn(input, 'provider') && input.provider !== key) ||
      (Object.hasOwn(input, 'id') && (!Object.hasOwn(input, 'connectionId') || input.id !== input.connectionId))) throw missing();
  const id = Object.hasOwn(input, 'connectionId') ? input.connectionId : DEFAULT;
  const file = location(app, identity, key, id);
  const environment = runtime.connectionScope(identity);
  let tags = [], draft = false, recorded = false, generation = '';
  if (fs.existsSync(file)) {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16384) throw missing();
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw missing(); }
    if (saved?.schema !== 1 || saved.provider !== key || saved.connectionId !== id || saved.environment !== environment)
      throw missing();
    tags = normalize(saved.tags);
    generation = saved.generation || '';
    if (generation && !valid(generation)) throw missing();
    draft = saved.draft === true;
    recorded = true;
  } else if (id !== DEFAULT) throw missing();
  // The default ID can be reused after cancellation or an account switch.
  // A dialog that captured an older draft must never act on its replacement.
  if (Object.hasOwn(input, 'draftToken') && (!generation || input.draftToken !== generation)) throw missing();
  const scope = id === DEFAULT ? runtime.platformScope(app, identity, key, claim)
    : crypto.createHash('sha256').update(['soduwork-platform', environment, key, id].join('\0')).digest('hex').slice(0, 32);
  return { scope, environment, connectionId: id, provider: key, isDefault: id === DEFAULT, tags, draft, recorded, generation };
}
function write(app, identity, key, id, tags, draft = false, generation = '') {
  const file = location(app, identity, key, id);
  const tmp = file + '.' + crypto.randomUUID() + '.next';
  const row = { schema: 1, environment: runtime.connectionScope(identity), provider: key, connectionId: id, tags: normalize(tags), draft, generation };
  fs.writeFileSync(tmp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(tmp, file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function hasAccountData(app, key, scope) {
  const { account } = runtime.paths(app, key, scope);
  return fs.readdirSync(account).some(name => name !== '.soduwork-hub-binding.json');
}
function create(app, identity, key, tags, available) {
  const profile = resolve(app, identity, key);
  // Never claim an existing or partially recovered legacy credential directory.
  const empty = available && !profile.recorded && !hasAccountData(app, key, profile.scope);
  const connectionId = empty ? DEFAULT : crypto.randomUUID();
  write(app, identity, key, connectionId, tags, true, crypto.randomUUID());
  return connectionId;
}
function discard(app, identity, key, profile) {
  const current = resolve(app, identity, key, profile);
  if (!current.draft || !current.generation || current.generation !== profile.generation) throw missing();
  const lifecycle = require('./account-lifecycle.cjs');
  lifecycle.clear(app, key, profile.scope);
  const marker = path.join(runtime.paths(app, key, profile.scope).account, lifecycle.MARKER);
  fs.rmSync(marker, { force: true });
  fs.unlinkSync(location(app, identity, key, profile.connectionId));
}
function remove(app, identity, key, profile, revision) {
  if (!matches(app, identity, key, profile.scope, profile)) throw missing();
  const lifecycle = require('./account-lifecycle.cjs');
  const saved = lifecycle.read(app, key, profile.scope);
  if (!saved.disconnected || !saved.cleanupPending || saved.revision !== revision) throw missing();
  // Keep the account discoverable until every credential and registration is gone.
  const file = location(app, identity, key, profile.connectionId);
  lifecycle.clear(app, key, profile.scope);
  fs.unlinkSync(path.join(runtime.paths(app, key, profile.scope).account, lifecycle.MARKER));
  if (profile.recorded) {
    try { fs.unlinkSync(file); }
    catch (error) {
      // Keep the failed removal retryable even if only the profile directory is read-only.
      lifecycle.begin(app, key, profile.scope, true, () => saved.registration);
      throw error;
    }
  }
}
function matches(app, identity, key, scope, profile) {
  if (!profile) return runtime.platformScope(app, identity, key) === scope;
  if (profile.environment !== runtime.connectionScope(identity)) return false;
  const latest = resolve(app, identity, key, profile);
  // A cancelled first attempt can free the legacy slot. Its late responses
  // must never authorize a new attempt that happens to have the same ID.
  return latest.scope === scope && latest.generation === profile.generation;
}
function checkTags(current, expected, desired) {
  const actual = JSON.stringify(normalize(current));
  if (actual !== JSON.stringify(normalize(expected)) && actual !== JSON.stringify(desired))
    throw Error('连接标签已在其他位置修改，请刷新后重试');
}
function registrationName(scope, profile) {
  return profile && !profile.isDefault ? 'feishu-' + scope.slice(0, 16) : 'feishu';
}
function info(profile) {
  const { connectionId, provider, tags, isDefault, scope } = profile;
  const name = runtime.LABELS[provider] + (isDefault ? '' : ' · ' + connectionId.slice(0, 8));
  return { id: connectionId, connectionId, isDefault, name, tags, draft: profile.draft,
    ...(profile.draft && profile.generation ? { draftToken: profile.generation } : {}),
    ...(provider === 'feishu' ? { registrationName: registrationName(scope, profile) } : {}) };
}
module.exports = { create, ids, resolve, write, discard, remove, hasAccountData, matches, checkTags, registrationName, info, DEFAULT };
