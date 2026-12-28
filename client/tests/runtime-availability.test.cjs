'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPiSessionBridge } = require('../main/agent-runtime/pi-session-bridge');

function adapter(id, health) {
  return {
    id, displayName: id.toUpperCase(), capabilities: [],
    async detect() { return typeof health === 'function' ? health() : health; },
    async createSession() { throw Error('not used in availability test'); },
  };
}

test('availableRuntimes probes every registered adapter, keeps Pi, and separates missing rows', async () => {
  const calls = [];
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', { ok: false, state: 'warming', reason: 'Pi is warming' }),
    runnerAdapters: [
      adapter('opencode', { ok: true, state: 'ready', version: '1.2.3' }),
      adapter('qwen', { ok: false, state: 'missing', reason: 'not installed' }),
      adapter('dsh', () => { calls.push('dsh'); throw Error('offline'); }),
    ],
    sessionModule: { open: async () => { throw Error('not used'); }, probe: async () => ({ ok: true }) },
  });
  const result = await bridge.availableRuntimes(null, { force: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.availableRuntimes.map(row => row.id), ['pi', 'opencode']);
  assert.deepEqual(result.missing.map(row => row.id), ['qwen', 'dsh']);
  assert.equal(result.runtimes.some(row => row.id === 'qwen'), true, 'catalog remains available to metadata consumers');
  assert.deepEqual(calls, ['dsh']);
  await bridge.dispose();
});

test('an unsupported platform adapter cannot mask a cold Runner or cache transient absence', async t => {
  let online = false;
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', { ok: true }),
    runnerAdapters: [
      adapter('freehand', { ok: false, state: 'unsupported' }),
      adapter('qwen', () => online ? { ok: true } : { ok: false, state: 'error' }),
    ],
    sessionModule: { open() {} },
  });
  t.after(() => bridge.dispose());
  assert.equal((await bridge.availableRuntimes(null)).retryable, true);
  online = true;
  const ready = await bridge.availableRuntimes(null);
  assert.deepEqual(ready.availableRuntimes.map(row => row.id), ['pi', 'qwen']);
  assert.strictEqual(await bridge.availableRuntimes(null), ready);
});

test('chooser probes stay within Runner discovery capacity and preserve catalog order', async () => {
  const ids = ['opencode', 'codex', 'qwen', 'dsh', 'kimi'];
  let active = 0, peak = 0;
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', { ok: true }),
    runnerAdapters: ids.map(id => adapter(id, async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { ok: true };
    })),
    sessionModule: { open() {} },
  });
  try {
    const result = await bridge.availableRuntimes(null, { force: true });
    assert.deepEqual(result.availableRuntimes.map(row => row.id), ['pi', ...ids]);
    assert.equal(peak, 2);
  } finally { await bridge.dispose(); }
});

test('warming the local SDK never occupies either of the two Runner probe slots', async t => {
  let ready, finish;
  const pi = new Promise(resolve => { ready = resolve; });
  const blocked = new Promise(resolve => { finish = resolve; });
  const active = [];
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', () => pi),
    runnerAdapters: ['opencode', 'qwen'].map(id => adapter(id, async () => {
      active.push(id); await blocked; return { ok: true };
    })),
    sessionModule: { open() {} },
  });
  t.after(() => bridge.dispose());
  const pending = bridge.availableRuntimes(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(active, ['opencode', 'qwen']);
  ready({ ok: true }); finish();
  const result = await pending;
  assert.deepEqual(result.availableRuntimes.map(row => row.id), ['pi', 'opencode', 'qwen']);
});

test('an early warmup while the Runner starts cannot cache a transient outage', async t => {
  let online = false;
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', { ok: true }),
    runnerAdapters: [adapter('opencode', () => online ? { ok: true } : { ok: false, state: 'error' })],
    sessionModule: { open() {} },
  });
  t.after(() => bridge.dispose());
  const initial = await bridge.availableRuntimes(null);
  assert.deepEqual(initial.availableRuntimes.map(row => row.id), ['pi']);
  online = true;
  const result = await bridge.availableRuntimes(null);
  assert.deepEqual(result.availableRuntimes.map(row => row.id), ['pi', 'opencode']);
});

test('refresh after invalidation drops queued obsolete probes and shares the Runner capacity', async t => {
  const ids = ['opencode', 'codex', 'qwen', 'dsh', 'kimi'];
  let release, active = 0, peak = 0, calls = 0;
  const held = new Promise(resolve => { release = resolve; });
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', { ok: true }),
    runnerAdapters: ids.map(id => adapter(id, async () => {
      peak = Math.max(peak, ++active);
      if (++calls <= 2) await held;
      else await new Promise(resolve => setImmediate(resolve));
      active--;
      return { ok: true };
    })),
    sessionModule: { open() {} },
  });
  t.after(() => bridge.dispose());
  const old = bridge.availableRuntimes(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  bridge.invalidateRuntimes();
  const latest = bridge.availableRuntimes(null);
  release();
  const [, result] = await Promise.all([old, latest]);
  assert.deepEqual(result.availableRuntimes.map(row => row.id), ['pi', ...ids]);
  assert.equal(calls, 2 + ids.length, 'only already running checks outlive the old catalog');
  assert.equal(peak, 2);
});

test('availableRuntimes coalesces concurrent probes and reuses the short cache', async () => {
  let count = 0;
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', { ok: true }),
    runnerAdapters: [adapter('opencode', async () => { count++; await new Promise(resolve => setTimeout(resolve, 5)); return { ok: true }; })],
    sessionModule: { open: async () => { throw Error('not used'); }, probe: async () => ({ ok: true }) },
  });
  const [a, b, forced] = await Promise.all([
    bridge.availableRuntimes(null, { force: true }),
    bridge.availableRuntimes(null),
    bridge.availableRuntimes(null, { force: true }),
  ]);
  assert.strictEqual(a, b);
  assert.strictEqual(a, forced, 'manual refresh joins the inventory already probing this account');
  assert.equal(count, 1);
  const c = await bridge.availableRuntimes(null);
  assert.strictEqual(c, a);
  assert.equal(count, 1);
  await bridge.dispose();
});


test('installation invalidation bypasses cached absence and late probes cannot restore stale versions', async () => {
  const pending = [];
  const bridge = createPiSessionBridge({adapter:adapter('pi',{ok:true}),
    runnerAdapters:[adapter('opencode',()=>new Promise(resolve=>pending.push(resolve)))],
    sessionModule:{open:async()=>{},probe:async()=>({ok:true})}});
  const old = bridge.availableRuntimes(null);
  bridge.invalidateRuntimes();
  const latest = bridge.availableRuntimes(null);
  pending[1]({ok:true,version:'2.0'});
  const current = await latest;
  pending[0]({ok:false,state:'missing'}); await old;
  assert.strictEqual(await bridge.availableRuntimes(null),current);
  assert.equal(current.availableRuntimes.find(row=>row.id==='opencode').availability.version,'2.0');
  bridge.invalidateRuntimes();
  const removed = bridge.availableRuntimes(null); pending[2]({ok:false,state:'missing'});
  assert.deepEqual((await removed).availableRuntimes.map(row=>row.id),['pi']);
  await bridge.dispose();
});

test('picker discovery follows account and configuration changes while non-picker freshness stays bounded', async t => {
  let calls = 0, now = 100000, scope = 'owner-a';
  const app = {};
  t.mock.method(Date, 'now', () => now);
  t.mock.method(require('../main/device-auth'), 'localOwner', () => scope);
  const bridge = createPiSessionBridge({
    adapter: adapter('pi', {ok:true}),
    runnerAdapters: [adapter('opencode', () => ({ok:true, version:String(++calls)}))],
    sessionModule: { open() {} },
  });
  t.after(() => bridge.dispose());
  const warm = await bridge.availableRuntimes(app);
  now += 3600000;
  assert.equal(await bridge.availableRuntimes(app, {picker:true}), warm);
  assert.equal(calls, 1);
  assert.notEqual(await bridge.availableRuntimes(app), warm);
  assert.equal(calls, 2);
  scope = 'owner-b';
  await Promise.all([bridge.availableRuntimes(app, {picker:true}), bridge.availableRuntimes(app, {picker:true})]);
  assert.equal(calls, 3);
  bridge.invalidateRuntimes();
  await bridge.availableRuntimes(app, {picker:true});
  assert.equal(calls, 4);
  await bridge.availableRuntimes(app, {picker:true, force:true});
  assert.equal(calls, 5);
});
