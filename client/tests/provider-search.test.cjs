'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { lookup } = require('../main/conversation/provider-search.cjs');

const model = {
  id: 'selected-name', baseUrl: 'https://hub.example.com/api/v1/ai-proxy/v1', key: 'test-ticket',
  providerKind: 'openai-compat', quotaScope: 'platform', quotaVersion: 2, quotaUsageToken: 'test-receipt',
  quotaProvider: 'managed', proxyExpiresAt: Date.now() + 60000,
  capabilityProfile: { webSearch: { state: 'supported', format: 'zhipu' } },
};
const input = { model, query: '最新大语言模型 发布 官方', topic: 'models', onUsage() {} };
const row = host => ({ title: 'Release notes', content: 'Sample release details. '.repeat(6),
  link: 'https://' + host + '/release', publish_date: '2030-01-02 12:00:00' });

test('managed search requires explicit support, an active managed platform ticket and a public query', async () => {
  let dispatched = 0;
  const fetch = () => { dispatched++; throw Error('unexpected call'); };
  for (const patch of [{ capabilityProfile: {} }, { capabilityProfile: { webSearch: { state: 'supported' } } },
    { localOnly: true }, { quotaScope: 'personal' }, { proxyExpiresAt: 1 }, { quotaUsageToken: '' },
    { baseUrl: 'https://other.example.com/v1' }]) {
    assert.deepEqual(await lookup({ ...input, model: { ...model, ...patch } }, fetch), []);
  }
  for (const patch of [{ onUsage: null }, { signal: AbortSignal.abort() }, { query: '' }, { query: 'https://example.com' }])
    assert.deepEqual(await lookup({ ...input, ...patch }, fetch), []);
  assert.equal(dispatched, 0);
});

test('the adapter uses the selected Hub route, preserves signed usage and ignores generated prose', async () => {
  const receipts = [], calls = [];
  const results = await lookup({ ...input, onUsage: receipt => receipts.push(receipt) }, async (url, options) => {
    calls.push({ url, options });
    return Response.json({
      choices: [{ message: { content: 'Unverified answer.' } }],
      web_search: [row('openai.com'), row('openai.com'), row('news.example.com'), row('www.anthropic.com')],
      usage: { prompt_tokens: 25, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 5 } },
    });
  });
  assert.equal(calls.length, 1);
  const { url, options } = calls[0], body = JSON.parse(options.body);
  assert.equal(url, model.baseUrl + '/chat/completions');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer ' + model.key);
  assert.equal(body.model, model.id);
  assert.equal(body.stream, false);
  assert.equal(body.soduwork_web_search, input.query);
  assert.equal(body.messages.at(-1).content, input.query);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].quotaUsageToken, model.quotaUsageToken);
  assert.equal(receipts[0].provider, model.quotaProvider);
  assert.equal(receipts[0].usage.input, 20);
  assert.equal(receipts[0].usage.cacheRead, 5);
  assert.equal(receipts[0].usage.totalTokens, 28);
  assert.deepEqual(results.map(v => v.url), [row('openai.com').link, row('www.anthropic.com').link]);
  assert.equal(results[0].text, row('openai.com').content.trim());
  assert.equal(results[0].date, '2030-01-02');
});

test('single-vendor coverage, spoofed hosts, and missing records permit fallback without losing usage', async () => {
  const receipts = [];
  const fetch = async () => Response.json({ usage: { total_tokens: 21 }, web_search: [
    row('openai.com'), row('help.openai.com'), row('anthropic.com.example.com'), row('127.0.0.1'),
    { ...row('ai.google.dev'), content: '' },
  ] });
  assert.deepEqual(await lookup({ ...input, onUsage: r => receipts.push(r) }, fetch), []);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].usage.totalTokens, 21);
  assert.equal((await lookup({ ...input, topic: 'general', query: 'OpenAI latest models' }, fetch)).length, 2);
  assert.deepEqual(await lookup(input, async () => Response.json({choices: [{message: {content: 'No evidence'}}]})), []);
  assert.deepEqual(await lookup(input, async () => new Response('denied', {status: 403})), []);
});
