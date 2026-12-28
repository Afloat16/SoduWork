'use strict';
const context = require('./plugin-context');
const connectorContext = require('./connector-context.cjs');
const connectorTurn = require('./connector-turn.cjs');
const creation = require('./creation-turn.cjs');
const RESOURCE_BUNDLES = Symbol('trusted-plugin-resource-bundles');

// Resolve after dequeue so temporary authorization belongs only to the executing turn.
function requestedIds(turn) {
  const input = turn || {};
  return [...new Set((Array.isArray(input.pluginIds) ? input.pluginIds :
    (input.plugins || []).map(item => item && item.pluginId))
    .map(value => String(value || '').trim()).filter(Boolean))].slice(0, context.MAX_PLUGINS);
}

function needsPreparation(options, turn, text) {
  // Even a plain-text turn must escape literal protocol delimiters.
  return Boolean(requestedIds(turn).length || turn.skills?.length ||
    [context.START, context.END, connectorContext.START, connectorContext.END].some(marker => text.includes(marker)) ||
    connectorTurn.request(options, turn, text));
}

// Pi checks the selection before it changes session state. Interactive connector
// requests must wait until the turn is active so stop and UI replies reach it.
async function authorize(opts, input, ids, turnContext = {}) {
  let grant = null, connectors = null, cleaned = false, activated = false;
  const cleanup = () => {
    // A connector may complete between an early release and the await in
    // activate(). Its own cleanup is idempotent, even after cancellation.
    const releaseGrant = !cleaned;
    cleaned = true;
    try { connectors?.cleanup(); } finally { if (releaseGrant) grant?.cleanup?.(); }
  };
  const redact = value => {
    const text = connectors?.redact ? connectors.redact(value) : String(value || '');
    return grant?.redact ? grant.redact(text) : text;
  };
  const failure = error => {
    cleanup();
    return { ok: false, failureKind: 'plugin-grant',
      retrySafe: error?.pluginAuthorization?.retrySafe !== false,
      reason: '插件没能在发送前完成授权：' + redact(error?.message || error),
      ...(error?.pluginAuthorization ? { pluginAuthorization: error.pluginAuthorization } : {}) };
  };
  try {
    let resolved = { items: [], resourceBundles: [] };
    // Explicit plugins require strict authorization; ordinary connector fallback must not hide plugin grant failures.
    if (ids.length) {
      if (ids.some(require('../desktop-plugins/dsh-plugins.cjs').isSelection) &&
          (opts.readOnly || input.internal || input.controlled || input.taskId || input.goalMode ||
            input.source === 'automation' || opts.taskRef || opts.intent === 'goal' || opts.appContext)) {
        throw Error('请在允许使用工具的普通对话中使用 DSH 工具');
      }
      if (typeof opts.resolvePlugins !== 'function')
        throw new Error('当前会话没有可用的插件授权解析器，请重新打开会话');
      resolved = await opts.resolvePlugins(ids, input.projectId || '', turnContext);
    }
    grant = resolved && resolved.grant || null;
    const plugins = context.compact(resolved && resolved.items);
    if (plugins.length !== ids.length || ids.some(id => !plugins.some(item => item.pluginId === id)))
      throw new Error('有插件在发送前已失效，请重新选择');
    const authorization = context.authorization(plugins, {
      requestedIds: ids,
      capabilityIds: opts.capabilityIds, readOnly: opts.readOnly,
      mcpServers: grant && grant.servers,
    });
    if (!authorization.ok) {
      const error = new Error(authorization.reason);
      error.pluginAuthorization = authorization;
      throw error;
    }
    async function activate(cancelled = () => false, text = '') {
      if (activated || cleaned) throw Error('本轮插件授权已使用或失效');
      activated = true;
      try {
        const stopped = () => cleaned || cancelled();
        const optional = creation.selected(ids) || resolved.applicationUnavailable ? null : opts;
        if (!stopped()) connectors = await connectorTurn.prepare(optional, stopped, grant?.servers || [],
          { text, turn: input, plugins: resolved.items });
        if (!connectors || stopped()) {
          cleanup();
          return { ok: true, cancelled: true, manualStop: true };
        }
        if (connectors.blocked) {
          cleanup();
          return connectors.blocked;
        }
        return { ok: true, plugins, readRoots: resolved.readRoots || [], resourceBundles: resolved.resourceBundles || [],
          badges: plugins.map(({pluginId, name, version, scopeLabel}) => ({pluginId, name, version, scopeLabel})),
          cleanup, redact, hasSecrets: Boolean(grant?.redact || connectors.hasSecrets),
          augment: (value, extraGuide) => connectors.augment(context.augment(value, plugins,
            [resolved.applicationGuide, grant?.guide].filter(Boolean).join('\n\n'), input.pluginInputs), extraGuide),
        };
      } catch (error) { return failure(error); }
    }
    return { ok: true, cleanup, activate };
  } catch (error) { return failure(error); }
}

async function prepare(options, turn, cancelled = () => false, turnContext = {}, text = '') {
  const input = turn || {}, ids = requestedIds(input);
  const selection = creation.check(ids, input, text) || await authorize(options || {}, input, ids, turnContext);
  const result = selection.ok ? await selection.activate(cancelled, text) : selection;
  // Keep callbacks out of Pi's plain failure receipts. Runner always releases
  // its prepared turn, including a rejection that has already been cleaned up.
  return result.cleanup ? result : { ...result, cleanup() {}, redact: value => String(value || '') };
}
module.exports = { authorize, prepare, requestedIds, needsPreparation, RESOURCE_BUNDLES };
