'use strict';
const context = require('./connector-context.cjs');
const unavailable = '本轮额外会话连接器暂时无法确认。正常处理不需要连接器的请求；需要外部数据时如实说明暂不可用，不声称已查询或成功执行。显式插件已有的授权保持独立。';

// Bind the owner at open. Handle, skill policy and current identity stay live
// across queued submissions, account changes and adapter switches.
function resolver({ app, identity, identityOf, ref, getHandle, isActive, openingConnection, publish, allowed, selectedSkills }) {
  return require('../conversation-connectors.cjs').resolver({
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
}

async function prepare(options, cancelled = () => false, excludeServers = [], { text = '', turn = {}, plugins = [] } = {}) {
  if (typeof options?.resolveConnectors !== 'function') return { cleanup() {}, redact: value => String(value || ''),
    augment: (value, extraGuide) => extraGuide ? context.augment(value, extraGuide) : value };
  let grant = null, cleaned = false;
  const cleanup = () => { if (!cleaned) { cleaned = true; try { grant?.cleanup?.(); } catch (_) {} } };
  const redact = value => grant?.redact ? grant.redact(String(value || '')) : String(value || '');
  try {
    // Task envelopes and internal continuations can contain unrelated labels
    // from requirements, attachments or prior turns.
    const original = turn.inputPreparation?.userText;
    grant = await options.resolveConnectors({
      readOnly: Boolean(options.readOnly || options.accessPolicy?.mode === 'readonly'),
      cancelled, excludeServers,
      ...(turn.interactiveConnectors && !plugins.length && !turn.internal && !turn.taskId &&
          !turn.controlled && !turn.goalMode && !options.taskRef && options.intent !== 'goal' && turn.source !== 'automation'
        ? (turn.submissionId ? { submissionId: turn.submissionId } : { protectConnectors: true }) : {}),
      text: typeof original === 'string' ? original : turn.taskId || turn.internal ? '' : text,
      excludePlatforms: (plugins || []).flatMap(item => require('../../core/plugin-platforms').forItem(item)),
    });
    if (cancelled()) { cleanup(); return { cleanup, redact, augment: value => value }; }
    if (grant?.cancelled) return { cleanup, redact, blocked: {
      ok: true, cancelled: true, manualStop: true, notSent: true, reason: '连接已暂停，原消息尚未发出。',
    } };
    if (grant?.conflict === true) return { cleanup, redact, blocked: {
      ok: false, failureKind: 'plugin-grant', retrySafe: true,
      reason: '无法确认所选连接与插件的固定绑定一致。请确认连接名称和标签，或取消选择该插件后重试。',
    } };
    return { cleanup, redact, hasSecrets: Boolean((grant?.servers?.length || grant?.platformLease) && grant?.redact),
      augment: (value, extraGuide) => context.augment(value, [grant?.guide ?? unavailable, extraGuide].filter(Boolean).join('\n\n')) };
  } catch (_) {
    cleanup();
    return { cleanup, redact,
      augment: (value, extraGuide) => context.augment(value, [unavailable, extraGuide].filter(Boolean).join('\n\n')) };
  }
}
module.exports = { resolver, prepare };
