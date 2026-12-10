'use strict';

// Run with the desktop build's Node version. Uses an isolated OS profile and synthetic Pi
// journals. Cold here means a newly opened SQLite worker, not a cleared OS disk cache.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const { createWorker } = require('../main/conversation/replica-store.cjs');
const { create } = require('../main/conversation/shared-history.cjs');
const { identity } = require('../tests/helpers/platform-session-fixture.cjs');
const { scope } = require('../main/platform-connections/runtime.cjs');

async function measure(count, runs) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'soduwork-history-latency-'));
  const app = { getPath: () => root }, account = identity();
  const id = 'benchmark', file = path.join(root, 'pi-agent', 'sessions', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const journal = [{ type: 'session', id }];
  for (let i = 0; i < count; i++) journal.push({ type: 'message', id: String(i),
    message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: 'Message ' + i }] } });
  fs.writeFileSync(file, journal.map(item => JSON.stringify(item)).join('\n'));
  const row = { id, path: file, cwd: root, adapterId: 'pi', count, title: 'Benchmark',
    creator: { account: 'one', hub: account.hub }, workOwner: scope(account) };
  const session = { historyEntry: async () => ({ ok: true, entry: row }), findBySessionId: () => null,
    archivedConversation: async () => null };
  let history, store, queries = 0;
  function start() {
    store = createWorker(path.join(root, 'history.sqlite'));
    const anchor = store.deviceHistoryAnchor;
    store.deviceHistoryAnchor = (...args) => { queries++; return anchor(...args); };
    history = create({ app, session, store, identityOf: () => account });
  }
  async function sample() {
    queries = 0;
    const begin = performance.now();
    const view = await history.open(id, { historyPreview: true });
    const elapsed = performance.now() - begin;
    const snap = view.snapshot();
    assert.equal(snap.messages.length, 100); assert.equal(snap.history.totalMessages, count);
    assert.equal(snap.messages.at(-1).text, 'Message ' + (count - 1)); assert.equal(queries, 1);
    await view.close();
    return elapsed;
  }
  const stats = times => {
    times.sort((a, b) => a - b);
    const quantile = fraction => Number(times[Math.ceil(times.length * fraction) - 1].toFixed(1));
    return { medianMs: quantile(0.5), p95Ms: quantile(0.95) };
  };
  try {
    start(); await history.register([row]); await history.backfill(id);
    const cold = [], warm = [];
    for (let i = 0; i < runs; i++) {
      await history.close(); start();
      cold.push(await sample()); warm.push(await sample());
    }
    return { messages: count, runsPerGroup: runs, turnIndexQueriesPerOpen: 1, cold: stats(cold), warm: stats(warm) };
  } finally {
    await history?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
(async () => {
  const runs = Number(process.argv[2] || 20);
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 200) throw Error('Expected 1 to 200 repetitions');
  const results = [];
  for (const count of [200, 2184, 10000]) results.push(await measure(count, runs));
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, results }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
