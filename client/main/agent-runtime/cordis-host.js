'use strict';

const { RuntimeContractError } = require('./contract');
const { AgentRuntimeRegistry } = require('./registry');

// Cordis assembles desktop adapters. The registry owns the session contract.
function createCordisRuntimePlugin(registry) {
  if (!(registry instanceof AgentRuntimeRegistry)) {
    throw new RuntimeContractError('INVALID_RUNTIME_REGISTRY',
      'Cordis runtime plugin needs an AgentRuntimeRegistry');
  }
  return {
    name: 'soduwork-agent-runtime',
    provide: ['soduWorkAgentRuntime'],
    apply(ctx) {
      if (typeof ctx.provide === 'function') {
        ctx.provide('soduWorkAgentRuntime');
        ctx.set('soduWorkAgentRuntime', registry);
        return;
      }
      const previous = ctx.soduWorkAgentRuntime;
      if (previous && previous !== registry) {
        throw new RuntimeContractError('RUNTIME_SERVICE_CONFLICT',
          'Cordis context already has a different SoduWork runtime service');
      }
      ctx.soduWorkAgentRuntime = registry;
      return () => {
        if (ctx.soduWorkAgentRuntime !== registry) return;
        if (previous === undefined) delete ctx.soduWorkAgentRuntime;
        else ctx.soduWorkAgentRuntime = previous;
      };
    },
  };
}

function createCordisHost(registry, parent, ownsContext = !parent) {
  const context = parent || new (require('@cordisjs/core').Context)();
  if (context.soduWorkAgentRuntime) throw new RuntimeContractError('RUNTIME_SERVICE_CONFLICT',
    'Cordis context already has a SoduWork runtime service');
  const service = context.plugin(createCordisRuntimePlugin(registry));
  const adapters = new Set();
  let disposed = false;
  return {
    context, registry,
    register(adapter, configure) {
      if (disposed) throw new RuntimeContractError('RUNTIME_DISPOSED', 'Runtime host is closed');
      let unregister, failure;
      const scope = context.plugin({
        name: 'soduwork-adapter-' + adapter.id,
        inject: ['soduWorkAgentRuntime'],
        apply(ctx) {
          try {
            unregister = ctx.soduWorkAgentRuntime.register(adapter);
            ctx.on('dispose', unregister);
            configure?.(ctx, adapter);
          } catch (error) { failure = error; }
        },
      });
      if (!unregister || failure) {
        scope.dispose();
        throw failure || new RuntimeContractError('ADAPTER_UNAVAILABLE', 'Adapter registration did not complete');
      }
      adapters.add(scope);
      return () => {
        // A live session retains its adapter and plugin scope until it closes.
        if (!unregister()) return false;
        adapters.delete(scope);
        scope.dispose();
        return true;
      };
    },
    async dispose() {
      if (disposed) return false;
      disposed = true;
      await registry.dispose();
      for (const scope of adapters) scope.dispose();
      adapters.clear();
      if (ownsContext && typeof context.stop === 'function') await context.stop();
      else await service.dispose();
      return true;
    },
  };
}

async function startCordisHost(options) {
  const opts = options || {};
  const registry = opts.registry || new AgentRuntimeRegistry();
  const loadCordis = opts.loadCordis || (() => import('@cordisjs/core'));
  let cordis;
  try {
    cordis = await loadCordis();
  } catch (error) {
    throw new RuntimeContractError('CORDIS_UNAVAILABLE',
      'Cordis runtime is not installed or could not be loaded', {
        cause: String((error && error.message) || error),
      });
  }
  if (!cordis || typeof cordis.Context !== 'function') {
    throw new RuntimeContractError('CORDIS_INVALID', 'Cordis module does not export Context');
  }
  return createCordisHost(registry, new cordis.Context(), true);
}

module.exports = { createCordisRuntimePlugin, createCordisHost, startCordisHost };
