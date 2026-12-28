'use strict';

const { METHOD_CAPABILITY } = require('../soduwork-app-bridge-contract.cjs');
const invokeFromPreview = Symbol('verified application view');
const unavailable = () => ({ ok: false, code: 'APP_BRIDGE_UNAVAILABLE', reason: '即用能力桥接器暂不可用' });
const denied = () => ({ ok: false, code: 'APP_CAPABILITY_DENIED', reason: '应用未获准使用此能力' });

// Resolve on each call. A disabled bridge, including one waiting on its
// service, must never route through a previously captured dispatcher.
async function invoke(context, request, found, assertCurrent) {
  const bridge = context?.get('soduWorkAppBridge');
  if (!bridge?.[invokeFromPreview]) return unavailable();
  try {
    return await bridge[invokeFromPreview](request, found, assertCurrent);
  } catch (error) {
    if (error?.code === 'APP_RUNTIME_UNAVAILABLE') return { ok: false, code: error.code, reason: error.message };
    if (error?.code === 'CAPABILITY_BUSY') return { ok: false, code: 'APP_BUSY', reason: '应用请求过多，请稍后重试' };
    if (error?.code === 'CAPABILITY_DENIED') return denied();
    if (error?.code === 'CAPABILITY_REVOKED' || error?.code === 'CAPABILITY_UNAVAILABLE') {
      // The host may already have accepted a write. Never replay it here.
      return { ...unavailable(), uncertain: true };
    }
    throw error;
  }
}

function register(plugins, dispatch) {
  plugins.register(require('./jiyong-bridge.plugin.json'), (ctx, config, lifetime) => {
    const service = ctx.get('soduWorkCapabilities');
    // A matching method, source and permission alone do not identify an app.
    // Keep native objects out of the public capability payload and bind them
    // only to this activation's own, single-use invocation scopes.
    const views = new WeakMap();
    for (const [method, permission] of Object.entries(METHOD_CAPABILITY)) {
      const id = 'app.' + method;
      const unregister = service.register({ id, source: 'jiyong', permission }, (request, scope, signal) => {
        const view = views.get(scope);
        if (!view || view.request !== request || request.method !== method) return denied();
        views.delete(scope);
        if (lifetime.aborted || signal.aborted) return unavailable();
        if (method === 'conversation.open' || method === 'conversation.send') {
          request.adapterId = require('../app-conversation-runtime.cjs').selectRuntime(
            config, view.found.item.appBridge.appId, ctx.get('soduWorkAgentRuntime'));
        }
        return dispatch(view.found, request, permission, view.assertCurrent, signal);
      });
      ctx.on('dispose', unregister);
    }
    ctx.set('soduWorkAppBridge', {
      [invokeFromPreview](request, found, assertCurrent) {
        if (lifetime.aborted || !Object.hasOwn(METHOD_CAPABILITY, request.method)) return unavailable();
        const method = request.method;
        const id = 'app.' + method;
        const scope = Object.freeze({
          source: 'jiyong',
          authorize(entry) {
            if (lifetime.aborted) throw Object.assign(Error('Bridge revoked'), { code: 'CAPABILITY_REVOKED' });
            if (entry.id !== id || entry.permission !== METHOD_CAPABILITY[method] ||
                request.method !== method) return false;
            assertCurrent();
            return true;
          },
        });
        views.set(scope, { request, found, assertCurrent });
        return service.invoke(id, request, scope);
      },
    });
  });
}

module.exports = { register, invoke };
