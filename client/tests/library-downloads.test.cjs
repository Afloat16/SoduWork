'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(resolve(__dirname, '../components/panels/library-downloads.js'), 'utf8');

function fixture() {
  let owner = 'alice', progress, sequence = 0;
  const calls = [], window = new EventTarget();
  window.crypto = { randomUUID: () => 'request-' + ++sequence };
  window.soduWorkAPI = { onLibraryDownloadProgress(callback) { progress = callback; return () => { progress = null; }; } };
  window.SoduWorkAPI = {
    taskStorageKey: () => owner,
    downloadLibraryItem(id, filename, member, { requestId }) {
      return new Promise(resolve => calls.push({ id, member, requestId, resolve }));
    },
  };
  vm.runInNewContext(source, { window, queueMicrotask });
  return { api: window.SoduWorkLibraryDownloads, calls,
    progress: event => progress(event),
    switchOwner(next) {
      owner = next;
      window.dispatchEvent(new Event('soduwork-data-scope-changed'));
    },
  };
}

test('library downloads de-duplicate matching active targets before dispatching and partition archive members', async () => {
  const { api, calls } = fixture();
  const member = { path: 'changes/report.md', archive: true };
  const first = api.start('doc', 'report.md', member);
  assert.equal(api.get('doc', member).status, 'downloading');
  assert.equal(api.start('doc', 'renamed.md', { ...member }), first);
  const delivery = api.start('doc', 'report.md', { path: member.path, archive: false });
  const item = api.start('doc', 'report.zip');
  await Promise.resolve();
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(call => call.requestId)).size, 3);
  assert.equal(calls[0].member.path, member.path);
  assert.ok(calls[0].member.archive);
  assert.equal(calls[1].member.archive, false);
  assert.equal(calls[2].member, undefined);
  calls[0].resolve({ ok: true, receipt: 'receipt-1', filename: 'report.md' });
  calls[1].resolve({ ok: false, code: 'CHANGED', message: 'Changed', retryable: false });
  calls[2].resolve({ ok: false, canceled: true });
  assert.equal((await first).receipt, 'receipt-1');
  assert.equal((await delivery).retryable, false);
  assert.equal((await item).status, 'cancelled');
});

test('progress is scoped to the original request, and saving retains a trustworthy total', async () => {
  const { api, calls, progress } = fixture();
  const updates = [];
  const unsubscribe = api.subscribe(row => updates.push(row));
  const first = api.start('doc', 'report.md');
  await Promise.resolve();
  const { requestId } = calls[0];
  const push = (phase, received, total) => progress({ requestId, phase, received, total });
  push('downloading', 12, null);
  assert.equal(api.get('doc').received, 12);
  assert.equal(api.get('doc').total, null);
  push('downloading', 20, 100);
  assert.equal(api.get('doc').total, 100);
  push('downloading', 110, 100);
  assert.equal(api.get('doc').total, null);
  push('downloading', 120, 120);
  push('saving', 0, 0);
  assert.equal(api.get('doc').status, 'saving');
  assert.equal(api.get('doc').received, 120);
  assert.equal(api.get('doc').total, 120);
  push('downloading', 10, 30);
  assert.equal(api.get('doc').status, 'saving');
  unsubscribe();
  const count = updates.length;
  calls[0].resolve({ ok: false, cancelled: true });
  await first;
  push('downloading', 1, 2);
  assert.equal(api.get('doc').status, 'cancelled');
  assert.equal(updates.length, count);
});

test('switching away and back never restores prior requests or result receipts', async () => {
  const { api, calls, progress, switchOwner } = fixture();
  const wait = api.start('doc', 'alice.md');
  await Promise.resolve();
  switchOwner('bob');
  assert.equal(api.get('doc'), null);
  switchOwner('alice');
  const newer = api.start('doc', 'replacement.md');
  await Promise.resolve();
  progress({ requestId: calls[0].requestId, phase: 'saving', received: 40, total: 40 });
  calls[0].resolve({ ok: true, receipt: 'stale-receipt' });
  assert.equal((await wait).status, 'stale');
  assert.equal(api.get('doc').status, 'downloading');
  calls[1].resolve({ ok: false, code: 'STALE_TASK_SCOPE', message: 'Changed', retryable: true });
  assert.equal((await newer).status, 'stale');
  assert.equal(api.get('doc'), null);
});
