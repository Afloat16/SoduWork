'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {IDBFactory, IDBObjectStore} = require('fake-indexeddb');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/draft-store.js'), 'utf8');

function fixture(indexedDB = new IDBFactory()) {
  const window = {indexedDB, Blob};
  vm.runInNewContext(source, {window, Blob, console});
  return {indexedDB, store: window.SoduWorkMobileDraftStore.create()};
}
function draft(text = 'Unsent text', names = ['first.txt', 'second.txt']) {
  return {text, files: names.map((name, index) => ({name, type: 'text/plain',
    lastModified: 123456 + index, blob: new Blob([Uint8Array.of(index, 255, 13, 10)])})),
    target: {runnerId: 'cloud-runner', runnerKind: 'cloud'}};
}
const scope = 'http://fixture.invalid:18926:owner-a:phone-a';

test('a fresh store restores exact attachment bytes, names and text from IndexedDB', async () => {
  const first = fixture();
  assert.equal((await first.store.read(scope, 'new')).revision, 0);
  const value = draft('完整草稿\nsecond line');
  assert.equal(await first.store.write(scope, 'new', value, 0), 1);
  const reloaded = fixture(first.indexedDB);
  const restored = await reloaded.store.read(scope, 'new');
  assert.equal(restored.revision, 1);
  assert.equal(restored.value.text, value.text);
  assert.deepEqual(restored.value.target, value.target);
  assert.deepEqual(restored.value.files.map(file => file.name), ['first.txt', 'second.txt']);
  assert.deepEqual(await Promise.all(restored.value.files.map(async file =>
    Array.from(new Uint8Array(await file.blob.arrayBuffer())))), [[0, 255, 13, 10], [1, 255, 13, 10]]);
});

test('drafts remain separated by endpoint, account, device and conversation', async () => {
  const {store} = fixture();
  await store.write(scope, 'new', draft('new draft'), 0);
  await store.write(scope, 'existing-chat', draft('existing draft', ['existing.txt']), 0);
  for (const otherScope of [scope.replace('18926', '18927'), scope.replace('owner-a', 'owner-b'),
    scope.replace('phone-a', 'phone-b')]) {
    assert.equal((await store.read(otherScope, 'new')).value, null);
  }
  assert.equal((await store.read(scope, 'existing-chat')).value.text, 'existing draft');
  assert.equal((await store.read(scope, 'another-chat')).value, null);
  assert.equal((await store.read(scope, 'new')).value.text, 'new draft');
});

test('stale writers cannot overwrite newer edits or resurrect a cleared draft', async () => {
  const first = fixture(), second = fixture(first.indexedDB);
  await first.store.write(scope, 'new', draft('original'), 0);
  const stale = await second.store.read(scope, 'new');
  await first.store.write(scope, 'new', draft('newer edit', ['kept.txt']), 1);
  await assert.rejects(second.store.write(scope, 'new', draft('stale edit'), stale.revision));
  assert.equal((await first.store.read(scope, 'new')).value.text, 'newer edit');
  const latest = await second.store.read(scope, 'new');
  assert.equal(await first.store.write(scope, 'new', null, 2), 3);
  await assert.rejects(second.store.write(scope, 'new', draft('late replay'), latest.revision));
  const cleared = await first.store.read(scope, 'new');
  assert.equal(cleared.revision, 3);
  assert.equal(cleared.value, null);
});

test('invalid attachment updates preserve the previously committed complete draft', async () => {
  const {store} = fixture();
  await store.write(scope, 'new', draft('saved'), 0);
  await assert.rejects(store.write(scope, 'new', draft('too many', Array.from({length: 21}, (_, i) => `${i}.txt`)), 1));
  await assert.rejects(store.write(scope, 'new', {text: 'invalid', files: [{name: 'broken.txt', blob: {size: 4}}]}, 1));
  const saved = await store.read(scope, 'new');
  assert.equal(saved.revision, 1);
  assert.equal(saved.value.text, 'saved');
  assert.equal(saved.value.files.length, 2);
});

test('capacity rejection does not evict another draft and cleared rows free capacity', async () => {
  const {store} = fixture();
  for (let index = 0; index < 30; index++) {
    await store.write(scope, `chat-${index}`, draft(`draft-${index}`, []), 0);
  }
  await assert.rejects(store.write(scope, 'overflow', draft('extra', []), 0));
  assert.equal((await store.read(scope, 'chat-0')).value.text, 'draft-0');
  await store.write(scope, 'chat-29', draft('edited last', []), 1);
  assert.equal((await store.read(scope, 'chat-29')).value.text, 'edited last');
  await store.write(scope, 'chat-0', null, 1);
  await store.write(scope, 'overflow', draft('now fits', []), 0);
  assert.equal((await store.read(scope, 'chat-0')).value, null);
  assert.equal((await store.read(scope, 'overflow')).value.text, 'now fits');
});

test('an aborted transaction cannot expose a partial replacement or consume its revision', async () => {
  const {store} = fixture();
  await store.write(scope, 'new', draft('saved bytes'), 0);
  const original = IDBObjectStore.prototype.put;
  let abortNext = true;
  IDBObjectStore.prototype.put = function (...args) {
    const result = original.apply(this, args);
    if (abortNext) {
      abortNext = false;
      const transaction = this.transaction;
      queueMicrotask(() => transaction.abort());
    }
    return result;
  };
  try {
    await assert.rejects(store.write(scope, 'new', draft('must roll back', ['replacement.txt']), 1));
  } finally {
    IDBObjectStore.prototype.put = original;
  }
  const saved = await store.read(scope, 'new');
  assert.equal(saved.revision, 1);
  assert.equal(saved.value.text, 'saved bytes');
  assert.equal(saved.value.files.length, 2);
  assert.equal(await store.write(scope, 'new', draft('retry succeeds'), 1), 2);
});

test('a text-only pending send stores JSON text and still restores legacy Blob receipts', async () => {
  const {indexedDB, store} = fixture();
  const fingerprint = JSON.stringify(['测试🙂', [], [], {runnerId: 'r'}]);
  const pending = {messageId: 'stable-retry', taskId: '', fingerprintBlob: new Blob([fingerprint])};
  await store.write(scope, 'new', {...draft('测试🙂', []), pending}, 0);
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('soduwork-mobile-drafts-v1', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction('drafts', 'readwrite');
    const bodies = tx.objectStore('drafts');
    const request = bodies.get([scope, 'new']);
    let stored;
    request.onsuccess = () => {
      stored = request.result;
      bodies.put({scope, key: 'new', files: [], fingerprintBlob: pending.fingerprintBlob});
    };
    await new Promise((resolve, reject) => {tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);});
    assert.equal(stored.fingerprintText, fingerprint);
    assert.equal(stored.fingerprintBlob, undefined);
    const restored = await fixture(indexedDB).store.read(scope, 'new');
    assert.equal(restored.value.pending.messageId, pending.messageId);
    assert.equal(await restored.value.pending.fingerprintBlob.text(), fingerprint);
  } finally {db.close();}
});

test('a store that rejects Blob cloning preserves exact attachment bytes and pending identity', async () => {
  const {indexedDB, store} = fixture();
  const content = Uint8Array.of(0, 255, 194, 13, 10);
  const value = draft('send with file', []);
  value.files.push({name: '原件.bin', type: 'application/octet-stream', lastModified: 712,
    blob: new Blob([content], {type: 'application/octet-stream'})});
  value.pending = {messageId: 'receipt-id', fingerprintBlob: new Blob(['exact receipt'])};
  const put = IDBObjectStore.prototype.put;
  let rejected = 0;
  IDBObjectStore.prototype.put = function(row, ...args) {
    if (this.name === 'drafts' && row.files.some(file => file.blob instanceof Blob)) {
      rejected++;
      throw new Error('Error preparing Blob/File data to be stored in object store');
    }
    return put.call(this, row, ...args);
  };
  try {
    assert.equal(await store.write(scope, 'send', value, 0), 1);
    assert.equal(rejected, 1);
    const record = await fixture(indexedDB).store.read(scope, 'send');
    const file = record.value.files[0];
    assert.equal(file.name, '原件.bin');
    assert.equal(file.lastModified, 712);
    assert.equal(file.blob.type, 'application/octet-stream');
    assert.deepEqual(new Uint8Array(await file.blob.arrayBuffer()), content);
    assert.equal(record.value.pending.messageId, 'receipt-id');
    assert.equal(await record.value.pending.fingerprintBlob.text(), 'exact receipt');
    await assert.rejects(store.write(scope, 'send', draft('stale', []), 0), /另一页面/);
  } finally {IDBObjectStore.prototype.put = put;}
});
