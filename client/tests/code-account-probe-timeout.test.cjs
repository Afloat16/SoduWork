'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const fs = require('./renderer-source.cjs');

const source = fs.readFileSync(path.join(__dirname, '../api.js'), 'utf8');
const tick = () => new Promise(setImmediate);
const response = (status, body) => ({ status, ok: status >= 200 && status < 300,
  text: async () => JSON.stringify(body) });

function fixture(fetch) {
  const timers = new Map(), storage = new Map();
  let now = 0, serial = 0;
  const window = {};
  vm.runInNewContext(source, { window, fetch, User: { id: 'synthetic' },
    navigator: { platform: 'test' }, console: { log() {}, error() {} },
    localStorage: { getItem: k => storage.get(k) || null,
      setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    AbortController, AbortSignal, FormData: class {}, WebSocket: class {},
    setTimeout(fn, ms) { const id = ++serial; timers.set(id, { fn, due: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); } });
  return { api: window.SoduWorkAPI, timers, advance(ms) {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.due <= now && timers.delete(id)) timer.fn();
  } };
}

test('Git probe accepts a backend result after the ordinary eight-second API deadline', async () => {
  let finish, signal, requested;
  const f = fixture((url, options) => {
    signal = options.signal; requested = { url, options };
    return new Promise((resolve, reject) => {
      finish = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  let state = 'pending';
  const pending = f.api.testMyGit('https://git.example.test/team/repo.git')
    .then(value => { state = 'success'; return value; }, error => { state = 'failed'; return error; });
  await tick();
  f.advance(8000); await tick();
  assert.equal(state, 'pending');
  assert.equal(signal.aborted, false);
  f.advance(32000);
  finish(response(200, { ok: true, kind: 'https', detail: 'fixture repository reached' }));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.match(requested.url, /\/my-git\/test$/);
  assert.equal(requested.options.method, 'POST');
  assert.deepEqual(JSON.parse(requested.options.body), { url: 'https://git.example.test/team/repo.git' });
  assert.equal(f.timers.size, 0);
});

test('Git probe remains bounded and disposes its timer after timeout', async () => {
  const f = fixture((_url, { signal }) => new Promise((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const pending = assert.rejects(f.api.testMyGit('git@git.example.test:team/repo.git'), /请求超时（90 秒）/);
  await tick();
  f.advance(90000);
  await pending;
  assert.equal(f.timers.size, 0);
});

test('Git backend failures retain their details and release the request timer', async () => {
  const f = fixture(async () => response(503, { detail: 'fixture key preparation failed' }));
  await assert.rejects(f.api.testMyGit('git@git.example.test:team/repo.git'),
    error => error.status === 503 && error.message === 'fixture key preparation failed');
  assert.equal(f.timers.size, 0);
});

test('ordinary API calls retain the eight-second timeout', async () => {
  const f = fixture((_url, { signal }) => new Promise((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const pending = assert.rejects(f.api.getTask('fixture-task'), /请求超时（8 秒）/);
  await tick();
  f.advance(8000);
  await pending;
  assert.equal(f.timers.size, 0);
});
