'use strict';

// Importance describes provenance, not relevance. Repeated descendants never count as independent evidence.
function tier({ explicit, verified, reused, roots = [] }) {
  if (explicit) return 'protected';
  const corroborated = new Set(roots).size >= 2;
  if (verified && (reused || corroborated)) return 'durable';
  return verified || reused || corroborated ? 'working' : 'evidence';
}

const retrieval = require('./local-fork-retrieval.cjs');
const { redact } = require('./import-redaction');
const { releaseCallback } = require('../agent-runtime/process-rpc');
const conditional = /暂时|仅这次|本次|这一次|如果|假如|可能|考虑|例如|举例|假设|不要记|忘记|撤销|试试看|[?？]|\b(?:if|maybe|example|this time)\b/i;
function classify(text) {
  if (conditional.test(text) || /未确认|尚未决定|待讨论|再讨论|取消之前/.test(text)) return 'evidence';
  const explicit = /^(?:请记住|记住|个人约定|长期要求|始终|务必长期|以后(?:都|一律|禁止|必须)|remember that\b|always\b)/i;
  const confirmed = /^(?:纠正一下|确认采用|最终决定|我确认|已决定)/.test(text) && Boolean(decision(text));
  return tier({ explicit: explicit.test(text) || confirmed });
}

// Only a bounded, unambiguous subject/value pair can supersede a previous value.
function decision(text) {
  if (conditional.test(text)) return null;
  const statement = text.normalize('NFKC').trim().replace(/[。!;.]$/, '');
  const match = /^(?:(个人约定|长期要求|最终决定|确认采用|纠正一下|我确认|已决定|继续沿用|沿用|请记住|记住)[:, ]*)?([\p{L}\d_. -]{2,36}?)(更正为|更新为|改为|采用|使用|设为|是|=|为)\s*([\p{L}\d_.+ -]{1,64})$/u.exec(statement);
  if (!match || !match[2].trim() || !match[4].trim()) return null;
  const replace = match[1] === '纠正一下' || ['改为', '更正为', '更新为'].includes(match[3]);
  return { topic: match[2].trim(), value: match[4].trim(), replace };
}

// Only already-authorized, revalidated, active statements may contribute.
// An identical paste or an inherited statement cannot increase support.
function assess(rows, localId) {
  const groups = new Map();
  for (const row of rows) {
    const pair = decision(row.text);
    const key = pair ? JSON.stringify([pair.topic, pair.value]) : row.text;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()].map(items => {
    const roots = new Set(), seen = new Set();
    let reused = false;
    for (const row of items) {
      if (!localId && !seen.has(row.text)) roots.add(row.chat);
      seen.add(row.text);
      if (/^(?:继续)?沿用[：:]/.test(row.text) &&
          items.some(other => other.chat === row.chat && other.position < row.position)) reused = true;
    }
    const explicit = items.find(item => classify(item.text) === 'protected');
    const choice = explicit || items[0];
    const support = { roots: roots.size, reused };
    return { ...choice, support, tier: tier({ explicit: Boolean(explicit), roots, reused }) };
  });
}

function sensitive(text) {
  // Never derive a reusable statement from text the normal memory path redacts.
  return redact(text) !== text ||
    /密码|密钥|口令|验证码|私钥|访问令牌|(?:token|password|secret|api[_ -]?key|authorization|cookie)\s*[:=：]|(?:bearer\s|sk-)\S+|-----BEGIN|https?:\/\/\S+@/i.test(text);
}

function extract(text) {
  const result = [];
  let fence = '';
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    const raw = line[0], trimmed = raw.trimStart();
    const marker = trimmed.match(/^(```|~~~)/)?.[1];
    if (marker) { if (!fence || marker === fence) fence = fence ? '' : marker; continue; }
    if (fence || /^(?:[>“"‘`]|引用|示例|附件|工具返回)/.test(trimmed) || sensitive(raw) || /^\s{4}/.test(raw)) continue;
    for (const part of raw.matchAll(/[^。！？!?；]+[。！？!?；]?/gu)) {
      const value = part[0].trim();
      if (!value || value.length > 1200) continue;
      const start = line.index + part.index + part[0].indexOf(value);
      result.push({ text: value, start, end: start + value.length, tier: classify(value) });
    }
  }
  return result;
}

function terms(text) {
  const normalized = text.normalize('NFKC').toLowerCase().replaceAll('到货时段', '收货窗口');
  const tokens = normalized.match(/#[0-9]+|[a-z0-9_][a-z0-9._-]*|[\u4e00-\u9fff]+/gu) || [];
  return tokens.flatMap(word => /[\u4e00-\u9fff]/u.test(word)
    ? Array.from(word.slice(1), (_, i) => word.slice(i, i + 2)) : [word]);
}

const exact = /^(?:[a-z]+-\d+|#\d+|[a-z0-9_-]+\.[a-z]+|v?\d+(?:\.\d+)+)$/;

// The caller must authorize the corpus before computing any document frequency.
function rank(query, documents) {
  if (/^(?:你好|继续|刚才那个|好|hi|hello)[。！! ]*$/i.test(query.trim())) return [];
  const words = [...new Set(terms(query))].slice(0, 24);
  if (!words.length || !documents.length) return [];
  const identifiers = [...new Set(terms(query).filter(word => exact.test(word)))];
  const expansion = require('./local-fork-expansion.cjs').plan(query);
  const shapes = identifiers.length || expansion ? [] : retrieval.profiles(query, true);
  const df = new Map();
  const docs = documents.map(doc => {
    const tokens = terms(doc.text);
    const frequencies = new Map();
    for (const word of tokens) frequencies.set(word, (frequencies.get(word) || 0) + 1);
    for (const word of frequencies.keys()) df.set(word, (df.get(word) || 0) + 1);
    return { doc, frequencies, length: tokens.length };
  });
  const count = docs.length, avg = docs.reduce((total, row) => total + row.length, 0) / count || 1;
  const results = [];
  for (const { doc, frequencies, length } of docs) {
    const matches = words.filter(word => frequencies.has(word));
    const precise = matches.some(word => exact.test(word));
    const coverage = matches.length / words.length;
    if (identifiers.some(word => !frequencies.has(word)) || retrieval.conflicts(query, doc.text)) continue;
    const expanded = !precise && (matches.length < 2 || coverage < 0.5);
    let structure;
    if (expanded && !expansion?.accepts(doc.text)) {
      structure = retrieval.compare(shapes, doc.text);
      if (!structure) continue;
    }
    let score = 0;
    for (const term of matches) {
      const n = df.get(term), frequency = frequencies.get(term);
      const idf = Math.log1p((count - n + 0.5) / (n + 0.5));
      score += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * length / avg));
    }
    results.push({ ...doc, score, precise, expanded, matches, coverage,
      ...(structure ? { structure, reviewOnly: structure.reviewOnly } : {}) });
  }
  // Only fall back to navigation hints if there are no stronger results.
  // They must not consume a top-three slot or trigger the ambiguity limit.
  const primary = results.filter(row => !row.structure?.leadOnly);
  return (primary.length ? primary : results).sort((a, b) => Number(b.precise) - Number(a.precise) ||
    Number(a.expanded) - Number(b.expanded) ||
    Number(Boolean(a.structure)) - Number(Boolean(b.structure)) ||
    Number(Boolean(a.reviewOnly)) - Number(Boolean(b.reviewOnly)) ||
    (b.structure?.shared.length || 0) - (a.structure?.shared.length || 0) || b.score - a.score);
}

const negativeAction = /无关|忽略|忘记|撤销|(?:不(?:要|用|必|需|需要|再)?|别|禁止|勿|无需|拒绝)(?:查|使用|参考|引用|调用|检索|回忆|读取|依赖|回顾|关联|记住)/;
const negativeMemory = /(?:不要|不用|禁止|勿|别|无需|关闭|禁用).{0,16}(?:记忆|历史|旧对话)/;
const negativeEnglish = /\b(?:do not|don['’]t|never|without|no|ignore|skip|avoid|forget)\b.{0,48}\b(?:memory|memories|history|previous chats?|prior conversations?)\b/i;
function canRecall(query) {
  return typeof query === 'string' && Boolean(query.trim()) && !sensitive(query) &&
    !/^(?:继续|你好|刚才那个|存放位置|保存路径|文件类型|保留期限|审批流程)[?？。 ]*$/.test(query.trim()) &&
    !negativeAction.test(query.replace(/\s/g, '')) && !negativeMemory.test(query) && !negativeEnglish.test(query);
}

// Direct callers can supply synchronous local checks. A remote promise is
// never evidence of permission. Pi awaits remote checks in authorized().
function active(row) {
  if (row.active === undefined) return true;
  if (typeof row.active !== 'function') return false;
  const result = row.active();
  result?.catch?.(() => {});
  return result === true;
}

function select(messages, query, present, budget) {
  if (budget <= 0 || !canRecall(query)) return [];
  const candidates = new Map();
  for (const message of messages) {
    if (message.role !== 'user' || message.taskId || message.attachments?.length || typeof message.text !== 'string') continue;
    if (message.incomplete || !active(message)) continue;
    for (const item of extract(message.text)) {
      if (present.includes(item.text) || conditional.test(item.text)) continue;
      if (message.tier === 'working' && message.text === item.text && item.tier === 'evidence') item.tier = 'working';
      if (message.supported && message.text === item.text) item.supported = true;
      candidates.set(item.text, item);
    }
  }
  const ranked = rank(query, [...candidates.values()]);
  const direct = ranked.filter(item => !item.expanded);
  const related = ranked.filter(item => item.expanded && item.tier === 'protected');
  const safe = related.filter(item => !item.structure?.leadOnly && (!item.reviewOnly || item.supported));
  const eligible = !direct.length && safe.length === 1 ? safe : direct;
  const ordered = [...eligible.filter(item => item.tier === 'protected'), ...eligible.filter(item => item.tier !== 'protected')];
  const selected = [];
  let evidence = false;
  for (const row of ordered) {
    if (selected.length === 3) break;
    if (row.tier === 'evidence' && evidence) continue;
    const bytes = Buffer.byteLength(JSON.stringify(row.text)) + 2;
    if (bytes > budget) continue;
    budget -= bytes;
    selected.push(row.text);
    if (row.tier === 'evidence') evidence = true;
  }
  return selected;
}

const prefix = 'Earlier user statements for reference only. They may be obsolete. Follow the current request.\n';

// Replay only authorized, revalidated user statements missing from the request.
// The byte bound deliberately overestimates text tokens and reserves the full response.
function supplement(context, model, messages) {
  if (!Number.isSafeInteger(model?.contextWindow) || !Number.isSafeInteger(model.maxTokens)) return context;
  if (!Array.isArray(messages) || context.messages.some(item => Array.isArray(item.content) &&
      item.content.some(block => block.type === 'image'))) return context;
  const index = context.messages.findLastIndex(item => item.role === 'user');
  const original = context.messages[index];
  if (!original) return context;
  const body = typeof original.content === 'string' ? [{ type: 'text', text: original.content }] : original.content;
  if (!Array.isArray(body)) return context;
  const latest = messages.findLastIndex(item => item.role === 'user');
  const query = messages[latest]?.text?.trim();
  if (!query || latest <= 0 || !body.some(block => block?.text?.includes(query))) return context;
  const serialized = JSON.stringify(context);
  const room = Math.min(768, model.contextWindow - model.maxTokens - Buffer.byteLength(serialized) - 2048);
  const previous = messages.slice(0, latest);
  function finish(output, included, reason) {
    for (const row of previous) {
      if (!row.report) continue;
      try {
        if (!active(row)) continue;
        const state = included.includes(row.text) ? 'used' : serialized.includes(row.text) ? 'present' : reason;
        Promise.resolve(row.report(state)).catch(() => {});
      } catch { /* Diagnostics must never change the request. */ }
    }
    return output;
  }
  const available = room - Buffer.byteLength(prefix);
  if (available <= 0) return finish(context, [], 'budget');
  const picks = select(previous, query, serialized, available);
  if (!picks.length) return finish(context, [], 'weak');
  const result = context.messages.slice();
  result[index] = { ...original, content: [{ type: 'text', text: prefix + JSON.stringify(picks) }, ...body] };
  const next = { ...context, messages: result };
  return Buffer.byteLength(JSON.stringify(next)) - Buffer.byteLength(serialized) <= room
    ? finish(next, picks, 'weak') : finish(context, [], 'budget');
}

const staged = new WeakMap();
function releaseRows(rows) {
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    try { releaseCallback(row?.active); releaseCallback(row?.report); }
    catch { /* The runtime may have already closed its transport. */ }
  }
}

// The host owns authorization. Revalidate on every model request, including
// tool follow-ups, and never treat an IPC promise as a synchronous boolean.
async function authorized(read) {
  let timer;
  try {
    const rows = read();
    if (!rows?.length) return;
    // The final row is the current query, not a recalled statement.
    const checks = Promise.all(rows.slice(0, -1).map(async row => (await row.active?.()) === true));
    const valid = await Promise.race([checks, new Promise(done => { timer = setTimeout(done, 50); })]);
    if (!valid || read() !== rows) return;
    const previous = rows.filter((_, i) => valid[i]).map(({ active, ...row }) => row);
    if (previous.length) return [...previous, rows.at(-1)];
  } catch { return; }
  finally { clearTimeout(timer); }
}

async function lookup(resolve, query, history, snapshotOnly) {
  let timer, expired = false;
  try {
    const result = Promise.resolve(resolve(query, history, snapshotOnly)).then(rows => {
      if (expired) releaseRows(rows);
      return rows;
    });
    return await Promise.race([result, new Promise(done => {
      timer = setTimeout(() => { expired = true; done([]); }, 50);
    })]);
  } catch { return []; }
  finally { clearTimeout(timer); }
}

// Only the outbound note/comment receives this reference. Keep it out of
// persisted user messages, repair prompts and subsequent unrelated turns.
async function runnerReference(resolve, state, turn, prompt, context) {
  try {
    const query = turn.options.inputPreparation?.userText ?? turn.text;
    if (!canRecall(query) || !prompt.includes(query)) return '';
    const present = [prompt, ...context].join('\n\n');
    const used = Number(state.contextUsage?.total || 0);
    const room = Math.min(768, state.contextWindow - used - (state.model?.maxTokens || 0) - Buffer.byteLength(present) - 2048);
    if (!(room > Buffer.byteLength(prefix))) return '';
    const prior = state.messages.findLast(row => row.role === 'user' && row !== turn.runnerUserMessage);
    const history = prior && !prior.taskId && !prior.attachments?.length ? [{ role: 'user', text: prior.text }] : [];
    const rows = await lookup(resolve, query, history, true);
    const picks = select(rows.map(row => ({ ...row, role: 'user' })), query, present, room - Buffer.byteLength(prefix));
    const reference = prefix + JSON.stringify(picks) + '\n\n';
    return picks.length && Buffer.byteLength(reference) <= room ? reference : '';
  } catch { return ''; }
}

async function stage(session, query, resolve, history) {
  release(session);
  if (!canRecall(query)) return;
  const pending = [];
  staged.set(session, pending);
  try {
    const rows = await lookup(resolve, query, history, false);
    if (staged.get(session) !== pending) return releaseRows(rows);
    if (rows.length) staged.set(session, [...rows, query].map(row => typeof row === 'string'
      ? { role: 'user', text: row } : { ...row, role: 'user' }));
  } catch { /* Authorization and index failures leave the original prompt intact. */ }
  finally { if (staged.get(session) === pending) staged.delete(session); }
}
function release(session) {
  releaseRows(staged.get(session));
  staged.delete(session);
}
const material = session => staged.get(session);
module.exports = { tier, classify, decision, assess, extract, terms, rank, sensitive, canRecall, select, supplement, runnerReference, stage, release, material, authorized };
