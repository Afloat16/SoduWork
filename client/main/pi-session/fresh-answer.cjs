'use strict';

const path = require('node:path');
const { classify } = require('../conversation/freshness.cjs');
const clock = require('../conversation/turn-clock.cjs');
const evidence = require('../conversation/fresh-sources.cjs');
const turns = new WeakMap();

const messages = {
  'zh-CN': {
    found: '以下是本次查到的相关原文，仅覆盖列出的来源。',
    unverified: '本轮无法确认最新情况，可查阅这些来源。',
    missing: '本轮没有取得可核验的最新资料，无法确认当前情况。',
    offline: '按要求未联网，无法确认最新情况。',
    catalog: '当前账号可用的受管对话模型', partial: '模型目录未能完整刷新，请以模型选择器为准。',
    local: '本地对话模型数量', none: '无',
  },
  'en-US': {
    found: 'Relevant excerpts from the sources checked on this date. Coverage is limited to these sources.',
    unverified: 'I could not verify the latest information from these sources.',
    missing: 'No verifiable current sources were available for this answer.',
    offline: 'I stayed offline as requested and could not verify the latest information.',
    catalog: 'Managed chat models available to this account', partial: 'The catalog refresh was incomplete. Check the model picker.',
    local: 'Local chat models', none: 'None',
  },
  'ja-JP': {
    found: '今回確認した情報源からの関連する抜粋です。対象は以下の情報源に限られます。',
    unverified: '以下の情報源から最新状況を確認できませんでした。',
    missing: '検証可能な資料が得られず、最新状況を確認できませんでした。',
    offline: 'ご指定によりオフラインのため、最新状況は確認できません。',
    catalog: 'このアカウントで使用可能な管理対象のチャットモデル', partial: '一覧を完全に更新できませんでした。モデル選択画面をご確認ください。',
    local: 'ローカルチャットモデル数', none: 'なし',
  },
  'ko-KR': {
    found: '확인한 출처에 한해 관련 원문을 발췌했습니다.',
    unverified: '다음 출처에서 최신 정보를 확인할 수 없었습니다.',
    missing: '검증할 자료를 찾지 못해 최신 정보를 확인할 수 없었습니다.',
    offline: '요청에 따라 오프라인으로 유지하여 최신 정보를 확인할 수 없었습니다.',
    catalog: '이 계정에서 사용 가능한 관리형 채팅 모델', partial: '목록을 완전히 갱신하지 못했습니다. 모델 선택기를 확인하세요.',
    local: '로컬 채팅 모델 수', none: '없음',
  },
};

function browser(ctx) {
  if (!ctx.opts.capabilityIds?.includes('browser')) return;
  const root = ctx.opts.app?.isPackaged ? process.resourcesPath : path.resolve(__dirname, '../../..');
  const dir = path.join(root, 'skills', 'browser-use');
  const skills = ctx.resources.resourceLoader.getSkills().skills;
  // The authorized guide can come from a pinned Hub bundle. Never take
  // executable code from that bundle or from a same-named personal skill.
  const guide = skills.find(skill => skill.name === 'browser-use' && !skill.disableModelInvocation);
  if (!guide?.filePath || path.basename(guide.filePath) !== 'SKILL.md') return;
  const loaded = path.dirname(guide.filePath);
  if (!ctx.resources.skillCatalogRoots?.hasRoot(loaded)) return;
  if (!path.relative(loaded, dir)) return dir;
  const base = ctx.opts.app?.getPath?.('userData');
  if (base && /^[a-f0-9]{64}\/skills\/browser-use$/.test(
    path.relative(path.join(base, 'skill-cache'), loaded).split(path.sep).join('/'))) return dir;
}

// Return just the checked message to the SDK. In particular, never stream a
// provisional list, hidden tool calls or unverified links to the UI or archive.
function reply(model, text, usage, failure) {
  const message = { role: 'assistant', content: failure ? [] : [{ type: 'text', text }], api: model.api,
    provider: model.provider, model: model.id, stopReason: failure?.stopReason || 'stop', timestamp: Date.now(),
    ...(failure && { errorMessage: failure.errorMessage }),
    usage: usage || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const event = failure ? { type: 'error', reason: message.stopReason, error: message }
    : { type: 'done', reason: 'stop', message };
  return { async *[Symbol.asyncIterator]() { yield event; },
    async result() { return message; } };
}

async function catalog(identity, signal, copy) {
  const { names, localCount, partial } = await require('../conversation/available-chat-models.cjs').list(identity, signal);
  const rows = [];
  if (names.length || !partial) rows.push(copy.catalog, names.length ? names.map(name => '- ' + evidence.plain(name)).join('\n') : copy.none);
  if (Number.isInteger(localCount)) rows.push(copy.local + ' · ' + localCount);
  if (partial) rows.push(copy.partial);
  return rows.join('\n\n');
}

function combineUsage(first, second) {
  if (!first || !second) return first || second;
  const add = (a, b, keys) => Object.fromEntries(keys.map(k => [k, (a?.[k] || 0) + (b?.[k] || 0)]));
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite'];
  return { ...add(first, second, [...fields, 'totalTokens']), requests: (first.requests || 1) + (second.requests || 1),
    cost: add(first.cost, second.cost, [...fields, 'total']) };
}

async function lookup(ctx, plan, signal, onUsage) {
  const selected = ctx.prep.model;
  if (ctx.accessPolicy?.mode !== 'full' || ctx.opts.readOnly || selected.localOnly) return [];
  const request = { query: plan.query, topic: plan.topic, signal };
  if (selected.capabilityProfile?.webSearch?.state === 'supported') {
    const records = evidence.sources(await require('../conversation/provider-search.cjs').lookup({
      ...request, model: selected, onUsage,
    }));
    signal.throwIfAborted();
    if (records.length) return records;
  }
  const skillDir = browser(ctx);
  return skillDir ? evidence.sources(await require('../conversation/browser-lookup.cjs').lookup({ ...request, skillDir })) : [];
}

async function answer(ctx, turn, model, options, send, lifetime) {
  const signal = AbortSignal.any([lifetime, options.signal].filter(Boolean));
  const copy = messages[require('../native-locale.cjs').getLocale()] || messages['en-US'];
  let usage;
  try {
    signal.throwIfAborted();
    if (turn.plan.offline) return reply(model, copy.offline);
    if (turn.plan.kind === 'catalog') {
      const text = await catalog(ctx.identity, signal, copy);
      signal.throwIfAborted();
      return reply(model, text);
    }
    // Retries of this submission reuse its sources. Only the first attempt
    // owns the search receipt, including when canceled during fallback.
    turn.rows ??= await lookup(ctx, turn.plan, signal, receipt => { usage = receipt.usage; });
    signal.throwIfAborted();
    if (!turn.rows.length) return reply(model, copy.missing, usage);
    const { day, stamp } = turn.clock;
    const extraction = evidence.extraction(model, turn.text, stamp, turn.rows);
    if (!extraction) return reply(model, evidence.format(turn.rows, '', day, copy), usage);
    const stream = await send(extraction.input, { ...options, signal,
      maxTokens: Math.min(1400, options.maxTokens || Infinity, model.maxTokens || Infinity) });
    const result = await stream.result();
    usage = combineUsage(usage, result.usage);
    signal.throwIfAborted();
    if (result.stopReason === 'error' || result.stopReason === 'aborted') return reply(model, '', usage, result);
    const text = result.stopReason === 'stop'
      ? result.content.filter(block => block.type === 'text').map(block => block.text).join('\n') : '';
    return reply(model, evidence.format(extraction.visible, text, day, copy), usage);
  } catch (error) {
    if (!usage && !signal.aborted) throw error;
    return reply(model, '', usage, signal.aborted ? { stopReason: 'aborted', errorMessage: 'Aborted' }
      : { stopReason: 'error', errorMessage: copy.missing });
  }
}

function prepare(ctx, text) {
  const plan = classify(text);
  if (plan.kind !== 'catalog' && (plan.kind !== 'web' || (!plan.query && !plan.offline))) return;
  const session = ctx.piSession, owner = ctx.handle.deliveryOwner;
  const revision = ctx.accessPolicy?.revision;
  const controller = new AbortController();
  const account = require('../conversation/chat-image-generation.cjs').accountLifetime(ctx.identity);
  const lifetime = account ? AbortSignal.any([controller.signal, account]) : controller.signal;
  const check = () => {
    if (ctx.closed || ctx.piSession !== session || ctx.handle.deliveryOwner !== owner ||
        ctx.accessPolicy?.revision !== revision || ctx.liveAccess.changing() || ctx.accessChanges.pending())
      controller.abort();
  };
  const off = ctx.handle.on(check);
  const turn = { plan, text, clock: clock.now() };
  turns.set(session, (model, options, send) => {
    check();
    return answer(ctx, turn, model, options, send, lifetime);
  });
  return () => {
    off();
    controller.abort();
    turns.delete(session);
  };
}

module.exports = { prepare, current: session => turns.get(session) };
