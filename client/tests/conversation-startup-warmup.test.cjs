'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createPiSessionBridge } = require('../main/agent-runtime/pi-session-bridge');
const { install } = require('../main/agent-runtime/conversation-warmup.cjs');

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, overrides = {}) {
  const app = new EventEmitter();
  const calls = [], configs = [];
  let issued, active = overrides.initial;
  const auth = {
    authenticatedIdentity: async () => active,
    onSessionIssued(fn) { issued = fn; return () => { issued = null; }; },
    identity: () => active,
    session: () => active?.session,
    lifetimeSignal: () => new AbortController().signal,
    localOwner: () => active && require('../main/platform-connections/runtime.cjs').scope(active),
  };
  const pi = {
    async loadSdk() { calls.push('sdk'); },
    async prewarmResources() { calls.push('resources'); },
    async prewarm(_, id) { assert.equal(id.session, active.session); calls.push('pi'); },
  };
  const session = {
    invalidateRuntimes() { calls.push('invalidate'); },
    async availableRuntimes() {
      calls.push('discovery');
      return { ok: true, availableRuntimes: catalog.runtimes() };
    },
  };
  const warm = install({ app, auth, pi, session, resources: async () => ({}),
    fetchModel: async (id, name, timeout, fetch, force, agent, options) => {
      configs.push({ agent, name, sameSession: id.session === active.session,
        sameApp: options.app === app, allowLocal: options.allowLocal });
    }, ...overrides });
  t.after(() => app.emit('before-quit'));
  return { app, warm, calls, configs, subscribed: () => Boolean(issued), login(id) { active = id; issued?.(id); } };
}

test('SDK starts independently of skills, late sign-in warms all installed runtimes without a composer', async t => {
  let release;
  const resources = new Promise(resolve => { release = resolve; });
  const probes = [], opens = [];
  const adapter = ({ id }) => ({
    id, displayName: id, capabilities: [],
    async detect() { probes.push(id); return { ok: true, state: 'ready' }; },
    async createSession() { opens.push(id); throw Error('unexpected open'); },
  });
  const session = createPiSessionBridge({
    adapter: adapter(catalog.runtime('pi')), runnerAdapters: catalog.runnerRuntimes().map(adapter),
    sessionModule: { open() { opens.push('pi'); } },
  });
  t.after(() => session.dispose());
  const f = fixture(t, { resources: () => resources, session });
  f.warm.runnerStarted();
  await flush();
  assert.ok(f.calls.includes('sdk'));
  assert.ok(!f.calls.includes('pi'));
  assert.deepEqual(probes, []);
  f.login(identity());
  f.login(identity());
  await flush();
  assert.equal(f.calls.filter(x => x === 'pi').length, 1);
  assert.deepEqual(probes.sort(), catalog.runtimes().map(r => r.id).sort());
  assert.deepEqual(opens, []);
  const expected = catalog.runtimes().filter(r => r.transport === 'runner' && r.modelMode === 'managed');
  assert.deepEqual(f.configs.map(c => c.agent).sort(), expected.map(r => r.id).sort());
  assert.ok(f.configs.every(c => c.name === '' && c.sameSession && c.sameApp && c.allowLocal));
  release({});
  await flush();
  assert.ok(f.calls.includes('resources'));
});

test('restored login warms Pi before Runner starts, replacement Runner and catalog updates warm again', async t => {
  const f = fixture(t, { initial: identity() });
  await flush(); await flush();
  assert.ok(f.calls.includes('pi'));
  f.warm.runnerStarted();
  await flush();
  f.warm.runnerStarted();
  await flush();
  assert.equal(f.calls.filter(x => x === 'discovery').length, 2);
  assert.equal(f.calls.filter(x => x === 'pi').length, 1);
  f.warm.refresh();
  await flush();
  assert.equal(f.calls.filter(x => x === 'discovery').length, 3);
  assert.equal(f.calls.filter(x => x === 'pi').length, 2);
  f.app.emit('before-quit');
  assert.equal(f.subscribed(), false);
  f.warm.dispose();
  f.login(identity('two'));
  f.warm.runnerStarted();
  await flush();
  assert.equal(f.calls.filter(x => x === 'discovery').length, 3);
});

test('disposing warmup removes subscriptions and ignores late resource and discovery results', async t => {
  let resolveResources, resolveRuntimes;
  const resources = new Promise(resolve => { resolveResources = resolve; });
  const runtimes = new Promise(resolve => { resolveRuntimes = resolve; });
  let probes = 0;
  const f = fixture(t, {
    initial: identity(), resources: () => resources,
    session: { availableRuntimes() { ++probes; return runtimes; } },
  });
  f.warm.runnerStarted();
  await flush();
  assert.equal(probes, 1);
  assert.equal(f.subscribed(), true);
  assert.equal(f.app.listenerCount('before-quit'), 1);
  f.warm.dispose();
  f.warm.dispose();
  assert.equal(f.subscribed(), false);
  assert.equal(f.app.listenerCount('before-quit'), 0);
  resolveResources({});
  resolveRuntimes({ ok: true, availableRuntimes: [catalog.runtime('qwen')] });
  f.login(identity('two'));
  f.warm.refresh();
  f.warm.runnerStarted();
  await flush();
  assert.deepEqual(f.calls, ['sdk', 'pi']);
  assert.equal(probes, 1);
  assert.deepEqual(f.configs, []);
});

test('a synchronous install failure rolls back hooks and queued warmup work', async () => {
  const app = new EventEmitter();
  let released = 0, warmed = 0;
  const auth = {
    onSessionIssued(schedule) { schedule(); return () => { released++; }; },
    authenticatedIdentity() { throw Error('identity unavailable'); },
    localOwner() { warmed++; },
  };
  assert.throws(() => install({ app, auth, pi: {
    async loadSdk() {}, async prewarmResources() { warmed++; },
  }, resources: async () => ({}) }), /identity unavailable/);
  assert.equal(app.listenerCount('before-quit'), 0);
  assert.equal(released, 1);
  await flush();
  assert.equal(warmed, 0);
});

test('a cold Runner gets a background retry without a user opening the picker', async t => {
  let attempts = 0;
  const f = fixture(t, { initial: identity(), session: {
    async availableRuntimes() {
      if (++attempts === 1) return { ok: true, retryable: true, availableRuntimes: [] };
      return { ok: true, availableRuntimes: [catalog.runtime('qwen')] };
    },
  } });
  f.warm.runnerStarted();
  await flush();
  assert.equal(attempts, 1);
  await new Promise(resolve => setTimeout(resolve, 850));
  assert.equal(attempts, 2);
  assert.deepEqual(f.configs.map(c => c.agent), ['qwen']);
});

test('bounded config preparation skips unavailable and account-only models, cancels the old queue on logout', async t => {
  const agents = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const row = id => ({ id, transport: 'runner', modelMode: 'managed' });
  const f = fixture(t, { initial: identity(),
    session: { invalidateRuntimes() {}, async availableRuntimes() {
      return { ok: true, availableRuntimes: [
        { ...row('codex'), modelMode: 'account' },
        { ...row('qwen'), availability: { vendorAccountOnly: true } },
        row('opencode'), row('dsh'), row('kimi')], missing: [row('copilot')] };
    } },
    async fetchModel(...args) { agents.push(args[5]); await pending; },
  });
  f.warm.runnerStarted();
  await flush(); await flush();
  assert.deepEqual(agents, ['opencode', 'dsh']);
  f.warm.reset();
  release();
  await flush();
  assert.deepEqual(agents, ['opencode', 'dsh']);
});
