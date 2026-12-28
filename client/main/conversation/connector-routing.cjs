'use strict';
const tags = require('../../core/connector-tags');
const credentials = require('../../core/creation-credentials');
const { fetchWithDeviceAuthRetry } = require('../device-auth-request');

const { provider: declaration } = require('./connector-provider.cjs');
const config = require('../../core/connector-setup');
const labels = { 'google-drive': 'Google Drive', postgres: 'PostgreSQL', mysql: 'MySQL', gmail: 'Gmail',
  feishu: '飞书', outlook: 'Outlook', onedrive: 'OneDrive', 'microsoft-teams': 'Microsoft Teams' };
const { supported } = require('./connector-write.cjs');
const input = require('./connector-intent.cjs');
const { roles, read, negative, databaseRequest, requestsSelection, paging, referencesResult } = input;
const canonical = value => value.toLowerCase().replace(/环境$/, '').replace(/^production$/, 'prod');
const scope = row => new Set(tags.safe(row.tags).map(canonical));
const kind = row => tags.kind(row);
// Load one reviewed, bundled JSON document per provider. Neither a display name nor
// a remote connection's setup metadata can establish a database or an auth policy.
function database(row) {
  if (!row || row.type && row.type !== 'stdio' || row.apiDefinition ||
      row.command && row.command !== 'soduwork-connector') return;
  const id = kind(row);
  if (!/^[a-z][a-z0-9-]{1,60}$/.test(id)) return;
  const key = 'connector-' + id;
  if (row.templateKey ? row.templateKey !== key : row.command !== 'soduwork-connector' || !row.args?.length) return;
  if (row.args && (!Array.isArray(row.args) || row.args.length !== 1 || row.args[0] !== id)) return;
  const legacy = config.setup({ key });
  let result;
  try {
    const doc = declaration(id);
    if (doc?.runtimeKind === id && doc.category === '数据库') {
      const setup = config.setup({ key, command: 'soduwork-connector', args: [id], connectionFields: doc.fields,
        setup: doc.setup });
      result = { setup, fields: doc.fields, tools: doc.tools };
    }
  } catch { /* An unavailable declaration never authorizes an anonymous probe. */ }
  // Keep known databases behind the probe gate even on older clients with partial resources.
  if (!result && legacy?.kind === 'database') result = { setup: legacy, fields: [], tools: [] };
  return result;
}
const isDatabase = row => !!database(row);

function anonymousRead(row, selected, db) {
  const { setup, fields } = db;
  const env = row.env;
  if (!fields.length || selected.mode !== 'read' || row.readAvailable !== true ||
      !env || typeof env !== 'object' || Array.isArray(env) || !['', 'false', undefined].includes(env.ALLOW_WRITES) ||
      row.writeTool || Object.keys(row.oauth || {}).length || Object.keys(row.headers || {}).length ||
      Object.keys(row.keycloak || {}).length || !['acl', 'paired', 'alternative', 'optional'].includes(setup?.auth?.mode))
    return false;
  return !env[setup.user] && !env[setup.auth.password] && !env[setup.auth.apiKey] &&
    Object.keys(env).every(key => key === 'ALLOW_WRITES' || fields.some(field =>
      field.key === key && (!field.secret || !env[key])));
}

const source = (catalog, row) => catalog.company.includes(row) ? 'company' : 'personal';
const all = catalog => [...catalog.company, ...catalog.personal];
const published = catalog => (catalog.managedBindings || []).filter(item => tags.isManaged(item.id) &&
  typeof item.label === 'string' && item.label.trim() && !credentials.contains(item.label));
const binding = (catalog, id) => published(catalog).find(item => item.id === id);
const managedLabel = item => [item.label, item.environment].filter(Boolean).join(' · ');

// Public names only narrow the eligible set. Account IDs and policy revisions
// always come back from the authenticated catalog.
function managedTarget(prose, catalog) {
  const mentions = name => typeof name === 'string' &&
    tags.mentions(prose.toLowerCase(), name.normalize('NFKC').toLowerCase());
  const bindings = published(catalog).filter(item => mentions(item.label));
  const named = catalog.personal.filter(row => tags.isManaged(row.templateKey) && mentions(row.name));
  const ids = new Set([...bindings.map(item => item.id), ...named.map(kind)]);
  return { ids: [...ids], named };
}

function followUp(text, catalog) {
  return input.followUp(text) && (!catalog || !managedTarget(text, catalog).ids.length);
}

function compatible(text, row) {
  if (/邮箱|邮件|[一二三四五六七八九十\d这那上]封|\be?mail\b/i.test(text)) return ['gmail', 'outlook'].includes(kind(row));
  if (/云盘|网盘/.test(text)) return ['google-drive', 'onedrive', 'dropbox'].includes(kind(row));
  if (/数据库|数据表|表结构|表清单|主键|[a-z0-9_]\s*表|\b(?:database|tables?|rows?|columns?)\b/i.test(text)) return isDatabase(row);
  if (['gmail', 'outlook'].includes(kind(row)) && /删除状态|数据|记录|工单|项目|聊天|文档/.test(text)) return false;
  if (isDatabase(row)) return !/聊天|消息|文档|工单|文件|网页|链接|表格|报表|图表|导出|发给|发送|转发|上传|下载|回复|Excel|CSV|\b(?:files?|documents?|issues?|messages?|tickets?)\b/i.test(text);
  return true;
}

function intent(text, catalog, recall) {
  const parsed = input.parse(text);
  if (!parsed) return;
  const { plain, normalized, prose, writing, updateOnly, setupOnly, family } = parsed;
  const targeted = tags.hashtags(normalized).length || tags.selectionTarget(prose) && requestsSelection(normalized, all(catalog));
  const continuing = followUp(plain, catalog);
  const prior = continuing && recall?.(catalog);
  if (!setupOnly && !writing && !read.test(prose) && !targeted && !prior) return;
  const providers = tags.services(prose);
  if (providers.length > 1) return { unavailable: true };
  const managed = managedTarget(prose, catalog);
  if (managed.ids.length && (providers.length || writing)) return { unavailable: true };
  let [provider] = providers;
  let pool, confirmTarget = false;
  if (managed.ids.length) {
    if (managed.ids.length === 1) [provider] = managed.ids;
    pool = all(catalog).filter(row => managed.ids.includes(kind(row)));
    const numbered = managed.named.filter(row => / \(\d+\)$/.test(row.name));
    if (numbered.length === 1 && provider) pool = numbered;
  } else if (provider) pool = all(catalog).filter(row => kind(row) === provider);
  else if (prior && all(catalog).includes(prior) && compatible(plain, prior)) pool = [prior];
  else if (family === 'database')
    pool = all(catalog).filter(isDatabase);
  else if (family === 'drive') {
    pool = all(catalog).filter(row => ['google-drive', 'onedrive', 'dropbox'].includes(kind(row)));
    if (!pool.length) provider = 'google-drive';
  } else if (family === 'mail') {
    pool = all(catalog).filter(row => ['gmail', 'outlook'].includes(kind(row)));
    if (!pool.length) provider = 'gmail';
  } else if (targeted) {
    const matched = tags.match(text, all(catalog), isDatabase);
    if (!matched.rows.length) return;
    pool = matched.rows;
  } else if (databaseRequest(plain)) {
    pool = all(catalog).filter(isDatabase);
    if (!pool.length) return { unavailable: true };
    const previous = recall?.(catalog);
    // A pre-upgrade session or a changed revision needs a fresh user
    // selection, even if only one account is still available.
    if (pool.includes(previous) && tags.match(normalized, pool, isDatabase).status === 'none') pool = [previous];
    else confirmTarget = true;
  } else return;
  if (managed.ids.length > 1 && (setupOnly || !pool.length)) {
    const choices = published(catalog).filter(item => managed.ids.includes(item.id));
    if (negative.test(prose) || choices.length !== managed.ids.length) return { unavailable: true };
    return { setup: true, setupOnly, choices, explicit: tags.hashtags(normalized).map(tag => tag.toLowerCase()),
      tags: tags.suggest(normalized) };
  }
  if (!provider && !pool.length) return;
  if (['wecom', 'dingtalk'].includes(provider) || tags.isSystem(provider)) return;
  const explicit = tags.hashtags(normalized).map(tag => tag.toLowerCase());
  const suggested = tags.suggest(normalized, provider).slice(0, 3);
  const requested = [...new Set((prose.match(roles) || []).map(canonical))];
  if (setupOnly && !provider) return;
  if (!pool.length && (writing || !setupOnly && !read.test(prose))) return;
  if (!pool.length || setupOnly) {
    if (negative.test(prose) || !provider || explicit.length && !tags.safe(explicit).length) return { unavailable: true };
    return { provider, setup: true, setupOnly, explicit, tags: explicit.length ? tags.safe(explicit) : suggested };
  }
  if (negative.test(prose) && explicit.length) return { unavailable: true };
  const matched = tags.match(normalized, pool, isDatabase);
  const hits = matched.status === 'none' ? pool : matched.rows;
  const candidates = hits.filter(row => explicit.every(tag => scope(row).has(canonical(tag))));
  if (!candidates.length) return { unavailable: true };
  const qualified = candidates.filter(row => requested.every(tag => scope(row).has(tag)));
  const uncertain = negative.test(prose) || !qualified.length;
  const rows = uncertain ? candidates : qualified;
  const managedRows = rows.filter(row => tags.isManaged(kind(row)));
  if (managedRows.length && (writing || managedRows.some(row => !binding(catalog, kind(row))))) return { unavailable: true };
  return { provider, rows, writing, explicit, updateOnly,
    ask: confirmTarget || uncertain || rows.length !== 1 || matched.status === 'ambiguous' ||
    managed.ids.length > 1 || managedRows.some(row => {
      const info = binding(catalog, kind(row));
      return info.actor !== 'user' || /^(生产(?:环境)?|正式|线上|prod(?:uction)?)$/i.test(info.environment);
    }) ||
    tags.safe(rows[0].tags).some(tag => /^(生产(?:环境)?|正式|线上|prod(?:uction)?)$/i.test(tag)) };
}

function choice(catalog, row) {
  return { id: row.id, server: row.name, kind: source(catalog, row), target: row.approvedTarget,
    revision: row.readRevision, provider: kind(row), mode: row.readAvailable === true ? 'read' : undefined };
}
function locate(catalog, selected, permitted) {
  if (catalog?.conversationReads !== 1) return;
  const hits = permitted(catalog).filter(row => row.id === selected.id && source(catalog, row) === selected.kind &&
    kind(row) === selected.provider && row.name === selected.server && row.readRevision === selected.revision);
  return hits.length === 1 ? hits[0] : undefined;
}
async function probe(identity, fetchImpl, signal, row, selected) {
  if (selected.provider === 'feishu') return await require('../platform-connections/feishu.cjs')
    .ownsActiveRegistration(identity, row, { verify: true }) ? 'verified' : 'needs_auth';
  const company = selected.kind === 'company';
  if (!company && row.storage === 'local') {
    const result = await require('../personal-connectors/index.cjs').probe(identity, row, signal);
    return probeState(row, selected, result);
  }
  const endpoint = company ? 'company/' + encodeURIComponent(row.id) + '/probe' : 'probe';
  const response = await fetchWithDeviceAuthRetry(identity, identity.hub.replace(/\/+$/, '') + '/api/v1/mcp-servers/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal,
    ...(company ? {} : { body: JSON.stringify(row.conversationRef === true ?
      { id: row.id, conversationRef: true, readRevision: row.readRevision } : row) }),
  }, fetchImpl);
  if (!response.ok) return 'error';
  const result = await response.json();
  return probeState(row, selected, result);
}
function probeState(row, selected, result) {
  if (tags.isManaged(selected.provider) && result?.connectionState === 'needs_auth' &&
      result.requiresNewConnection === true) return 'new_connection';
  if (['offline', 'needs_auth'].includes(result?.connectionState)) return result.connectionState;
  if (result?.ok !== true || result.missingEnabledTools?.length || result.error ||
      row.env?.VERIFY_TABLE && result.verificationScope !== 'table_read') return 'error';
  const db = database(row);
  if (db) {
    if (selected.provider !== kind(row) || result.connectivityTested !== true ||
        result.target && result.target !== row.templateKey) return 'error';
    const file = db.setup?.auth?.mode === 'file';
    const required = row.env?.VERIFY_TABLE ? 'table_read' : file ? 'file' :
      db.fields.some(field => field.key === 'VERIFY_TABLE') ||
      !db.fields.length && ['optional', 'required'].includes(db.setup?.auth?.mode) ? 'database' : undefined;
    if (required && result.verificationScope !== required) return 'error';
    if (file) return result.connectionState === 'configured' && result.authenticationTested === false ? 'file' : 'error';
    if (result.connectionState === 'configured' && result.authenticationTested === false &&
        (!result.verificationScope || result.verificationScope === 'configuration') &&
        anonymousRead(row, selected, db) && Array.isArray(result.tools) && result.tools.length &&
        result.tools.every(name => db.tools.some(tool => tool.name === name && tool.readOnly === true) &&
          !row.disabledTools?.includes(name) && (!row.enabledTools?.length || row.enabledTools.includes(name))))
      return 'configured';
  }
  if (result.connectionState === 'verified' && result.authenticationTested === true) return 'verified';
  if ((tags.isManaged(selected.provider) || row.storage === 'local' && row.oauth) &&
      result.connectionState === 'configured' && result.authenticationTested === false)
    return 'configured';
  return 'error';
}

// Only the host's current directory may resolve an opaque renderer choice.
// No access token, endpoint, hidden account, or user text crosses this boundary.
async function resolve({ text, catalog, permitted, ask, refresh, verify, recall, remember }) {
  const target = intent(text, catalog, recall);
  if (!target) return;
  const stop = { stop: '指定的连接暂不可用，请核对账号、权限和标签。不要使用其他连接、历史配置或插件代替。' };
  if (target.unavailable) return stop;
  let selected, reconnect = false, attempted = false, independent = false;
  if (target.choices) {
    const options = target.choices.map((item, index) => ({ key: String(index), name: managedLabel(item),
      source: item.actor === 'service' ? 'service' : 'personal', tags: [] }));
    const answer = await ask({ kind: 'select', title: '这次使用哪个连接？', options });
    if (!answer) return { cancelled: true };
    const item = target.choices[options.findIndex(option => option.key === answer.key)];
    if (!item || answer.action !== 'select') return stop;
    target.provider = item.id;
  }
  if (!target.setup) {
    const allowed = new Set(permitted(catalog));
    const rows = target.rows.filter(row => allowed.has(row) && row.id && row.readRevision);
    if (!rows.length) return stop;
    if (target.ask) {
      const options = rows.map((row, index) => {
        const info = binding(catalog, kind(row));
        return { key: String(index), name: [row.name, info?.environment].filter(Boolean).join(' · '),
          source: info?.actor === 'service' ? 'service' : source(catalog, row), tags: tags.safe(row.tags) };
      });
      const answer = await ask({ kind: 'select', provider: target.provider, title: '这次使用哪个连接？', options });
      if (!answer) return { cancelled: true };
      const index = options.findIndex(item => item.key === answer.key);
      if (answer.action !== 'select' || index < 0) return stop;
      selected = choice(catalog, rows[index]);
      catalog = await refresh();
    } else selected = choice(catalog, rows[0]);
  }
  for (;;) {
    const provider = selected?.provider || target.provider;
    const info = binding(catalog, provider);
    if (tags.isManaged(provider) && !info) return stop;
    const profile = config.accountLogin(provider);
    const display = info ? managedLabel(info) : labels[provider] || provider;
    if (target.setup || reconnect || independent) {
      const boundAccount = reconnect && (info?.actor === 'user' || profile?.pinned);
      const prior = (independent || boundAccount) && locate(catalog, selected, permitted);
      if ((independent || boundAccount) && !prior) return stop;
      const answer = await ask({ kind: 'setup', setup: true, setupOnly: target.setupOnly, provider,
        label: boundAccount ? prior.name : display,
        title: independent ? '原连接无法续期，请新增独立连接。' : reconnect ? '重新登录并继续' : '连接 ' + display + ' 后继续',
        ...(reconnect ? { reconnectId: selected.id } : {}),
        ...(independent ? { requiresNewConnection: true } : {}), tags: prior ? tags.safe(prior.tags) : target.tags || [] });
      if (!answer) return { cancelled: true };
      if (answer.action !== 'connected' || !answer.id || reconnect && answer.id !== selected.id) return stop;
      // Both flows need a fresh grant. Only a reconnect can keep the saved ID.
      const existing = (independent || boundAccount) && catalog.personal;
      if (independent && existing.some(row => row.id === answer.id)) return stop;
      catalog = await refresh();
      const rows = permitted(catalog).filter(row => row.id === answer.id && (target.setupOnly || source(catalog, row) === 'personal') &&
        kind(row) === provider && row.readRevision && (target.explicit || []).every(tag => tags.safe(row.tags).some(value => value.toLowerCase() === tag)));
      if (rows.length !== 1 || reconnect && rows[0].name !== selected.server) return stop;
      if (existing && (rows[0].oauth?.provider !== provider || !rows[0].oauth.connectionId ||
          existing.some(row => row.oauth?.connectionId === rows[0].oauth.connectionId))) return stop;
      if (boundAccount && (rows[0].readRevision === selected.revision || rows[0].approvedTarget !== selected.target ||
          JSON.stringify(rows[0].tags || []) !== JSON.stringify(prior.tags || []))) return stop;
      if (target.setupOnly) {
        remember?.(catalog, rows[0]);
        return { stop: '宿主已确认连接已启用，连接名称为 ' + JSON.stringify(rows[0].name) +
          '。仅告知用户已完成配置，不再创建、导入、登录或调用外部工具，未验证的权限不作承诺。' };
      }
      selected = choice(catalog, rows[0]);
      target.setup = false;
      attempted = true;
      reconnect = false;
      independent = false;
    }
    const row = locate(catalog, selected, permitted);
    if (!row) return stop;
    const db = database(row);
    const login = profile && row.oauth?.provider === provider;
    const desktopLogin = selected.kind === 'personal' && row.storage === 'local' && !!row.oauth;
    if ((login || desktopLogin) && target.writing)
      return { stop: '此账号登录仅授权读取。请告知用户当前连接无法写入，不要改用其他账号或直接访问服务。' };
    if (target.writing && process.env.SODUWORK_CHAT_CONNECTOR_WRITES !== '0' &&
        supported(provider, row.writeTool)) {
      selected.mode = 'confirm';
      selected.writeTool = row.writeTool;
    }
    if (db && target.updateOnly) {
      if (selected.writeTool !== 'database_change')
        return { stop: '已选中数据库连接，但本轮未获修改记录的权限。请提示用户检查记录增删改授权，不要改用其他连接或直连数据库。' };
      selected.updateOnly = true;
    }
    if (!selected.mode) {
      if (!target.writing && !db && !reviewed(row)) return { ...selected, custom: true, picked: target.ask };
      return stop;
    }
    if (!desktopLogin && !info && !db && !['google-drive', 'feishu'].includes(selected.provider) && !(login && profile.pinned)) return selected;
    const state = await verify(row, selected);
    if (state === 'verified' || state === 'file' && db?.setup?.auth?.mode === 'file') return selected;
    if (state === 'configured' && (info || db || desktopLogin)) {
      if (target.writing || selected.mode !== 'read' || db && !anonymousRead(row, selected, db)) return stop;
      const answer = await ask({ kind: 'select', title: db ? '连接可用，未验证账号身份。是否继续只读查询？' : '账号身份尚未核实，是否继续只读查询？',
        options: [{ key: '0', name: [row.name, info?.environment].filter(Boolean).join(' · '),
          source: info?.actor === 'service' ? 'service' : selected.kind, tags: tags.safe(row.tags) }] });
      if (!answer) return { cancelled: true };
      if (answer.action !== 'select' || answer.key !== '0') return stop;
      const current = locate(await refresh(), selected, permitted);
      if (!current?.readAvailable || db && (!isDatabase(current) || !anonymousRead(current, selected, db))) return stop;
      return selected;
    }
    if (!target.writing && !attempted && info && state === 'new_connection' &&
        selected.kind === 'personal' && row.oauth?.provider === provider) {
      independent = true;
      continue;
    }
    if (!target.writing && !attempted && state === 'needs_auth' && selected.kind === 'personal' &&
        (provider === 'feishu' || (info || profile?.pinned) && row.oauth?.provider === provider)) {
      reconnect = true;
      continue;
    }
    if (desktopLogin && state === 'needs_auth')
      return { stop: '本机授权已失效。请提示用户从连接器目录重新授权，无法核实原账号时请新增连接。不要切换账号或尝试直连。' };
    const title = state === 'offline' ? '执行机离线，启动后可重试' :
      state === 'needs_auth' ? '账号或权限验证未通过' : '连接验证未通过';
    const answer = await ask({ kind: 'retry', retry: true, provider: selected.provider, title, label: selected.server });
    if (!answer) return { cancelled: true };
    if (answer.action !== 'retry') return stop;
    catalog = await refresh();
    reconnect = false;
  }
}
// A missed verb must never downgrade a managed account to a legacy
// unrestricted grant. Untargeted turns cannot use reviewed connectors.
function reviewed(row) {
  return tags.isManaged(row.templateKey) || row.readAvailable === true || Boolean(row.writeTool) ||
    Boolean(declaration(kind(row))?.conversationWriteTool);
}
module.exports = { intent, resolve, locate, probe, reviewed, isDatabase, databaseRequest, followUp, compatible, requestsSelection, paging, referencesResult };
