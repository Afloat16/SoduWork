'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create } = require('../e2e/fixtures/resumed-pi.cjs');
const policy = require('../main/access-control/policy');
const native = require('../main/conversation/provider-search.cjs');

test('Pi compacts old messages before a current-facts turn without replacing summaries or repeating search', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-fresh-compaction-'));
  let f;
  t.after(async () => {
    try { await f?.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  f = await create(root, { modelOptions: {
    contextWindow: 8192, maxOutputTokens: 1024, quotaProvider: 'fixture', quotaVersion: 2,
    quotaUsageToken: 'fixture-receipt', capabilityProfile: {
      toolCalling: { state: 'unsupported' }, webSearch: { state: 'supported', format: 'zhipu' },
    },
  } });

  // A larger prior context forces SDK compaction when the smaller model resumes.
  // Both the history and any split-turn summary use the same stream function.
  const archive = f.sdk.SessionManager.open(f.resumePath);
  for (let i = 0; i < 9; i++) {
    archive.appendMessage({ role: 'user', content: 'Old question ' + i + '-'.repeat(3000), timestamp: Date.now() });
    archive.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: 'Old answer ' + i + '-'.repeat(3000) }],
      api: 'openai-completions', provider: 'soduwork', model: 'fixture-model', stopReason: 'stop',
      timestamp: Date.now(), usage: { input: 9000, output: 8, totalTokens: 9008, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  const session = await f.open({ accessPolicy: policy.create('full', f.cwd) });
  const search = t.mock.method(native, 'lookup', async ({ onUsage }) => {
    onUsage({ usage: { input: 1, output: 2, totalTokens: 3 } });
    return [{ title: 'Updates', url: 'https://example.org/releases', text: 'Fixture X-21 is available.' }];
  });
  f.reply(body => ({ text: JSON.stringify(body.messages).includes('Fixture X-21')
    ? '1|Fixture X-21 is available.' : 'Saved context summary' }));

  const result = await session.submit('目前最新的模型有哪些', []).completion;
  assert.equal(result.ok, true, result.reason);
  const summaries = f.requests.slice(0, -1);
  assert.ok(summaries.length > 0);
  assert.match(JSON.stringify(summaries), /Old question/);
  assert.doesNotMatch(JSON.stringify(summaries), /Fixture X-21/);
  const entry = f.sdk.SessionManager.open(f.resumePath).getEntries().find(item => item.type === 'compaction');
  assert.match(entry.summary, /Saved context summary/);
  assert.doesNotMatch(entry.summary, /Fixture X-21/);
  assert.equal(entry.usage.totalTokens, 28 * summaries.length);
  assert.equal(search.mock.callCount(), 1);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /Fixture X-21/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /Old question|Saved context summary/);
  const receipts = session.snapshot().usageReceipts.filter(item => item.quotaUsageToken === 'fixture-receipt');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].usage.totalTokens, 31);
  assert.equal(receipts[0].usage.requests, 2);
});
