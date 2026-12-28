'use strict';
const crypto = require('node:crypto');
const { resultBinding, checkThread } = require('./connector-provider.cjs');

// A page only narrows an already authorized call. Keep keyed digests plus the
// minimum threading metadata needed to construct a reply. Never store bodies.
const sessions = new Map();
const salt = crypto.randomBytes(32);
const digest = value => crypto.createHmac('sha256', salt).update(JSON.stringify(value)).digest('hex');
const ttl = 10 * 60 * 1000;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const scalar = value => (typeof value === 'string' && value.length > 0 && value.length <= 4096) || Number.isSafeInteger(value);
const unavailable = '无法核实上轮结果中的目标，未执行。请重新查询并确认具体对象，不要猜测标识或换用其他账号。';

function clear(scope) {
  clearTimeout(sessions.get(scope)?.timer);
  sessions.delete(scope);
}
function select(scope, binding) {
  if (sessions.get(scope)?.binding !== binding) clear(scope);
}

function ordinal(text) {
  const matches = [...text.normalize('NFKC').matchAll(/第\s*([0-9一二两三四五六七八九十百千]+)\s*(?:条|行|封|份|个|项|张|篇)|\b(first|second|third|\d+(?:st|nd|rd|th))\s+(?:one|row|record|e?mail|message|item|file|document|issue|ticket)s?\b/gi)];
  if (!matches.length) return;
  if (matches.length !== 1) return -1;
  const [, chinese, english] = matches[0];
  if (english) return ({ first: 1, second: 2, third: 3 })[english.toLowerCase()] || parseInt(english, 10);
  return number(chinese);
}

function number(chinese) {
  if (/^\d+$/.test(chinese)) return Number(chinese);
  const digits = '零一二三四五六七八九';
  const parts = chinese.replaceAll('两', '二').split('十');
  if (parts.some(n => n.length > 1 || !digits.includes(n)) || parts.length > 2) return -1;
  return parts.length === 1 ? digits.indexOf(parts[0]) :
    10 * (digits.indexOf(parts[0]) || 1) + digits.indexOf(parts[1]);
}

function pageRequest(text) {
  const matches = [...text.normalize('NFKC').matchAll(/(上|下)一页|第\s*([0-9一二两三四五六七八九十百千]+)\s*页|\b(previous|next) page\b|\bpage (\d+)\b/gi)];
  if (!matches.length) return;
  if (matches.length !== 1) return { page: -1 };
  const [, direction, chinese, english, digits] = matches[0];
  if (chinese || digits) return { page: number(chinese || digits) };
  return { step: direction === '上' || english?.toLowerCase() === 'previous' ? -1 : 1 };
}

// Keep the query and opaque tokens out of the session. Only the paging
// argument may change. In particular, never sort arrays or BSON predicates.
function position(source, args = {}) {
  const key = source.offset || source.cursor.argument;
  if (source.offset) args = { limit: 20, ...args };
  const fields = Object.keys(args).filter(k => k !== key).sort().map(k => [k, args[k]]);
  const query = digest([source.list, fields]);
  if (source.cursor) {
    const value = args[key];
    if (value !== undefined && (typeof value !== 'string' || !value || value.length > 10000)) return;
    return { query, token: digest([value]), back: [] };
  }
  const offset = args[key] === undefined ? 0 : args[key], limit = args.limit;
  if (Number.isSafeInteger(offset) && offset >= 0 && offset <= source.max &&
      Number.isSafeInteger(limit) && limit >= 1 && limit <= 100) return { query, offset, limit };
}

function matchesPage(source, args, request, last) {
  if (!last || args !== undefined && !plain(args)) return false;
  const current = position(source, args);
  if (current?.query !== last.query) return false;
  if (source.cursor) {
    const token = request.step === 1 ? last.next : request.step === -1 ? last.back.at(-1) : undefined;
    return current.token === token;
  }
  const target = request.step ? last.offset + request.step * last.limit : (request.page - 1) * last.limit;
  return current.offset === target && (target <= last.offset || last.more);
}

function navigation(source, args, data, count, request, last) {
  if (!source.offset && !source.cursor) return;
  const current = position(source, args);
  if (!current) return;
  if (source.cursor) {
    if (request) current.back = request.step === 1 ?
      [...last.back.slice(-7), last.token] : last.back.slice(0, -1);
    let value = data;
    for (const key of [source.cursor.next].flat()) {
      if (!plain(value) || !Object.hasOwn(value, key)) return current;
      value = value[key];
    }
    if (typeof value === 'string' && value && value.length <= 10000) {
      const next = digest([value]);
      if (next !== current.token && !current.back.includes(next)) current.next = next;
    }
  } else {
    // An empty final page has no primary-key metadata. It can navigate back
    // through the original query, but cannot become a selectable item.
    if (current.limit !== data.limit || current.offset !== data[source.offset] ||
        count > current.limit || count && !source.stable(args, data)) return;
    current.more = count === current.limit;
  }
  return current;
}

function sql(args, keys) {
  if (!args.table || !plain(keys) || !Object.keys(keys).length || !Object.values(keys).every(scalar)) return;
  return digest([args.schema ?? 'public', args.table, Object.keys(keys).sort().map(k => [k, keys[k]])]);
}
function mongo(collection, id) {
  if (scalar(id)) return digest([collection, id]);
  if (plain(id) && Object.keys(id).length === 1 && typeof id.$oid === 'string' && /^[a-f0-9]{24}$/i.test(id.$oid))
    return digest([collection, { $oid: id.$oid.toLowerCase() }]);
}
function rows(args, data) {
  const { primaryKey, columns, rows } = data;
  if (Array.isArray(rows) && !rows.length) return [];
  if (!Array.isArray(primaryKey) || !primaryKey.length || !Array.isArray(columns) ||
      new Set(columns).size !== columns.length || !primaryKey.every(key => typeof key === 'string' && columns.includes(key)))
    return;
  return rows.map(row => Array.isArray(row) && row.length === columns.length &&
    sql(args, Object.fromEntries(primaryKey.map(k => [k, row[columns.indexOf(k)]]))));
}

const relational = {
  list: 'read_rows', page: rows,
  offset: 'offset', max: 10000,
  stable: (args, data) => data.primaryKey?.length === 1 && args.order_by === data.primaryKey[0],
  target: args => sql(args, args.where),
};
const databases = {
  sqlite: relational, mysql: relational, postgres: relational,
  // A sorting key does not establish a unique ClickHouse row.
  clickhouse: { list: 'read_rows', page: () => undefined, target: () => undefined },
  mongodb: {
    list: 'find_documents',
    offset: 'skip', max: 100000,
    // The Runner defaults to _id when no sort is supplied.
    stable: args => args.sort === undefined || Array.isArray(args.sort) &&
      (!args.sort.length || args.sort.at(-1)?.[0] === '_id'),
    page: (args, data) => data.documents.map(doc => mongo(args.collection, doc._id)),
    target: args => mongo(args.collection, args.where?._id ?? (args.object_id ? { $oid: args.object_id } : args.filter?._id)),
  },
  elasticsearch: {
    list: 'search_documents', get: 'get_document',
    page: (args, data) => data.documents.map(doc => doc._index === args.index && scalar(doc._id) && digest([args.index, doc._id])),
    valid: (_, data) => data.found === true,
    target: args => scalar(args.id) && digest([args.index, args.id]),
  },
  redis: {
    list: 'scan_keys', get: 'get_value',
    valid: (args, data) => data.key === args.key && data.type !== 'none',
    page: (_, data) => data.keys.map(key => scalar(key) && digest(key)),
    target: args => scalar(args.key) && digest(args.key),
  },
};
function adapter(provider) {
  if (Object.hasOwn(databases, provider)) return databases[provider];
  const rule = resultBinding(provider);
  if (rule) return {
    list: rule.list, get: rule.get, cursor: rule.page,
    page: (_, data) => data[rule.items].map(item => scalar(item[rule.id]) && digest(item[rule.id])),
    valid: (args, data) => data[rule.id] === args[rule.argument],
    target: args => scalar(args[rule.argument]) && digest(args[rule.argument]),
  };
}

function replyTarget(data, messageId) {
  const id = /^[a-zA-Z0-9_-]{10,128}$/;
  if (data.id !== messageId || !id.test(messageId) || typeof data.threadId !== 'string' ||
      !id.test(data.threadId) || !Array.isArray(data.payload?.headers)) return;
  const fields = new Map();
  for (const header of data.payload.headers) {
    const name = header.name.toLowerCase();
    if (!['from', 'reply-to', 'subject', 'message-id', 'references'].includes(name)) continue;
    if (fields.has(name) || typeof header.value !== 'string' || /[\x00-\x1f\x7f]/.test(header.value)) return;
    fields.set(name, header.value.trim());
  }
  const recipient = fields.get('reply-to') ?? fields.get('from');
  const to = recipient?.match(/^(?:[^<>,;@]*<([^<>,;\s]+)>|([^<>,;\s]+))$/);
  const subject = fields.get('subject'), inReplyTo = fields.get('message-id');
  if (!to || !subject || !inReplyTo || inReplyTo.length > 512) return;
  const headers = [fields.get('references'), inReplyTo].filter(Boolean).join(' ');
  const reply = { messageId, threadId: data.threadId, inReplyTo, references: headers };
  checkThread(reply);
  return { address: digest([to[1] || to[2], subject]), reply };
}

// Bind ordinal proposals to the page as it existed BEFORE this turn, so a
// model cannot replace that page by issuing a second query before approval.
function begin(scope, binding, choice, text, followUp = false) {
  const source = adapter(choice.provider);
  if (!source) return;
  const previous = sessions.get(scope);
  const prior = previous && previous.binding === binding ? previous.page : undefined;
  const requested = pageRequest(text);
  const canPage = Boolean(source.offset || source.cursor);
  const firstPage = canPage && !prior && requested?.page === 1;
  const paging = !firstPage && requested;
  // Chinese time ranges share a classifier with result items. Keep write checks unchanged.
  if (choice.mode === 'read')
    text = text.replace(/个(?=(?:月|季度|(?:星期|周)[一二三四五六日天]?|小时|工作日)(?:的|内|初|底|末|以来|至今|有|订单|[\s\p{P}]|$))/gu, ' ');
  let index = ordinal(text);
  const adjacent = text.match(/(上|下)一(?:条|行|封|份|项|个|张|篇)|\b(previous|next) (?:one|row|record|e?mail|message|file|item)\b/i);
  if (adjacent) {
    const position = prior?.ids.indexOf(prior.focus) ?? -1;
    index = index !== undefined || position < 0 ? -1 :
      position + (adjacent[1] === '上' || adjacent[2]?.toLowerCase() === 'previous' ? 0 : 2);
  }
  const replying = choice.writeTool === 'send_message' && /回复|\breply\b/i.test(text);
  const referring = followUp || replying || index !== undefined || /(?:这|那|该)一?(?:条|行|封|份|项|个|张|篇)|(?:上次|刚才|之前|上一轮)(?:修改|更新|打开|查看)过?的(?:数据|记录|邮件|文件|文档|工单)|\b(?:this|that) (?:one|row|record|e?mail|message|file|item)\b/i.test(text);
  const expected = index !== undefined ? prior?.ids[index - 1] : prior?.focus;
  const state = { binding, page: prior };
  clear(scope);
  if (sessions.size >= 64) clear(sessions.keys().next().value);
  sessions.set(scope, state);
  const live = () => sessions.get(scope) === state;
  function store(page) {
    if (!live()) return;
    clearTimeout(state.timer);
    state.page = page;
    state.timer = setTimeout(() => clear(scope), page ? Math.max(0, page.expires - Date.now()) : ttl);
    state.timer.unref();
  }
  store(referring || paging ? prior : undefined);
  function reply(args) {
    const target = prior?.mail;
    if (!replying || !target || expected !== prior.focus || !plain(args) || digest([args.to, args.subject]) !== target.address) return;
    if (Object.hasOwn(args, 'reply') && (!plain(args.reply) || Object.keys(args.reply).length !== 4 ||
        Object.entries(target.reply).some(([k, v]) => args.reply[k] !== v))) return;
    return { ...args, reply: { ...target.reply } };
  }
  const detail = tool => tool === source.get || choice.provider === 'redis' && tool === 'get_type';
  function matches(tool, args, writing) {
    if (!live()) return false;
    if (firstPage) {
      if (writing || index !== undefined) return false;
      if (tool === source.list) {
        if (lists || args !== undefined && !plain(args)) return false;
        const start = position(source, args);
        return source.offset ? start?.offset === 0 : start?.token === digest([undefined]);
      }
      if (detail(tool)) return !!(lists && plain(args) && state.page?.ids.includes(source.target(args)));
    }
    if (paging) {
      if (!canPage || writing || index !== undefined || !prior || prior.expires <= Date.now()) return false;
      if (tool === source.list) return lists === 0 && matchesPage(source, args, paging, prior.navigation);
      return !!(detail(tool) && lists && plain(args) && state.page?.ids.includes(source.target(args)));
    }
    if (writing && tool === 'send_message' && !replying && args?.reply !== undefined) return false;
    if (!referring) return true;
    if (writing && replying) return expected && prior.expires > Date.now() && Boolean(reply(args));
    if (writing && (tool !== 'database_change' || !['update', 'delete'].includes(args?.operation))) return false;
    if (!writing && tool !== source.list && !detail(tool)) return true;
    if (!expected || prior.expires <= Date.now() || !plain(args)) return false;
    if (tool === source.list && source.get) return false;
    return source.target(args) === expected;
  }
  let sequence = 0, lists = 0, details = 0, changed = false;
  function reading(tool, args) {
    if (tool !== source.list && !detail(tool) || !live()) return;
    // After a write, only a read of the same entity can retain the focus.
    // A different result makes the next reference ambiguous.
    const confirmed = changed && state.page;
    if (changed && (!confirmed?.focus || !plain(args) || source.target(args) !== confirmed.focus)) {
      ++sequence;
      store(undefined);
      return;
    }
    // A list followed by detail reads still refers to the original ordered
    // page. Two independent lists in one turn cannot establish a unique page.
    if (detail(tool) && lists) return;
    const order = ++sequence;
    store(undefined);
    if (detail(tool) ? ++details > 1 : ++lists > 1) return;
    return result => {
      if (!live() || order !== sequence || result?.isError !== false) return;
      try {
        const envelope = JSON.parse(result.content[0].text);
        const data = envelope.result;
        if (envelope.server !== choice.server || envelope.tool !== tool || !data ||
            data.truncated || data.isError || data.error || data.exists === false || data.found === false) return;
        if (detail(tool) && !source.valid(args, data)) return;
        const ids = tool === source.list ? source.page(args, data) : [source.target(args)];
        if (!ids || !ids.length && !paging || ids.length > 500 || ids.some(id => !id) || new Set(ids).size !== ids.length) return;
        if (confirmed) {
          if (ids.length === 1 && ids[0] === confirmed.focus) store(confirmed);
          return;
        }
        if (!paging && referring && (ids.length !== 1 || ids[0] !== expected)) return;
        const mail = choice.provider === 'gmail' && tool === source.get ? replyTarget(data, args.message_id) : undefined;
        // Opening item two must not turn it into item one in the next turn.
        const focus = ids.length === 1 ? ids[0] : undefined;
        if (referring && !paging) return store({ ...prior, focus, mail });
        const nav = tool === source.list ? navigation(source, args, data, ids.length, paging, prior?.navigation) : undefined;
        if (paging && (!nav || !matchesPage(source, args, paging, prior?.navigation) || prior.expires <= Date.now())) return;
        store({ ids, focus, expires: paging ? prior.expires : Date.now() + ttl, mail, navigation: nav });
      } catch { /* Incomplete or unfamiliar results must never become selectable. */ }
    };
  }
  function written(tool, args) {
    ++sequence;
    // A preflight and a readback straddle the confirmed operation.
    lists = details = 0;
    changed = true;
    const focus = tool === 'database_change' && args.operation === 'update' && source.target(args);
    store(focus ? referring ? { ...prior, focus } : { ids: [], focus, expires: Date.now() + ttl } : undefined);
  }
  return { live, matches, reading, written, unavailable: paging ?
    '无法按原查询核实目标页，未执行。请确认筛选、唯一排序和分页位置，必要时重新查询。' : unavailable,
    referring, replying, reply, paging: Boolean(paging) };
}
module.exports = { begin, select, clear };
