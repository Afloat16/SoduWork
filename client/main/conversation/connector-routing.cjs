'use strict';
const tags = require('../../core/connector-tags');
const credentials = require('../../core/creation-credentials');
const { fetchWithDeviceAuthRetry } = require('../device-auth-request');

const { provider: declaration } = require('./connector-provider.cjs');
const config = require('../../core/connector-setup');
const labels = { 'google-drive': 'Google Drive', postgres: 'PostgreSQL', mysql: 'MySQL', gmail: 'Gmail',
  feishu: '飞书', outlook: 'Outlook', onedrive: 'OneDrive', 'microsoft-teams': 'Microsoft Teams' };
const { supported } = require('./connector-write.cjs');
const softDelete = /(?:逻辑|软)\s*删|(?:标记|设置|设|改)(?:为|成)\s*已删除|\bsoft[ -]delete\b/i;
const restore = /恢复|还原|(?:取消|撤销).{0,40}删除|(?:改|设|标记)(?:为|成|回)未删除|\b(?:restore|undelete)\b/i;
const read = /查|找|搜索|列出|评审|审阅|审核|看看|看一下|读取|统计|获取|汇总|整理|总结|检索|显示|有哪些|多少|\b(?:find|show|read|list|check|search|query|count|review|summarize|look up)\b/i;
const write = /发送|发给|发邮件|发信|寄给|写入|发一封|删除|删掉|建表|改表|删表|加列|删列|加字段|改为|改成|添加(?=.{0,16}(?:字段|列|记录|文档|索引|一条数据|一行数据))|清空|新增|新建|创建|更新|修改|上传|转发|插入|导出|同步|复制|付款|\b(?:send|write|delete|create|update|alter|drop|add|remove|upload|insert|export|forward|sync|copy|pay)\b/i;
const explain = /如何|怎么|为什么|什么是|解释|什么意思|介绍|教程|示例|样例|模拟|代码|文档说明|\b(?:how to|what is|explain|example|tutorial|mock)\b/i;
const negative = /不要|别用|不使用|不用|排除|除了|别选|do not|don't|exclude |except /i;
const configure = /^(?:(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?(?:再)?(?:连接|接入|连上|接一个|添加一个|配置)|connect (?:another |to )?)/i;
const roles = /生产|测试|预发|开发|正式|线上|个人|工作|公司|\b(?:production|prod|staging|sandbox|test|personal|work)\b/gi;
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

// Require an action on a prior result. A bare acknowledgement is neither
// a connector selection nor permission to execute a pending operation.
// A past action identifies the result, not the operation being requested now.
const previousResult = text => text.replace(/(刚才|之前|上次|上一轮)(?:修改|更新|新增|创建|发送|回复)过?的(?=记录|数据|邮件|消息|文件|文档|工单|任务|订单)/g, '$1的');
function paging(text) {
  return /^(?:请|帮我|请帮我)?(?:继续|查看|显示|获取|翻到|打开)?(?:[下上]一|第[0-9一二两三四五六七八九十百千]+)页[。!！]?$/i.test(text.trim()) ||
      /^(?:show |open )?(?:the )?(?:(?:next|previous) page|page \d+)[.!]?$/i.test(text.trim());
}
function followUp(text, catalog) {
  if (!text || text.length > 800 || /[\r\n@`#“”「」]|:\/\/|切换|换个|换一个|另一个|其他账号/.test(text) ||
      tags.selectionTarget(text) ||
      explain.test(text) || negative.test(text) || configure.test(text.trim()) || credentials.contains(text) ||
      tags.services(text).length || catalog && managedTarget(text, catalog).ids.length) return false;
  return paging(text) || referencesResult(text, { includePages: true });
}
// Explicit account selectors disable automatic routing, but they must not
// disable the target check for a reference within the same request.
function referencesResult(text, { includePages = false } = {}) {
  // Require a known result type or a standalone ordinal. An ordinal
  // modifying an unrelated noun cannot select a previous connection.
  const ordinal = /(?:第\s*(?:[1-9]\d*|[一二两三四五六七八九十百千]+)\s*|(?:这|那|上|下|该)一?)(?:条|行|封|份|个|项|张|篇|批|组|页)/;
  const result = /(?:这|那|该|上次|上面|上述|刚才|之前|上一轮|这些|那些|上一个|下一个)(?:查询?到|返回|列出|找到|获取|个)?的?/;
  const noun = /^(?:结果|数据|记录|邮件|文件|消息|文档|工单|任务|列表|表|附件|订单)/;
  const pronoun = /(?:把它|将它|它的详情|打开它|查看它|展开它|回复它|(?:刚才|之前|上次)(?:的)?(?:查询|搜索)结果)|\b(?:open|read|show|restore|update|delete|reply to) it\b/i;
  const english = /\b(?:this|that|these|those|previous|last|first|second|third) (?:one|items?|results?|rows?|records?|e?mails?|messages?|files?|documents?|issues?|tickets?)\b/i;
  text = previousResult(text);
  const item = ordinal.exec(text);
  const remainder = item && text.slice(item.index + item[0].length).trimStart();
  const reference = result.exec(text);
  const identified = item && (includePages || !item[0].endsWith('页')) &&
    (noun.test(remainder) || /^(?:$|的|[。!！?？,，])/.test(remainder) || remainder.search(write) === 0) ||
    reference && noun.test(text.slice(reference.index + reference[0].length));
  return (identified || pronoun.test(text) || english.test(text)) && (read.test(text) || write.test(text) || restore.test(text) ||
    /打开|展开|详情|详细信息|内容|下载|回复|标记|改回|设为|设置为|\b(?:open|expand|details|reply|download)\b/i.test(text));
}

// The legacy name/tag matcher accepts implicit labels to narrow an existing
// choice. A label in prose alone must not authorize a custom service or CLI.
function requestsSelection(text, rows) {
  const input = text.normalize('NFKC').trim().toLowerCase();
  if (input.length > 2000 || /[\r\n\x60]/.test(input) || explain.test(input) || negative.test(input) ||
      credentials.contains(input)) return false;
  if (tags.hashtags(input).length) return true;
  const command = tags.selectionTarget(input);
  if (rows.some(row => tags.namedTarget(input, command, row.name))) return true;
  return Boolean((command || read.test(input) || write.test(input) || restore.test(input)) &&
    (tags.service(input) || /数据库|\bdatabase\b/i.test(input)));
}

function compatible(text, row) {
  if (/邮箱|邮件|[一二三四五六七八九十\d这那上]封|\be?mail\b/i.test(text)) return ['gmail', 'outlook'].includes(kind(row));
  if (/云盘|网盘/.test(text)) return ['google-drive', 'onedrive', 'dropbox'].includes(kind(row));
  if (/数据库|数据表|表结构|表清单|主键|[a-z0-9_]\s*表|\b(?:database|tables?|rows?|columns?)\b/i.test(text)) return isDatabase(row);
  if (['gmail', 'outlook'].includes(kind(row)) && /删除状态|数据|记录|工单|项目|聊天|文档/.test(text)) return false;
  if (isDatabase(row)) return !/聊天|消息|文档|工单|文件|网页|链接|表格|报表|图表|导出|发给|发送|转发|上传|下载|回复|Excel|CSV|\b(?:files?|documents?|issues?|messages?|tickets?)\b/i.test(text);
  return true;
}

// A database-specific request can also start a fresh account selection.
function databaseRequest(text) {
  const tableText = text.replace(/(?<!`)`([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?)`(?!`)/gi, '$1');
  if (text.length > 800 || /[\r\n@#`]|:\/\/|邮件|网盘|文件|聊天|消息|网页|链接|表格|报表|图表|Excel|CSV/i.test(tableText) ||
      explain.test(text) || negative.test(text) || configure.test(text.trim()) || credentials.contains(text)) return false;
  const request = tableText.trim().replace(/^(?:please\s+|(?:请|麻烦)?(?:帮我|给我|为我)?(?:再|继续|重新)?\s*)/i, '');
  // An ordinal refers to a result row, never to its primary key or to an approval.
  const ordinal = /(?:第\s*(?:[1-9]\d*|[一二两三四五六七八九十百千]+)\s*|这|那|该|上一)(?:条|行)(?:数据|记录)/.exec(request);
  if (ordinal) {
    if (/^(?:查|读取|获取|显示|看看|更新|修改|删除|删掉|恢复|还原|撤销删除|(?:逻辑|软)\s*删)/.test(request)) return true;
    if (/^(?:将|把)/.test(request)) {
      const action = request.slice(ordinal.index + ordinal[0].length).trim();
      return restore.test(action) || /^(?:进行|做)?(?:(?:逻辑|软)\s*)?删(?:除|掉)?(?:了|吧)?(?:$|[，。！,\s])/.test(action) ||
        /^(?:的?[\p{L}\d_]{0,32})(?:改为|改成|改回|修改为|更新为|设为|设置为|标记为)/u.test(action);
    }
  }
  if (!/^(?:查|看一下|看看|找出|列出|显示|读取|统计|获取|更新|修改|删除|插入|新增|创建|建表|删表|改表|加列|删列|添加|(?:show|list|query|read|count|update|insert|delete|create|drop|alter)\b)/i.test(request)) return false;
  const schema = /表结构|表清单|表列表|库列表|有哪些表|(?:所有|全部)的?表(?!单|情|现|达|演|述|示)|数据表|建表|删表|改表|加列|删列|添加字段|列出表|\b(?:tables?|rows?|columns?|schemas?|databases?)\b/i;
  const rows = /(?:前|后|最新|最近)\s*(?:\d+|[一二两三四五六七八九十百千]+)\s*(?:条(?:数据|记录)|行(?:数据|记录)?)/;
  const identifier = /(?:^|[^a-z0-9_])[a-z_][a-z0-9_.]*\s*(?:表|的?记录|的?字段|的?数据|的?列)|(?:查询|查一下|查看|读取)\s*[a-z][a-z0-9]*_[a-z0-9_]+[。？?]?$/i;
  return schema.test(request) || rows.test(request) || identifier.test(request) ||
    /[\p{Script=Han}]表的?(?:所有|全部)?(?:数据|记录|字段)/u.test(request);
}

function intent(text, catalog, recall) {
  if (!text || text.length > 16384 || credentials.contains(text)) return;
  // Addresses, links and quoted message bodies cannot select a provider or
  // authorize new accounts. A short first line can request a write preview.
  const plain = text.includes('`') && databaseRequest(text) ? text.replaceAll('`', '') : text;
  const line = plain.split(/[\r\n`]/, 1)[0].replace(/https?:\/\/\S+|[a-z0-9._%+-]+@[a-z0-9.-]+/gi, ' ');
  if (explain.test(line) || (line !== plain || text.length > 2000) && !write.test(line)) return;
  const normalized = line.normalize('NFKC');
  const prose = normalized.replace(/#(?:\[[^\]\n]+\]|[\p{L}\p{N}_.-]+)/gu, ' ');
  const action = previousResult(prose).replace(/(?:已|未|逻辑|软)\s*删(?:除|掉)的(?=数据|记录|行)|(?:逻辑|软)?删除(?:状态|时间|标记)|的修改(?:时间|历史|记录)/g, '');
  const status = read.test(action) && /(?:是否|有没有|了吗|了没)/.test(action) && /删除|恢复|还原|修改/.test(action);
  const updateOnly = !status && (softDelete.test(action) || restore.test(prose));
  const writing = !status && (write.test(action) || updateOnly || /回复|改回|设为|设置为|标记为|\breply\b/i.test(action));
  const setupOnly = configure.test(prose.trim()) && !writing && !read.test(prose) && !negative.test(prose);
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
  else if (/数据库|(?:订单|生产|测试|业务|报表|库存|客户)库|\bdatabase\b/i.test(prose))
    pool = all(catalog).filter(isDatabase);
  else if (/云盘|网盘/.test(prose)) {
    pool = all(catalog).filter(row => ['google-drive', 'onedrive', 'dropbox'].includes(kind(row)));
    if (!pool.length) provider = 'google-drive';
  } else if (/邮件|邮箱/.test(prose)) {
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
