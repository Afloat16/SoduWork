'use strict';

const { boundedJSON } = require('../model-response-json.cjs');
const { publicUrl } = require('../personal-connectors/oauth-transport.cjs');

const VENDORS = {
  OpenAI: ['openai.com', 'help.openai.com', 'platform.openai.com', 'developers.openai.com'],
  'Anthropic Claude': ['anthropic.com', 'docs.anthropic.com', 'claude.com', 'platform.claude.com'],
  'Google Gemini': ['ai.google.dev', 'blog.google', 'deepmind.google', 'cloud.google.com'],
  DeepSeek: ['api-docs.deepseek.com', 'deepseek.com'],
  '智谱 GLM': ['bigmodel.cn', 'docs.bigmodel.cn', 'docs.z.ai'],
  Qwen: ['qwen.ai', 'qwenlm.github.io', 'help.aliyun.com'],
};

function sources(rows, topic, query) {
  // Use only the provider's search records. The assistant's free-form answer
  // can contain unrelated links or an unsupported claim of having searched.
  const seen = new Set(), vendors = new Set(), results = [];
  const target = query.endsWith(' latest models') && query.slice(0, -' latest models'.length);
  for (const item of Array.isArray(rows) ? rows : []) {
    if (typeof item?.content !== 'string' || typeof item.title !== 'string' ||
      !item.content.trim() || !item.title.trim()) continue;
    let link;
    try { link = publicUrl(item.link); } catch { continue; }
    const url = link.href;
    if (topic === 'models' || target) {
      const host = link.hostname.replace(/^www\./, '');
      const vendor = Object.keys(VENDORS).find(name => VENDORS[name].includes(host));
      if (!vendor || (target && target !== vendor) || item.content.trim().length < 100 ||
          (topic === 'models' && vendors.has(vendor))) continue;
      vendors.add(vendor);
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const date = typeof item.publish_date === 'string' && item.publish_date.match(/^\d{4}-\d{2}-\d{2}(?=$|[T ])/);
    const title = item.title.trim().slice(0, 140) + (date ? ' · ' + date[0] : '');
    results.push({ url, title, text: item.content.trim().slice(0, 3000),
      ...(date ? { date: date[0] } : {}) });
    if (results.length === 6) break;
  }
  return topic === 'models' && vendors.size < 2 ? [] : results;
}

function usage(raw) {
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const prompt = count(raw?.prompt_tokens), output = count(raw?.completion_tokens);
  const cacheRead = Math.min(prompt, count(raw?.prompt_tokens_details?.cached_tokens));
  return { input: prompt - cacheRead, output, cacheRead, cacheWrite: 0,
    totalTokens: Math.max(prompt + output, count(raw?.total_tokens)),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

// The Hub opts in a route, not a model name. Send one bounded public query
// using this turn's managed ticket and account for it even if sources are absent.
async function lookup({ model, query, topic, signal, onUsage }, fetchImpl = fetch) {
  const capability = model?.capabilityProfile?.webSearch;
  if (capability?.state !== 'supported' || capability.format !== 'zhipu' || model.localOnly ||
      model.providerKind !== 'openai-compat' || model.quotaScope !== 'platform' || model.quotaVersion !== 2 ||
      !model.quotaUsageToken || !model.quotaProvider || !model.key || !(model.proxyExpiresAt > Date.now()) ||
      typeof onUsage !== 'function' || signal?.aborted ||
      typeof query !== 'string' || !/^[\p{L}\p{N} ._+-]{1,100}$/u.test(query)) return [];
  try {
    const base = new URL(model.baseUrl);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash ||
        !base.pathname.endsWith('/api/v1/ai-proxy/v1')) return [];
    const body = require('../app-ai-generate.cjs').payload(model, {
      input: query, maxOutputTokens: 1024,
      instructions: 'Search for current public information from primary sources and return a brief answer.',
    });
    const timeout = AbortSignal.timeout(12000);
    const response = await fetchImpl(base.href + '/chat/completions', {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + model.key },
      body: JSON.stringify({ ...body, soduwork_web_search: query }),
    });
    if (!response.ok) { await response.body?.cancel(); return []; }
    const result = await boundedJSON(response);
    onUsage({ agent: 'pi', model: model.id, provider: model.quotaProvider, quotaUsageToken: model.quotaUsageToken,
      at: Date.now(), usage: usage(result?.usage) });
    return signal?.aborted || result?.error ? [] : sources(result?.web_search, topic, query);
  } catch { return []; }
}

module.exports = { lookup };
