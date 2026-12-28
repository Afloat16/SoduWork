'use strict';

// Run offline with node --expose-gc e2e/desktop-plugin-lifecycle.cjs from client/.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { getHeapSpaceStatistics } = require('node:v8');
const { Context } = require('@cordisjs/core');
const { createDesktopPlugins } = require('../main/desktop-plugins/manager.cjs');

async function sample() {
  await nextTurn();
  global.gc?.();
  // V8 may grow its young generation substantially during rapid reloads.
  const { heapUsed, heapTotal, rss } = process.memoryUsage();
  const nursery = getHeapSpaceStatistics().find(space => space.space_name === 'new_space');
  return { heapUsed, heapTotal, rss, newSpaceBytes: nursery?.space_size, newSpaceUsed: nursery?.space_used_size };
}

async function main() {
  const context = new Context();
  await context.start();
  const counts = () => ({
    registry: context.registry.size,
    disposables: context.scope.disposables.length,
  });
  const root = counts();
  const plugins = createDesktopPlugins(context);
  const baseline = counts();
  const bus = new EventEmitter();
  const service = 'soduWorkFixture';
  let hits = 0, started = 0, released = 0;

  function consumer(ctx, config, signal) {
    const instance = ctx.get(service);
    const ping = () => instance.ping();
    started++;
    ctx.on('fixture/ping', ping);
    bus.on('ping', ping);
    return async () => {
      await Promise.resolve();
      bus.off('ping', ping);
      if (signal.aborted) released++;
    };
  }

  async function check(active) {
    await plugins.idle();
    assert.equal(!!context.get(service), active);
    assert.equal(bus.listenerCount('ping'), active ? 1 : 0);
    const previous = hits;
    context.emit('fixture/ping');
    bus.emit('ping');
    assert.equal(hits - previous, active ? 2 : 0);
    assert.equal(started - released, active ? 1 : 0);
  }

  async function cycle() {
    plugins.register({ id: 'consumer', version: '1.0.0', required: [service] }, consumer);
    await check(false);
    plugins.register({ id: 'provider', version: '1.0.0' }, ctx => {
      ctx.set(service, { ping() { hits++; } });
    });
    await check(true);
    plugins.setEnabled('provider', false);
    await check(false);
    plugins.setEnabled('provider', true);
    await check(true);
    plugins.reload('consumer');
    await check(true);
    plugins.unregister('provider');
    await check(false);
    plugins.unregister('consumer');
    await plugins.idle();
    assert.deepEqual(counts(), baseline);
    // Let Node drain the turn between user actions, including weak references.
    await nextTurn();
  }

  const warmup = 60, cycles = 600;
  try {
    for (let i = 0; i < warmup; i++) await cycle();
    const before = await sample();
    const start = performance.now();
    for (let i = 0; i < cycles; i++) await cycle();
    const elapsedMs = Math.round(performance.now() - start);
    const after = await sample();
    assert.equal(started, (warmup + cycles) * 3);
    assert.equal(released, started);
    // Heap and RSS depend on the allocator. Live resources are the pass criteria.
    console.log(JSON.stringify({ warmup, cycles, elapsedMs, started, released, baseline,
      explicitGc: !!global.gc, before, after, heapDeltaBytes: after.heapUsed - before.heapUsed,
      rssDeltaBytes: after.rss - before.rss }));
  } finally {
    await plugins.dispose();
    assert.deepEqual(counts(), root);
    await context.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
