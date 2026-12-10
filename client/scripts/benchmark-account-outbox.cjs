'use strict';
// Synthetic offline queues, using the production SQLite worker. No Hub calls.
// Run: node client/scripts/benchmark-account-outbox.cjs
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { performance } = require('node:perf_hooks');
const { createWorker } = require('../main/conversation/account-sync-store');
const median = values => {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
};

async function measure(kind, count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-outbox-benchmark-'));
  const file = path.join(root, 'outbox.json');
  let store, db;
  const make = index => {
    const source = kind === 'metadata' ? index % 100 : index;
    const revision = kind === 'metadata' ? Math.floor(index / 100) + 1 : 1;
    return { id: `job-${index}`, ownerKey: 'fixture-account', clientId: 'fixture-device',
      hub: 'https://example.invalid', createdAt: 1700000000000,
      body: { sourceClientId: 'fixture-device', sourceSessionId: `session-${source}`,
        sourceEpoch: `session-${source}:desktop`, sourceRevision: revision,
        title: 'Synthetic offline conversation', state: 'completed', archived: false,
        deleted: false, taskProjectionId: '', snapshotComplete: kind !== 'metadata',
        ...(kind === 'metadata' ? { storageMode: 'endpoint', messageCount: revision,
          tailDigest: String(index).padStart(64, '0'), messages: [] }
          : { messages: [{ id: 'message', position: 0, role: 'assistant', done: true,
            deleted: false, createdAt: '2023-11-14T22:13:20.000Z', text: 'x'.repeat(64 * 1024) }] }) } };
  };
  try {
    store = createWorker(file);
    for (let index = 0; index < count; index++) await store.enqueue(make(index));
    db = new DatabaseSync(file + '.sqlite');
    const totalBytes = db.prepare('SELECT SUM(bytes) AS total FROM jobs').get().total;
    const initial = await store.jobs();
    // An existing database gains the index when reopened, preserving its jobs.
    await store.close(); store = null;
    db.exec('DROP INDEX IF EXISTS jobs_bytes');
    store = createWorker(file);
    assert.deepEqual(await store.jobs(), initial);
    const rounds = [];
    for (let round = 0; round < 7; round++) {
      for (const indexed of round % 2 ? [true, false] : [false, true]) {
        db.exec(indexed ? 'CREATE INDEX IF NOT EXISTS jobs_bytes ON jobs(bytes)'
          : 'DROP INDEX IF EXISTS jobs_bytes');
        const plan = db.prepare('EXPLAIN QUERY PLAN SELECT COALESCE(SUM(bytes),0) AS total FROM jobs')
          .all().map(row => row.detail);
        const start = performance.now();
        for (let index = count; index < count + 100; index++) await store.enqueue(make(index));
        const elapsedMs = performance.now() - start;
        for (let index = count; index < count + 100; index++) await store.ack(`job-${index}`, {});
        if (round) rounds.push({ round, indexed, elapsedMs, plan });
      }
    }
    assert.deepEqual(await store.jobs(), initial, 'benchmark must preserve the queued records');
    return { kind, queuedRecords: count, totalBytes, enqueueCount: 100, rounds,
      withoutIndexMedianMs: median(rounds.filter(row => !row.indexed).map(row => row.elapsedMs)),
      withIndexMedianMs: median(rounds.filter(row => row.indexed).map(row => row.elapsedMs)) };
  } finally {
    db?.close();
    if (store) await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
(async () => {
  const report = { node: process.version, platform: process.platform,
    scope: 'Production worker, synthetic queues; one warmup and six alternating measured pairs. Local timings are not a device or network SLA.',
    results: [] };
  for (const [kind, count] of [['metadata', 4000], ['legacy-content', 1000]])
    report.results.push(await measure(kind, count));
  console.log(JSON.stringify(report, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
