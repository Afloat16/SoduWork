'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Context } = require('@cordisjs/core');
const { AgentRuntimeRegistry } = require('./agent-runtime/registry');
const { createDesktopPlugins } = require('./desktop-plugins/manager.cjs');
const capabilities = require('./desktop-plugins/capability-service.cjs');

function runtime(id, capabilities = ['mcp']) {
  return { id, capabilities, displayName: id, detect() { assert.fail('no eager probes'); }, createSession() {} };
}
function fixture(t) {
  const context = new Context();
  const registry = new AgentRuntimeRegistry();
  const plugins = createDesktopPlugins(context);
  context.set('soduWorkAgentRuntime', registry);
  capabilities.register(plugins);
  t.after(async () => { await plugins.dispose(); await context.stop(); });
  const service = context.get('soduWorkCapabilities');
  return { context, plugins, registry, service };
}

const entry = { id: 'sample.read', source: 'sample', permission: 'sample.read', requires: ['mcp'] };
const grant = { source: 'sample', adapterId: 'pi', authorize: info => info.permission === 'sample.read' };

test('describe uses current catalog filters and never exposes private registration data', t => {
  const { registry, service } = fixture(t);
  const remove = registry.register(runtime('pi'));
  registry.register(runtime('chat', []));
  const schema = { type: 'object', properties: { title: { type: 'string' } } };
  const unregister = service.register({ ...entry, inputSchema: schema, internal: () => {} },
    () => assert.fail('discovery must not execute a handler'));
  const filters = { source: 'sample', adapterId: 'pi' };
  schema.properties.title.type = 'boolean';
  const copy = service.describe(entry.id, filters);
  assert.deepEqual(copy, { ...entry, inputSchema: { type: 'object', properties: { title: { type: 'string' } } } });
  copy.inputSchema.properties.title.type = 'number';
  copy.requires.length = 0;
  assert.equal(service.describe(entry.id).inputSchema.properties.title.type, 'string');
  assert.deepEqual(service.list(filters), [entry]);
  for (const filter of [{ source: 'other' }, { adapterId: 'chat' }, { adapterId: 'missing' }]) {
    assert.equal(service.describe(entry.id, filter), undefined);
    assert.deepEqual(service.list(filter), []);
  }
  remove();
  assert.equal(service.describe(entry.id, filters), undefined);
  unregister();
  service.register(entry, () => {});
  assert.deepEqual(service.describe(entry.id), entry);
});

test('invalid or oversized metadata cannot reserve an id or execute schema getters', t => {
  const { service } = fixture(t);
  let accessed = false;
  const accessor = { get type() { accessed = true; return 'object'; } };
  for (const fields of [
    { version: '1.2' }, { description: '  ' }, { description: '大'.repeat(24000) },
    { inputSchema: { type: 'array' } }, { outputSchema: null }, { inputSchema: accessor },
    { outputSchema: { type: 'object', transform() {} } },
  ]) {
    assert.throws(() => service.register({ ...entry, ...fields }, () => {}));
    assert.equal(service.describe(entry.id), undefined);
  }
  assert.throws(() => service.register({
    ...entry, get inputSchema() { accessed = true; return { type: 'object' }; },
  }, () => {}));
  assert.equal(accessed, false);
  service.register({ ...entry, requires: [], version: '1.0.0' }, () => {});
  assert.equal(service.describe(entry.id, { adapterId: 'missing' }), undefined);
  assert.equal(service.describe(entry.id).version, '1.0.0');
});

test('capabilities follow dynamic runtime compatibility and require an explicit synchronous grant', async t => {
  const { registry, service } = fixture(t);
  const remove = registry.register(runtime('pi'));
  registry.register(runtime('custom-chat', []));
  let count = 0;
  const unregister = service.register(entry, payload => { count++; return payload; });
  assert.deepEqual(service.list({ adapterId: 'pi' }), [entry]);
  assert.deepEqual(service.list({ adapterId: 'custom-chat' }), []);
  assert.deepEqual(service.list({ adapterId: 'missing' }), []);
  assert.throws(() => { service.list()[0].requires.push('skills'); });
  assert.throws(() => service.register(entry, () => {}), { code: 'CAPABILITY_DUPLICATE' });
  for (const invalid of [{}, { source: 'jiyong' }, { adapterId: 'custom-chat' }, { adapterId: undefined },
    { adapterId: 'missing' }, { authorize: undefined }, { authorize: async () => true }, { authorize: () => false }]) {
    await assert.rejects(service.invoke(entry.id, {}, Object.keys(invalid).length ? { ...grant, ...invalid } : {}),
      { code: 'CAPABILITY_DENIED' });
  }
  assert.equal(count, 0);
  assert.equal(await service.invoke(entry.id, 'ok', grant), 'ok');
  remove();
  await assert.rejects(service.invoke(entry.id, {}, grant), { code: 'CAPABILITY_DENIED' });
  assert.equal(unregister(), true);
  service.register(entry, () => 2);
  assert.equal(unregister(), false);
  registry.register(runtime('pi'));
  assert.equal(await service.invoke(entry.id, null, grant), 2);
});

test('grants and runtime identity are rechecked before publishing a result', async t => {
  const { registry, service } = fixture(t);
  const remove = registry.register(runtime('pi'));
  service.register(entry, () => 'private');
  let valid = true;
  const stale = service.invoke(entry.id, {}, { ...grant, authorize: () => valid });
  valid = false;
  await assert.rejects(stale, { code: 'CAPABILITY_DENIED' });
  const replaced = service.invoke(entry.id, {}, grant);
  remove();
  registry.register(runtime('pi'));
  await assert.rejects(replaced, { code: 'CAPABILITY_REVOKED' });
});

test('unload and caller cancellation settle blocked calls, reload does not revive old references', async t => {
  const { context, plugins, registry, service } = fixture(t);
  registry.register(runtime('pi'));
  let signal;
  service.register(entry, (_, __, current) => { signal = current; return new Promise(() => {}); });
  const cancel = new AbortController();
  const first = service.invoke(entry.id, null, { ...grant, signal: cancel.signal });
  cancel.abort();
  await assert.rejects(first, { code: 'CAPABILITY_REVOKED' });
  const second = service.invoke(entry.id, null, grant);
  plugins.setEnabled('capability-service', false);
  assert.equal(signal.aborted, true);
  await assert.rejects(second, { code: 'CAPABILITY_REVOKED' });
  assert.equal(context.get('soduWorkCapabilities'), undefined);
  plugins.setEnabled('capability-service', true);
  await plugins.idle();
  assert.throws(() => service.register(entry, () => {}), { code: 'CAPABILITY_UNAVAILABLE' });
  assert.deepEqual(context.get('soduWorkCapabilities').list(), []);
});
