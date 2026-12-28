'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { Context } = require('@cordisjs/core');
const { createDesktopHost } = require('./desktop-host.cjs');
const { createDesktopPlugins } = require('./desktop-plugins/manager.cjs');
const { createWarmupBridge } = require('./desktop-plugins/conversation-warmup.cjs');

const manifest = (id, options) => ({ id, version: '1.0.0', ...options });
function fixture(t, file) {
  const context = new Context();
  const errors = [];
  const plugins = createDesktopPlugins(context, { file, report: message => errors.push(message) });
  t.after(async () => { await plugins.dispose(); await context.stop(); });
  return { context, plugins, errors, status: id => plugins.list().find(row => row.id === id) };
}

test('required Cordis services suspend dependants, optional ones stay live across provider replacement', async t => {
  const { context, plugins, status } = fixture(t);
  const calls = [];
  plugins.register(manifest('required', { required: ['formatter'] }), ctx => {
    calls.push(ctx.get('formatter').format());
    return () => calls.push('stop');
  });
  plugins.register(manifest('optional', { optional: ['formatter'] }), ctx => {
    calls.push('once');
    ctx.set('preview', () => ctx.get('formatter')?.format() || 'plain');
  });
  assert.deepEqual(status('required').missing, ['formatter']);
  assert.equal(status('required').status, 'waiting');
  const preview = context.get('preview');
  assert.equal(preview(), 'plain');
  plugins.register(manifest('alpha'), ctx => { ctx.set('formatter', { format: () => 'A' }); });
  await plugins.idle();
  assert.equal(preview(), 'A');
  assert.equal(status('required').status, 'active');
  plugins.unregister('alpha');
  assert.equal(preview(), 'plain');
  plugins.register(manifest('beta'), ctx => { ctx.set('formatter', { format: () => 'B' }); });
  await plugins.idle();
  assert.equal(preview(), 'B');
  assert.deepEqual(calls, ['once', 'A', 'stop', 'B']);
  assert.equal(status('optional').status, 'active');
  const metrics = status('required').lastStart;
  assert.ok(metrics.elapsedMs >= 0 && metrics.cpuMicros >= 0 && Number.isFinite(metrics.heapDeltaBytes));
  status('required').required.length = 0;
  assert.deepEqual(status('required').required, ['formatter']);
});

test('manifests reject ambiguous dependencies, invalid versions, duplicate ids and unknown control targets', t => {
  const { plugins } = fixture(t);
  const apply = () => {};
  for (const spec of [
    manifest('../invalid'), manifest('one', { version: 'latest' }),
    manifest('one', { required: 'test' }), manifest('one', { optional: ['x'], required: ['x'] }),
    manifest('one', { enabledByDefault: 'yes' }), manifest('one', { apiVersion: 2 }),
  ]) assert.throws(() => plugins.register(spec, apply));
  assert.throws(() => plugins.register(manifest('one'), 'path'));
  plugins.register(manifest('one'), apply);
  assert.throws(() => plugins.register(manifest('one'), apply), /Duplicate/);
  assert.throws(() => plugins.setEnabled('missing', true), /Unknown/);
  assert.throws(() => plugins.setEnabled('one', 1));
  assert.equal(plugins.list().length, 1);
});

test('preferences survive a fresh host, disabled code stays lazy, rejected writes do not restart it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-preferences-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'desktop-plugins.json');
  const one = fixture(t, file).plugins;
  const seen = [];
  const load = (_ctx, config) => { seen.push(config.locale); config.locale = 'changed'; };
  one.register(manifest('i18n', { enabledByDefault: false }), load);
  assert.equal(fs.existsSync(file), false);
  one.configure('i18n', { locale: 'en' });
  assert.equal(one.reload('i18n'), false);
  await one.dispose();
  const two = fixture(t, file).plugins;
  two.register(manifest('i18n'), load);
  assert.deepEqual(seen, []);
  two.setEnabled('i18n', true);
  assert.equal(two.configure('i18n', { locale: 'en' }), false);
  two.configure('i18n', { locale: 'zh' });
  await two.idle();
  assert.deepEqual(seen, ['en', 'zh']);
  assert.ok(!JSON.stringify(two.list()).includes('locale'));
  fs.writeFileSync(file, 'changed outside the application');
  assert.throws(() => two.setEnabled('i18n', false), /changed/);
  assert.equal(two.list()[0].status, 'active');
  await two.dispose();
  const { plugins, errors } = fixture(t, file);
  assert.equal(errors.length, 1);
  plugins.register(manifest('safe'), () => {});
  assert.equal(plugins.list()[0].status, 'active');
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed outside the application');
});

test('failed activations release partially installed services, report no secrets and support retry', async t => {
  const { plugins, context, errors, status } = fixture(t);
  let attempts = 0;
  plugins.register(manifest('healthy'), ctx => { ctx.set('stable', true); });
  plugins.register(manifest('retry'), ctx => {
    ctx.set('temporary', true);
    if (++attempts === 1) throw Error('private details');
    if (attempts === 2) return Promise.reject(Error('private details'));
    return async () => { throw Error('private details'); };
  });
  for (let i = 0; i < 2; i++) {
    await plugins.idle();
    assert.equal(status('retry').status, 'failed');
    assert.equal(context.get('temporary'), undefined);
    assert.equal(context.get('stable'), true);
    plugins.reload('retry');
  }
  await plugins.idle();
  assert.equal(status('retry').status, 'active');
  plugins.setEnabled('retry', false);
  await plugins.idle();
  assert.equal(status('retry').error, 'DISPOSE_FAILED');
  assert.equal(context.get('temporary'), undefined);
  assert.equal(errors.length, 3);
  assert.ok(!errors.join().includes('private'));
});

test('a late startup and asynchronous release finish before reusing an id', async t => {
  const { context, plugins } = fixture(t);
  const trace = [];
  let resolve;
  plugins.register(manifest('slow'), async (ctx, _config, signal) => {
    ctx.set('oldInstance', true);
    await new Promise(done => { resolve = done; });
    trace.push(signal.aborted ? 'cancelled' : 'running');
    return async () => { await nextTurn(); trace.push('released'); };
  });
  plugins.unregister('slow');
  assert.equal(context.get('oldInstance'), undefined);
  plugins.register(manifest('slow'), () => { trace.push('new'); });
  assert.deepEqual(trace, []);
  resolve();
  await plugins.idle();
  assert.deepEqual(trace, ['cancelled', 'released', 'new']);
});

test('nested control cannot orphan a partially mounted plugin', async t => {
  const { plugins, context, status } = fixture(t);
  plugins.register(manifest('changing'), ctx => {
    ctx.set('transient', true);
    plugins.unregister('changing');
  });
  await plugins.idle();
  assert.equal(status('changing').status, 'failed');
  assert.equal(context.get('transient'), undefined);
  plugins.unregister('changing');
  assert.deepEqual(plugins.list(), []);
});

test('a failed Cordis ready hook marks the plugin failed and releases its resources', async t => {
  const { plugins, context, status } = fixture(t);
  let disposed = 0;
  context.on('internal/error', () => {});
  plugins.register(manifest('late'), ctx => {
    ctx.on('ready', async () => { throw Error('not ready'); });
    ctx.set('temporary', true);
    return () => { disposed++; };
  });
  await context.start();
  await plugins.idle();
  assert.equal(status('late').status, 'failed');
  assert.equal(context.get('temporary'), undefined);
  assert.equal(disposed, 1);
});

test('a stalled initializer cannot block shutdown of unrelated services', async t => {
  const { plugins, context, errors } = fixture(t);
  plugins.register(manifest('stalled'), () => new Promise(() => {}));
  plugins.register(manifest('healthy'), ctx => { ctx.set('available', true); });
  assert.equal(context.get('available'), true);
  const closing = plugins.dispose();
  assert.equal(context.get('available'), undefined);
  assert.equal(plugins.dispose(), closing);
  await closing;
  assert.deepEqual(errors, ['stalled: shutdown timed out']);
});

test('replacing the runtime registry never reinstalls the desktop or its IPC', async t => {
  const desktop = createDesktopHost();
  t.after(() => desktop.close());
  const events = [];
  assert.throws(() => desktop.mount(() => {}), /Agent runtime/);
  const remove = desktop.context.set('soduWorkAgentRuntime', {});
  desktop.mount(() => {
    events.push('mount');
    return () => events.push('close');
  });
  remove();
  desktop.context.set('soduWorkAgentRuntime', {});
  assert.deepEqual(events, ['mount']);
  await desktop.close();
  assert.deepEqual(events, ['mount', 'close']);
});

test('desktop warmup can be disabled and resumed without losing Runner readiness or reopening a session', async t => {
  const desktop = createDesktopHost();
  const bridge = createWarmupBridge(desktop.context);
  const app = new EventEmitter();
  const session = new EventEmitter();
  const events = [];
  const bindings = () => ({
    app,
    auth: {
      onSessionIssued(fn) { session.on('issued', fn); return () => session.off('issued', fn); },
      authenticatedIdentity: async () => ({}), localOwner: () => 'fixture',
      identity: () => ({ clientId: 'fixture' }), session: () => 'fixture',
      lifetimeSignal: () => new AbortController().signal,
    },
    pi: { async loadSdk() {}, async prewarmResources() {}, async prewarm() { events.push('pi'); } },
    session: {
      async availableRuntimes() { events.push('runner'); return { ok: true, availableRuntimes: [] }; },
    },
    resources: async () => ({}),
  });
  const runtime = {};
  desktop.context.set('soduWorkAgentRuntime', runtime);
  t.after(() => desktop.close());
  desktop.mount((_ctx, plugins) => bridge.register(plugins, bindings));
  const plugins = desktop.plugins;
  const id = 'conversation-warmup';
  plugins.setEnabled(id, false);
  bridge.runnerStarted();
  await nextTurn();
  assert.equal(app.listenerCount('before-quit'), 0);
  assert.equal(session.listenerCount('issued'), 0);
  assert.deepEqual(events, []);
  plugins.setEnabled(id, true);
  await plugins.idle();
  await nextTurn();
  assert.deepEqual(events, ['pi', 'runner']);
  bridge.reset();
  plugins.reload(id);
  await plugins.idle();
  await nextTurn(); await nextTurn();
  assert.deepEqual(events, ['pi', 'runner', 'pi']);
  assert.equal(app.listenerCount('before-quit'), 1);
  assert.equal(session.listenerCount('issued'), 1);
  assert.equal(desktop.context.get('soduWorkAgentRuntime'), runtime);
  await desktop.close();
  assert.equal(app.listenerCount('before-quit'), 0);
  assert.equal(session.listenerCount('issued'), 0);
  assert.throws(() => plugins.register(manifest('late'), () => {}), /closed/);
});
