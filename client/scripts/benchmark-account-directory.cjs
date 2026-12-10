'use strict';

// Compare real storage workers using synthetic 100-row directory pages.
// Usage: node scripts/benchmark-account-directory.cjs /path/to/baseline/account-sync-store.js
// Worker startup, fixture setup and result verification are outside the timed region.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const baseline = process.argv[2];
if (!baseline) throw Error('Pass the baseline account-sync-store.js path');
const stores = {
  baseline: require(path.resolve(baseline)),
  candidate: require('../main/conversation/account-sync-store'),
};
const pageSize = 100; // The page size requested by account-sync.js.
const records = Array.from({ length: 1000 }, (_, index) => ({
  id: 'conversation-' + index, revision: 1, archived: false,
  sourceSessionId: 'synthetic-session-' + index,
  title: 'Synthetic project conversation ' + index,
  preview: 'Synthetic preview '.repeat(20),
}));
const sorted = rows => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function sample(side, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-directory-benchmark-'));
  const store = stores[side].createWorker(path.join(root, 'outbox.json'));
  try {
    if (scenario !== 'new') {
      for (let start = 0; start < records.length; start += pageSize) {
        await store.saveDirectory('synthetic-account', records.slice(start, start + pageSize), start + pageSize);
      }
    }
    await store.directory('synthetic-account');
    const rows = records.map(row => ({ ...row,
      revision: scenario === 'stale' ? 0 : 2,
      preview: scenario === 'stale' ? 'old' : row.preview,
    }));
    const start = performance.now();
    for (let offset = 0; offset < rows.length; offset += pageSize) {
      await store.saveDirectory('synthetic-account', rows.slice(offset, offset + pageSize), offset + pageSize);
    }
    const milliseconds = performance.now() - start;
    const actual = await store.directory('synthetic-account');
    assert.equal(actual.cursor, records.length);
    assert.deepEqual(sorted(actual.items), sorted(scenario === 'stale' ? records : rows));
    return milliseconds;
  } finally {
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(async () => {
  for (const scenario of ['new', 'updated', 'stale']) {
    const samples = { baseline: [], candidate: [] };
    for (let round = 0; round < 12; round++) {
      for (const side of round % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate']) {
        const milliseconds = await sample(side, scenario);
        if (round) samples[side].push(milliseconds);
      }
    }
    const baselineMs = median(samples.baseline), candidateMs = median(samples.candidate);
    console.log(JSON.stringify({ scenario, node: process.version, records: records.length, pageSize,
      samples, baselineMs, candidateMs, speedup: baselineMs / candidateMs }));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
