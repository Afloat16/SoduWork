'use strict';
const intent = require('../conversation/connector-intent.cjs');
const context = require('./connector-context.cjs');
const unavailable = '本轮额外会话连接器暂时无法确认。正常处理不需要连接器的请求；需要外部数据时如实说明暂不可用，不声称已查询或成功执行。显式插件已有的授权保持独立。';

// Bind the owner at open. Handle, skill policy and current identity stay live
// across queued submissions, account changes and adapter switches.
function resolver({ app, identity, identityOf, ref, getHandle, isActive, openingConnection, publish, allowed, selectedSkills }) {
  const resolve = require('../conversation-connectors.cjs').resolver({
    app, identity, identityOf, ref, allowed, explicitlySelected: selectedSkills.includes('mcp-tools'),
    sessionId: () => getHandle()?.sessionId,
    activeHandle: () => {
      const handle = getHandle();
      return handle && isActive(handle) ? handle : null;
    },
    interact: require('../conversation/connector-checkpoint.cjs').create({
      app, openingConnection, identityOf, getHandle, publish,
    }),
  });
  return async (turn = {}) => {
    // A queued chat may have become a task or goal since IPC admission.
    // Fixed plugin grants still require their independent conflict check.
    if (turn.submissionId || turn.protectConnectors) {
      const handle = getHandle();
      if (!handle || handle.taskRef || handle.taskIds?.length || handle.appPluginId || handle.goalView?.()?.mode === 'goal')
        return { guide: '', servers: [] };
    }
    return resolve(turn);
  };
}

// Resolve the actual host after queue edits and plugin inheritance. A fixed
// binding only checks for conflicts and cannot become an interactive grant.
function request(options, turn, text, plugins = [], excludeServers = []) {
  if (!options) return;
  const original = turn.inputPreparation?.userText;
  const fallback = turn.taskId || turn.internal ? '' : text;
  const userText = typeof original === 'string' ? original : fallback;
  if (plugins.length) {
    const excludePlatforms = plugins.flatMap(item => require('../../core/plugin-platforms').forItem(item));
    const target = { text: userText, excludePlatforms, excludeServers };
    if (intent.hasBinding(target) && (typeof options.resolveConnectors === 'function' || intent.requiresBindingCheck(target)))
      return target;
    return;
  }
  if (typeof options.resolveConnectors !== 'function' || turn.interactiveConnectors !== true ||
      turn.internal || turn.taskId || turn.controlled || turn.goalMode || options.taskRef ||
      options.intent === 'goal' || options.appContext || turn.source === 'automation') return;
  // A selected skill is a dependency, never proof of a trusted desktop.
  if (turn.skills?.length) {
    if (!Array.isArray(turn.skills) || !turn.skills.includes('mcp-tools')) return;
  } else if (!intent.requested(userText)) return;
  const target = { text: userText, excludePlatforms: [], excludeServers };
  return turn.submissionId ? { ...target, submissionId: turn.submissionId } : { ...target, protectConnectors: true };
}

async function prepare(options, cancelled = () => false, excludeServers = [], { text = '', turn = {}, plugins = [] } = {}) {
  const target = request(options, turn, text, plugins, excludeServers);
  if (!target) return { cleanup() {}, redact: value => String(value || ''), augment: context.augment };
  let grant = null, cleaned = false;
  const cleanup = () => { if (!cleaned) { cleaned = true; try { grant?.cleanup?.(); } catch (_) {} } };
  const redact = value => grant?.redact ? grant.redact(String(value || '')) : String(value || '');
  try {
    grant = await options.resolveConnectors?.({
      readOnly: Boolean(options.readOnly || options.accessPolicy?.mode === 'readonly'),
      cancelled, ...target,
    });
  } catch (_) {
    // Optional lookup failures must never leak diagnostics or authorize a
    // conflicting target when a plugin owns a fixed binding.
    grant = null;
  }
  if (cancelled()) { cleanup(); return { cleanup, redact, augment: value => value }; }
  if (grant?.cancelled) return { cleanup, redact, blocked: {
    ok: true, cancelled: true, manualStop: true, notSent: true, reason: '连接已暂停，原消息尚未发出。',
  } };
  if (grant?.conflict === true || (intent.requiresBindingCheck(target) && grant?.conflict !== false)) return { cleanup, redact, blocked: {
    ok: false, failureKind: 'plugin-grant', retrySafe: true,
    reason: '无法确认所选连接与插件的固定绑定一致。请确认连接名称和标签，或取消选择该插件后重试。',
  } };
  return { cleanup, redact, hasSecrets: Boolean((grant?.servers?.length || grant?.platformLease) && grant?.redact),
    augment: (value, extraGuide) => context.augment(value, [grant?.guide ?? unavailable, extraGuide].filter(Boolean).join('\n\n')) };
}
module.exports = { resolver, prepare, request };
