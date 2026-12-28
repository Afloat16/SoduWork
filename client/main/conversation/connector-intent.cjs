'use strict';

// Shared by the local admission check and the trusted account resolver.
// This module never loads a directory, provider manifest or grant.
const tags = require('../../core/connector-tags');
const credentials = require('../../core/creation-credentials');

const roles = /生产|测试|预发|开发|正式|线上|个人|工作|公司|\b(?:production|prod|staging|sandbox|test|personal|work)\b/gi;
const softDelete = /(?:逻辑|软)\s*删|(?:标记|设置|设|改)(?:为|成)\s*已删除|\bsoft[ -]delete\b/i;
const restore = /恢复|还原|(?:取消|撤销).{0,40}删除|(?:改|设|标记)(?:为|成|回)未删除|\b(?:restore|undelete)\b/i;
const read = /查|找|搜索|列出|评审|审阅|审核|看看|看一下|打开|读取|统计|获取|汇总|整理|总结|检索|显示|有哪些|多少|\b(?:find|show|open|read|list|check|search|query|count|review|summarize|look up)\b/i;
const write = /发送|发给|发邮件|发信|寄给|写入|发一封|删除|删掉|建表|改表|删表|加列|删列|加字段|改为|改成|添加(?=.{0,16}(?:字段|列|记录|文档|索引|一条数据|一行数据))|清空|新增|新建|创建|更新|修改|上传|转发|插入|导出|同步|复制|付款|\b(?:send|write|delete|create|update|alter|drop|add|remove|upload|insert|export|forward|sync|copy|pay)\b/i;
const resultWrite = /回复|改回|设为|设置为|标记为|\breply\b/i;
const explain = /如何|怎么|为什么|什么是|解释|什么意思|介绍|教程|示例|样例|模拟|代码(?!仓库)|文档说明|\b(?:how to|what is|explain|example|tutorial|mock)\b/i;
const negative = /不要|别用|不使用|不用|排除|除了|别选|do not|don't|exclude |except /i;
const configure = /^(?:(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?(?:再)?(?:连接|接入|连上|接一个|添加一个|配置)|connect (?:another |to )?)/i;

// Opening a local surface or describing a future package does not select an
// account. Only inspect the leading clause so queries can still mention apps.
function localRequest(text) {
  const clause = text.trimStart().split(/[，,。.!！?？:：;；\r\n]/, 1)[0].trimEnd();
  const request = clause.replace(/^(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?\s*/, '').replace(/吧$/, '');
  if (/^(?:打开|(?:please\s+)?open\s+)/i.test(request))
    return /(?:即用|插件|技能|设置|\b(?:app|plugin|skill|settings))$/i.test(request);
  if (/^(?:please\s+)?(?:create|build|make|develop)\s+/i.test(clause)) {
    const object = clause.split(/\s(?:that|for|to|with|in|on|about|using|named|called)\s/i, 1)[0].trimEnd();
    return /\b(?:app|plugin|skill)$/i.test(object);
  }
  if (!/(?:即用|插件|技能|\b(?:app|plugin|skill))(?:[（(][^()（）]{1,24}[）)])?$/i.test(request)) return false;
  return /^(?:创建|新建|制作|开发|生成|做|编?写(?!入)|添加)/.test(request) ||
    /^(?:把|将).*(?:做成|制成|保存为|整理成)/.test(request);
}

// Require an action on a prior result. A bare acknowledgement is neither
// a connector selection nor permission to execute a pending operation.
// A past action identifies the result, not the operation being requested now.
const previousResult = text => text.replace(/(刚才|之前|上次|上一轮)(?:修改|更新|新增|创建|发送|回复)过?的(?=记录|数据|邮件|消息|文件|文档|工单|任务|订单)/g, '$1的');
function paging(text) {
  return /^(?:请|帮我|请帮我)?(?:继续|查看|显示|获取|翻到|打开)?(?:[下上]一|第[0-9一二两三四五六七八九十百千]+)页[。!！]?$/i.test(text.trim()) ||
      /^(?:show |open )?(?:the )?(?:(?:next|previous) page|page \d+)[.!]?$/i.test(text.trim());
}
function followUp(text) {
  if (!text || text.length > 800 || /[\r\n@`#“”「」]|:\/\/|切换|换个|换一个|另一个|其他账号/.test(text) ||
      tags.selectionTarget(text) || localRequest(text) ||
      explain.test(text) || negative.test(text) || configure.test(text.trim()) || credentials.contains(text) ||
      tags.services(text).length) return false;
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
      credentials.contains(input) || localRequest(input)) return false;
  if (tags.hashtags(input).length) return true;
  const command = tags.selectionTarget(input);
  if (rows.some(row => tags.namedTarget(input, command, row.name))) return true;
  return Boolean((command || read.test(input) || write.test(input) || restore.test(input)) &&
    (tags.service(input) || /数据库|\bdatabase\b/i.test(input)));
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

function parse(text) {
  if (!text || text.length > 16384 || credentials.contains(text) || localRequest(text)) return;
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
  const writing = !status && (write.test(action) || updateOnly || resultWrite.test(action));
  const setupOnly = configure.test(prose.trim()) && !writing && !read.test(prose) && !negative.test(prose);
  let family = '';
  if (/数据库|(?:订单|生产|测试|业务|报表|库存|客户)库|\bdatabase\b/i.test(prose)) family = 'database';
  else if (/云盘|网盘/.test(prose)) family = 'drive';
  else if (/邮件|邮箱/.test(prose)) family = 'mail';
  return { plain, normalized, prose, writing, updateOnly, setupOnly, family };
}

function requested(value) {
  if (typeof value !== 'string') return false;
  const parsed = parse(value.trim());
  if (!parsed) return false;
  const { plain, normalized, prose, writing, setupOnly, family } = parsed;
  if (negative.test(prose)) return false;
  if (tags.hashtags(normalized).length) return true;
  // The short selector also prefixes ordinary words. Look for a
  // delimited name or an explicit account selection before reading a catalog.
  const command = prose.trim(), target = tags.selectionTarget(command);
  if (target && (tags.selectionTarget(command, { switchOnly: true }) || /^请?使用\s*[^\s,;。]+$/.test(command) ||
      /[\s,;。]/.test(command) && (read.test(target) || writing || !/\s/.test(target)))) return true;
  if (followUp(plain) || databaseRequest(plain)) return true;
  if (!setupOnly && !writing && !read.test(prose)) return false;
  return Boolean(family || tags.services(prose).length || /服务|代码仓库/.test(prose));
}

function hasBinding(turn) {
  return Boolean(turn.excludePlatforms?.length || turn.excludeServers?.some(name => name !== 'soduwork-media'));
}

function hasBindingRole(text) {
  const mutating = write.test(text) || restore.test(text) || resultWrite.test(text);
  for (const role of text.matchAll(roles)) {
    // Ownership words can be part of unrelated nouns such as "worksheet".
    // Keep environment qualifiers even in compound resource names.
    if (!/^(?:工作|公司|个人)$/.test(role[0])) return true;
    const rest = text.slice(role.index + role[0].length, role.index + 64);
    // A write may qualify a resource through a compound account name.
    if (!/^\p{Script=Han}/u.test(rest) || /^(?:的|环境|[账帐][户号]|连接|邮箱|库)/.test(rest) ||
        (mutating ? rest.includes('数据库') : rest.startsWith('数据库')) ||
        tags.services(rest, { atStart: !mutating }).length) return true;
  }
  return false;
}

function requiresBindingCheck(turn, { unmatched = false } = {}) {
  if (!hasBinding(turn) || !turn.text) return false;
  const text = turn.text.normalize('NFKC').trim();
  if (tags.hashtags(text).length) return true;
  // A bare switch may name a custom connection. Only a complete directory
  // can rule that out; explicit account or service switches still fail closed.
  const target = tags.selectionTarget(text);
  if (target) {
    const operation = read.test(target) || write.test(target) || restore.test(target) || resultWrite.test(target);
    if (tags.selectionTarget(text, { switchOnly: true })) return !unmatched || operation || referencesResult(target) ||
      hasBindingRole(target) || /[账帐][号户]|连接|邮箱|环境|库|服务|\b(?:account|connection|database|server)\b/i.test(target) ||
      tags.services(target).length > 0;
    if (!unmatched && operation && /[\s,;。]/.test(target)) return true;
  }
  return !explain.test(text) && hasBindingRole(text) &&
    (/数据库|\bdatabase\b/i.test(text) || tags.services(text).length > 0);
}

module.exports = { parse, requested, hasBinding, requiresBindingCheck, roles, read, negative, databaseRequest, requestsSelection,
  followUp, paging, referencesResult };
