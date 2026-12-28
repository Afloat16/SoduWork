'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate } = require('node:timers/promises');
const { Context } = require('@cordisjs/core');
const { AgentRuntimeRegistry } = require('./agent-runtime/registry');
const { createDesktopPlugins } = require('./desktop-plugins/manager.cjs');
const capabilities = require('./desktop-plugins/capability-service.cjs');

// Test-only Cordis provider. No renderer endpoint or production registration.
const manifest = {
  id: 'sample-text', version: '1.0.0', apiVersion: 1, required: ['soduWorkCapabilities'],
};
const maxLength = 4096;
const operation = {
  id: 'text.count', source: manifest.id, permission: 'text.count', version: '1.0.0',
  description: 'Count Unicode code points in a string.',
  inputSchema: {
    type: 'object', properties: { text: { type: 'string', maxLength } },
    required: ['text'], additionalProperties: false,
  },
  outputSchema: {
    type: 'object', properties: { count: { type: 'integer', minimum: 0 } },
    required: ['count'], additionalProperties: false,
  },
};

function apply(ctx) {
  const service = ctx.get('soduWorkCapabilities');
  const unregister = service.register(operation, async (input, _scope, signal) => {
    // Schemas describe the contract. The provider enforces it.
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        !Object.hasOwn(input, 'text') || Object.keys(input).length !== 1 ||
        typeof input.text !== 'string') throw TypeError('Invalid text');
    const { text } = input;
    // Yield once to exercise cancellation without a timer or external process.
    await setImmediate(undefined, { signal });
    let count = 0;
    for (const _point of text) {
      if (++count > maxLength) throw TypeError('Invalid text');
    }
    return { count };
  });
  ctx.on('dispose', unregister);
}

test('a native provider publishes a contract and revokes only its own calls on disable', async t => {
  const context = new Context();
  const plugins = createDesktopPlugins(context);
  t.after(async () => { await plugins.dispose(); await context.stop(); });
  context.set('soduWorkAgentRuntime', new AgentRuntimeRegistry());
  capabilities.register(plugins);
  const service = context.get('soduWorkCapabilities');
  const legacy = { id: 'legacy.read', source: 'legacy', permission: 'legacy.read' };
  service.register(legacy, () => 'still active');
  plugins.register(manifest, apply);
  await plugins.idle();

  const summary = { id: 'text.count', source: 'sample-text', permission: 'text.count', requires: [] };
  assert.deepEqual(service.list({ source: manifest.id }), [summary]);
  assert.deepEqual(service.describe(operation.id), { ...operation, requires: [] });
  const input = { text: 'Hi🌏' };
  const grant = { source: manifest.id, authorize(info) {
    assert.deepEqual(info, summary);
    return info.id === operation.id && info.permission === operation.permission;
  } };
  await assert.rejects(service.invoke(operation.id, input, { source: manifest.id }), { code: 'CAPABILITY_DENIED' });
  await assert.rejects(service.invoke(operation.id, { text: 42 }, grant), /Invalid text/);
  assert.deepEqual(await service.invoke(operation.id, input, grant), { count: 3 });

  const pending = service.invoke(operation.id, input, grant);
  plugins.setEnabled(manifest.id, false);
  await assert.rejects(pending, { code: 'CAPABILITY_REVOKED' });
  await plugins.idle();
  assert.equal(service.describe(operation.id), undefined);
  assert.deepEqual(service.list(), [{ ...legacy, requires: [] }]);
  assert.equal(await service.invoke(legacy.id, {}, {
    source: legacy.source, authorize: info => info.permission === legacy.permission,
  }), 'still active');

  plugins.setEnabled(manifest.id, true);
  await plugins.idle();
  assert.deepEqual(service.describe(operation.id), { ...operation, requires: [] });
  assert.deepEqual(await service.invoke(operation.id, input, grant), { count: 3 });
});
