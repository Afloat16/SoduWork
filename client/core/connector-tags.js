/* User-defined labels are hints for selecting existing grants, never identities or permissions. */
(function (root) {
  'use strict';
  const fold = value => value.normalize('NFKC').toLowerCase();
  const systemTools = Object.freeze({
    'mcp-filesystem':'文件与目录', 'mcp-git':'Git 仓库', 'mcp-fetch':'网页内容读取',
    'mcp-time':'时间与时区', 'mcp-memory':'结构化记忆', 'mcp-sequential-thinking':'结构化推理',
  });
  const isSystem = key => Object.hasOwn(systemTools, key);
  const databaseAliases = {
    postgres: ['postgresql', 'postgres', 'pg'], mongodb: ['mongodb', 'mongo'], mysql: ['mysql'],
    redis: ['redis'], sqlite: ['sqlite'], elasticsearch: ['elasticsearch'], clickhouse: ['clickhouse'],
  };
  const aliases = { __proto__: null, ...databaseAliases,
    feishu: ['飞书', 'feishu', 'lark'], wecom: ['企业微信', 'wecom'], dingtalk: ['钉钉', 'dingtalk'],
    gmail: ['gmail'], 'google-drive': ['google drive', 'google-drive', '谷歌云盘', '谷歌硬盘', '谷歌云端硬盘'], outlook: ['outlook'],
    'aliyun-ecs': ['阿里云 ecs', 'aliyun-ecs'], 'aws-ec2': ['amazon ec2', 'aws-ec2'],
    'huawei-cloud': ['华为云 ecs', 'huawei-cloud'], 'tencent-cloud': ['腾讯云 cvm', 'tencent-cloud'],
    'volcengine-ecs': ['火山引擎 ecs', 'volcengine-ecs'],
  };
  const brand = typeof module !== 'undefined' && module.exports ? require('./connector-brand') : root.SoduWorkConnectorBrand;
  for (const [key, name] of Object.entries(systemTools)) aliases[key] = [key, fold(name)];
  for (const key of Object.keys(brand?.files || {})) aliases[key] ||= [key, key.replaceAll('-', ' ')];
  for (const [name, key] of Object.entries(brand?.names || {})) {
    const tokens = aliases[key] ||= [key];
    if (!tokens.includes(name)) tokens.push(fold(name));
  }
  const sensitive = /(?:password|token|secret|密码|密钥|令牌|^sk-|^gh[pousr]_|^akia[A-Z0-9]{16}|^ya29\.|^eyJ.{8,}\.)/i;
  const valid = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]*[\p{L}\p{N}])?$/u;
  function normalize(values) {
    if (!Array.isArray(values) || values.length > 64) throw Error('Invalid tags');
    const result = new Map();
    for (const raw of values) {
      if (typeof raw !== 'string' || raw.length > 128 || /\p{C}/u.test(raw)) throw Error('Invalid tag');
      const value = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
      if (!valid.test(value) || sensitive.test(value) || [...value].length > 24) throw Error('Invalid tag');
      if (!result.has(fold(value))) result.set(fold(value), value);
    }
    if (result.size > 10) throw Error('Too many tags');
    return [...result.values()];
  }
  function safe(tags) {
    try { return normalize(tags); } catch { return []; }
  }
  const format = tags => safe(tags).map(tag => tag.includes(' ') ? '#[' + tag + ']' : '#' + tag).join(' ');
  function parse(value) {
    const input = value.trim().normalize('NFKC');
    if (!input) return [];
    const parts = input.includes('#') ? input.replace(/#\[([^\]]+)\]/g, '#$1').split(/#|[,、;，；]+/) : input.split(/[,、;，；]+/);
    return normalize(parts.map(value => value.trim()).filter(Boolean));
  }
  const escaped = text => text.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  function mentions(text, token) {
    return !!token && new RegExp((/^[a-z0-9_]/.test(token) ? '(?:^|[^a-z0-9_])' : '') + escaped(token) +
      (/[a-z0-9_]$/.test(token) ? '(?![a-z0-9_])' : ''), 'i').test(text);
  }
  function hashtags(text) {
    const labels = [];
    let referenceEnd = -1;
    for (const match of text.matchAll(/(?<![a-zA-Z0-9_/=])#(?:\[([^\]\n]+)\]|([\p{L}\p{N}_.-]+))/gu)) {
      // Repository issue numbers are content, not an account selector. A
      // bracketed numeric tag remains explicit even in a code review request.
      if (!match[1] && /^\d/.test(match[2])) {
        const prefix = text.slice(Math.max(0, match.index - 48), match.index);
        const inList = referenceEnd >= 0 && /^[\s,，、&]*(?:and|or|和|及|与|或)?$/i.test(text.slice(referenceEnd, match.index).trim());
        if (inList || /(?:^|[^a-z0-9_])(?:prs?|pull requests?|issues?|mrs?|merge requests?|工单|议题|合并请求|拉取请求)\s*[:：]?\s*$/i.test(prefix)) {
          referenceEnd = match.index + match[0].length;
          continue;
        }
      }
      referenceEnd = -1;
      labels.push((match[1] || match[2]).replace(/\.$/, ''));
    }
    return labels;
  }
  // During setup, only standalone tags in the command line can be public.
  // URI fragments and subsequent configuration lines stay in the renderer.
  function setupHashtags(text) {
    const header = text.trimStart().split(/[\r\n]/, 1)[0];
    return hashtags(header.replace(/\b(?:jdbc:)?[a-z][\w.+-]{0,63}:\/\/\S+/gi, ' ')
      .replace(/(?<=[^\s，,」])#/g, ' '));
  }
  function services(text, { atStart = false, atEnd = false } = {}) {
    const input = fold(text).replace(/[」”'"]$/, '');
    return Object.keys(aliases).filter(key => aliases[key].some(alias =>
      (!atStart || input.startsWith(alias)) && (!atEnd || input.endsWith(alias)) && mentions(input, alias)));
  }
  function service(text, options) {
    const found = services(text, options);
    return found.length === 1 ? found[0] : '';
  }
  // Only derive public labels from explicit tags, a short service qualifier,
  // or a known purpose. Never inspect a database host, file, field reply or credential.
  function suggest(text, provider = '') {
    if (typeof text !== 'string' || !text || /(?:\w+:\/\/|@|[\r\n]|密码|密钥|令牌|password|secret|token|authorization)/i.test(text)) return [];
    const input = text.slice(0, 512).normalize('NFKC');
    const result = [];
    const add = raw => {
      const label = safe([raw])[0];
      if (label && !result.some(item => fold(item) === fold(label)) && result.length < 10) result.push(label);
    };
    hashtags(input).forEach(add);
    const explicit = input.match(/(?:标签|\btags?\b)\s*(?:是|为|有|:|=)?\s*([^。!？?\n#]+)/i);
    if (explicit) explicit[1].split(/[,、;，；\s]+/).forEach(add);
    if (result.length) return result;
    const name = service(input) || fold(provider || '').replace(/^connector-/, '');
    const targets = aliases[name] || (name ? [name, name.replaceAll('-', ' ')] : []);
    const sentence = input.split(/[,，。!！?？;；]/)[0];
    const prefix = sentence.replace(/^(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?(?:再)?(?:连接|接入|连上|添加|新建|新增|创建|配置|设置|connect (?:to )?)\s*(?:另一个|一个|个(?!人)|我的)?\s*/i, '');
    const target = targets.find(token => mentions(fold(prefix), token));
    const signals = /生产环境|测试环境|开发环境|预发布|生产|正式|测试|开发|预发|线上|线下|沙箱|个人|工作|公司|总部|海外|华东|华南|华北|华中|西南|西北|东北|财务|订单|库存|销售|采购|运营|研发|人事|市场|客服|报表|分析|项目管理|(?<![a-z0-9_])(?:prod(?:uction)?|staging|dev|test|sandbox|personal|work|finance|sales)(?![a-z0-9_])/gi;
    // Treat words before the service name as tags only after an explicit connection command.
    if (target && prefix !== sentence) {
      const before = prefix.slice(0, fold(prefix).indexOf(target)).replace(/[的「“‘"\s]+$/u, '');
      for (const part of before.split(/[的\s、]+/)) {
        if (!part || !/^[\p{L}][\p{L}\p{N}_.-]{0,15}$/u.test(part) || /^(?:新|我的|另一个|第二个|另外一个|另一个新的|一个|其他|新的|另|再|the|a|another|my|our)$/i.test(part)) continue;
        const separate = part.match(signals) || [];
        if (separate.length > 1 && separate.join('') === part.replace(/(?:数据)?库$/u, ''))
          separate.forEach(label => add(label.replace(/环境$/, '')));
        else add(part.replace(/^(生产|测试|开发)环境$/, '$1'));
      }
    }
    for (const hit of input.matchAll(/(?:用于|给|供|负责|属于|为)([\p{L}\p{N}_-]{1,12}?(?:项目|团队|分公司|事业部|门店|部门|业务线|工作室))(?=使用|的|[，,。!\s]|$)/gu))
      add(hit[1]);
    for (const hit of input.matchAll(signals)) {
      const value = hit[0].replace(/环境$/, '');
      if (!result.some(tag => tag.includes(value))) add(value);
    }
    return result;
  }
  function kind(row) {
    if (isManaged(row.templateKey)) return row.templateKey;
    const name = fold(String(row.name || ''));
    if (/^feishu(?:-|$)/.test(name)) return 'feishu';
    const provider = row.provider || (typeof row.templateKey === 'string' && row.templateKey.replace(/^connector-/, '')) || row.args?.[0];
    if (typeof provider === 'string' && provider) return fold(provider);
    return name.replace(/ \(\d+\)$/, '');
  }
  // Renderer scripts can load before the bundled setup catalog. Never let
  // connection names, form values or a row's own metadata declare its type.
  function isDatabase(row) {
    if (!row || row.apiDefinition || row.type && row.type !== 'stdio' || row.command && row.command !== 'soduwork-connector') return false;
    const args = row.args || [];
    if (!Array.isArray(args) || args.length > 1) return false;
    const key = row.templateKey || (row.command === 'soduwork-connector' && args.length && 'connector-' + args[0]);
    if (typeof key !== 'string' || !key.startsWith('connector-') || args.length && key !== 'connector-' + args[0]) return false;
    const setup = root.SoduWorkConnectorSetup?.setup;
    return setup ? setup({ key })?.kind === 'database' : Object.hasOwn(databaseAliases, key.slice('connector-'.length));
  }
  // Routing and name matching must agree on when a user is picking a new account.
  const switchPrefix = /^(?:(?:请|麻烦)?(?:帮我|给我|为我)?\s*切换到\s*|(?:please\s+)?switch\s+to\s+)/i;
  function selectionTarget(text, { switchOnly = false } = {}) {
    const input = fold(text.trim());
    const rest = input.replace(switchOnly || switchPrefix.test(input) ? switchPrefix : /^(?:请)?(?:使用|用|选择|选|use )\s*/, '');
    return rest === input ? '' : rest;
  }
  function namedTarget(text, command, name) {
    if (typeof name !== 'string' || !name) return false;
    const label = fold(name);
    return label === text.trim() || command === label ||
      command.startsWith(label) && /^[\s,;。]/.test(command.slice(label.length));
  }
  function match(text, rows, databaseProvider = isDatabase) {
    const none = { status: 'none', rows: [] };
    if (typeof text !== 'string' || !Array.isArray(rows) || !text.trim()) return none;
    const input = fold(text);
    const ids = hashtags(input);
    const prose = input.replace(/#(?:\[[^\]\n]+\]|[\p{L}\p{N}_.-]+)/gu, ' ');
    const providers = [...new Set([...Object.keys(aliases), ...rows.map(kind)])].filter(key => key && (aliases[key] || [key, key.replaceAll('-', ' ')])
      .some(alias => mentions(prose, alias)));
    const database = !providers.length && /数据库|\bdatabase\b/i.test(prose);
    const pool = providers.length ? rows.filter(row => providers.includes(kind(row))) :
      database ? rows.filter(row => databaseProvider(row) === true) : rows;
    const labels = new Map(pool.map(row => [row, safe(row.tags).map(fold)]));
    const terms = new Set([...labels.values()].flat());
    const exact = ids.length > 0;
    const found = exact ? ids : [...terms].filter(tag => mentions(prose, tag));
    const needed = exact ? ids : found.filter(tag => !found.some(longer => longer !== tag && longer.includes(tag)));
    const ambiguous = candidates => ({ status: 'ambiguous', rows: candidates });
    const negative = /不要用|别用|不用|排除|不要选|除了|不要使用|不使用|别选|do not use|don't use|except |exclude /.test(prose);
    if (negative && (providers.length || database || needed.length)) return ambiguous(pool);
    if (providers.length > 1 && needed.length) return ambiguous(pool);
    const command = selectionTarget(prose);
    const named = pool.filter(row => {
      if (typeof row.name !== 'string' || !row.name) return false;
      const label = fold(row.name);
      if (aliases[kind(row)]?.includes(label)) return false;
      if (namedTarget(prose, command, label)) return true;
      return providers.length === 1 && label !== kind(row) && mentions(prose, label);
    });
    if (named.length && (negative || named.length > 1)) return ambiguous(named);
    if (named.length && !exact) return { status: 'match', rows: named };
    if (!needed.length) {
      if (providers.length === 1 || database) {
        if (pool.length > 1) return ambiguous(pool);
        if (pool.length === 1 && (pool[0].connectionId && pool[0].connectionId !== 'default' ||
            isSystem(providers[0]) && pool[0].templateKey === providers[0]))
          return { status: 'match', rows: pool };
      }
      return none;
    }
    const hits = (named.length ? named : pool).filter(row => needed.every(tag => labels.get(row).includes(tag)));
    if (hits.length > 1) return ambiguous(hits);
    if (!hits.length) return { status: 'missing', rows: [] };
    return { status: 'match', rows: hits };
  }
  const isManaged = key => typeof key === 'string' && /^managed:[a-z0-9][a-z0-9_.-]{0,63}$/.test(key);
  const api = Object.freeze({ normalize, safe, format, parse, suggest, service, services, match, hashtags, setupHashtags,
    isSystem, isManaged, isDatabase, mentions, kind, selectionTarget, namedTarget });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SoduWorkConnectorTags = api;
})(typeof window === 'object' ? window : globalThis);
