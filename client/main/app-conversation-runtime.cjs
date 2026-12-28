'use strict';

const catalog = require('./agent-runtime/runtime-catalog');

function unavailable() {
  throw Object.assign(Error('应用配置的对话底座不可用'), { code: 'APP_RUNTIME_UNAVAILABLE' });
}

// Only trusted desktop preferences choose the runtime. Never inherit a
// composer's last selection, a page-supplied adapter, or a model credential.
function selectRuntime(config, appId, registry) {
  const routes = config?.conversationRuntimes;
  if (routes === undefined) return 'pi';
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) unavailable();
  if (!Object.hasOwn(routes, appId)) return 'pi';
  const id = routes[appId];
  // FreeHand requires a foreground, per-conversation full access grant.
  if (typeof id !== 'string' || id === 'freehand' || !catalog.runtime(id) ||
      registry?.describe(id)?.id !== id) unavailable();
  return id;
}

function authorizedRuntime(request, method) {
  if (request?.method !== method || !request.appId || !request.params)
    throw Error('Application request does not authorize this conversation operation');
  request.assertActive();
  const id = request.adapterId ?? 'pi';
  if (typeof id !== 'string' || id === 'freehand' || !catalog.runtime(id)) unavailable();
  return id;
}

// Rebuild the v1 request from the normalized, pending main-process record.
// The renderer only carries its correlation id and a private session ref.
function openOptions(request) {
  const adapterId = authorizedRuntime(request, 'conversation.open');
  const { title, projectId } = request.params;
  return { adapterId, intent: 'chat', ...(title ? { sessionTitle: title } : {}),
    ...(projectId ? { projectId } : {}) };
}

function sendInput(request, handle) {
  const adapterId = authorizedRuntime(request, 'conversation.send');
  if (!handle || handle.adapterId !== adapterId ||
      require('./pi-session/app-mcp-grant.cjs').nativePluginId(handle) !== request.pluginId)
    throw Error('Application conversation does not belong to this page or runtime');
  const plugin = request.appId.startsWith('plugin:') && request.pluginId;
  return { text: request.params.text, options: { source: 'web-app',
    ...(plugin ? { plugins: [{ pluginId: plugin }] } : {}) } };
}

module.exports = { selectRuntime, openOptions, sendInput };
