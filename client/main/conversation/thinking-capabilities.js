'use strict';

/*
 * SoduWork's proxy intentionally keeps the provider details out of the renderer.
 * A few providers still need a small hint so Pi can translate its neutral
 * thinking level into the OpenAI-compatible request shape. Prefer an explicit
 * server value when one is available, then use conservative model-name hints
 * for the reasoning families that are stable across the supported gateways.
 */
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const GLM_LEVEL_MAP = { off: null, minimal: null, low: 'low', medium: null,
  high: 'high', xhigh: null, max: 'max' };
const MINIMAX_LEVEL_MAP = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

function text(value) { return String(value == null ? '' : value).trim().toLowerCase(); }

function mandatoryThinking(value) {
  // Match a wire identity, never a display label or an arbitrary provider name.
  return /(?:^|\/)glm[-_]?5[._]3(?:[-_]?flash)?$/.test(text(value?.wireModelId || value?.id || value?.model || value?.name));
}

function conflict(value) {
  if (!mandatoryThinking(value)) return '';
  if (text(value?.thinkingMode) === 'none' || value?.reasoning === false) {
    return 'GLM-5.3 系列不支持关闭思考，请将模型思考模式设为始终开启并选择有效强度';
  }
  if (value?.thinkingLevelMap && Object.values(value.thinkingLevelMap)
    .some(mapped => mapped !== null && !['low', 'high', 'max'].includes(mapped))) {
    return 'GLM-5.3 系列仅支持 low、high、max 思考强度，请检查模型的思考级别映射';
  }
  const levels = { ...GLM_LEVEL_MAP, ...value?.thinkingLevelMap };
  if (!LEVELS.some(level => level !== 'off' && ['low', 'high', 'max'].includes(levels[level]))) {
    return 'GLM-5.3 系列至少需要一个可用思考强度，请检查模型的思考级别映射';
  }
  return '';
}

function profile(model) {
  const value = model && typeof model === 'object' ? model : {};
  const id = text(value.wireModelId || value.id || value.model || value.name);
  const provider = text(value.provider || value.providerName || value.providerId);
  const key = id + ' ' + provider;
  const explicit = typeof value.reasoning === 'boolean' ? value.reasoning : null;
  const mode = text(value.thinkingMode);
  const explicitEffort = typeof value.supportsReasoningEffort === 'boolean'
    ? value.supportsReasoningEffort : null;
  // `fetchModel()` stores the normalized profile on the model as `format`,
  // while catalog responses use `thinkingFormat`. Preserve the normalized
  // value when the profile is passed through a second time (for example when
  // writing Pi's models.json or registering a provider for a turn).
  let format = text(value.thinkingFormat || value.reasoningFormat || value.format);
  // MiniMax Chat Completions defaults to max when effort is omitted. Match
  // the transport identity before Pi replaces it with a private reference.
  const adaptive = /(?:^|\/)minimax-(?:m4(?:-highspeed)?|m3\.1-flash)$/.test(id) &&
    explicit !== false && explicitEffort !== false && mode !== 'none' &&
    (!format || format === 'openai' || format === 'openrouter');
  if (adaptive && !format) format = 'openai';
  let hinted = Boolean(format);
  if (!format && /deepseek/.test(key)) { format = 'deepseek'; hinted = true; }
  else if (!format && /(?:glm|zhipu|zai)/.test(key)) { format = 'zai'; hinted = true; }
  else if (!format && /(?:qwen|qwq)/.test(key)) { format = 'qwen'; hinted = true; }
  else if (!format && /(?:think|thinking|reason|reasoner|r1\b|o1\b|o3\b|o4\b|gpt-5)/.test(key)) {
    format = 'openai'; hinted = true;
  }
  const mandatory = mandatoryThinking(value);
  const reasoning = mode === 'none' || mandatory && explicit === false ? false
    : (mode === 'always' || mode === 'controllable' ? true
      : (explicit === null ? hinted : explicit));
  if (!reasoning) return { reasoning: false, levels: ['off'], format: '', supportsReasoningEffort: false };
  const thinkingLevelMap = value.thinkingLevelMap && typeof value.thinkingLevelMap === 'object'
    ? Object.fromEntries(Object.entries(value.thinkingLevelMap)
      .filter(([level, mapped]) => LEVELS.includes(level) && (mapped === null || typeof mapped === 'string')))
    : {};
  if (mandatory) {
    // GLM 5.3 standard endpoints reject disabled/minimal/medium. Pi clamps a
    // requested off level to low without pretending that thinking is disabled.
    Object.assign(thinkingLevelMap, { ...GLM_LEVEL_MAP, ...thinkingLevelMap, off: null });
  }
  if (adaptive) {
    // Pi clamps a saved off/minimal choice to the first available effort.
    // Preserve gateway-specific aliases and disabled higher levels.
    Object.assign(thinkingLevelMap, { ...MINIMAX_LEVEL_MAP, ...thinkingLevelMap, off: null, minimal: null });
  }
  // Some OpenAI-compatible gateways always emit hidden reasoning and reject
  // every attempt to disable it. Marking `off` as null makes Pi clamp the
  // session to the lowest available thinking level and keeps the UI honest.
  if ((value.thinkingAlwaysOn === true || mode === 'always') &&
      !Object.prototype.hasOwnProperty.call(thinkingLevelMap, 'off')) {
    thinkingLevelMap.off = null;
  }
  const result = {
    reasoning: true,
    levels: LEVELS.slice(),
    format: format || 'openai',
    supportsReasoningEffort: explicitEffort === null ? format !== 'qwen' : explicitEffort,
  };
  if (Object.keys(thinkingLevelMap).length) result.thinkingLevelMap = thinkingLevelMap;
  return result;
}


// Preview a future selection without changing the SDK session running the active turn.
function choice(model, requested, api) {
  const config = profile(model);
  const supported = config.reasoning && model?.modality !== 'image';
  const available = supported ? api.getSupportedThinkingLevels(config) : ['off'];
  let level = supported ? api.clampThinkingLevel(config, requested) : 'off';
  const adjustable = supported && config.supportsReasoningEffort;
  let levels = available;
  if (supported && !adjustable) {
    const on = available.includes('medium') ? 'medium' : available.find(value => value !== 'off');
    levels = available.filter(value => value === 'off' || value === on);
    if (level !== 'off') level = on || 'off';
  }
  return { supported, adjustable, level, levels, canDisable: supported && levels.includes('off'), enabled: level !== 'off' };
}

function view(session) {
  const supported = typeof session.supportsThinking === 'function' && session.supportsThinking();
  const level = String(session.thinkingLevel || 'off');
  const levels = supported && typeof session.getAvailableThinkingLevels === 'function'
    ? session.getAvailableThinkingLevels().map(String).filter(Boolean) : ['off'];
  const available = levels.length ? levels : ['off'];
  const canDisable = available.includes('off');
  return { supported: Boolean(supported), enabled: Boolean(supported && level !== 'off'),
    canDisable: Boolean(supported && canDisable), level: supported ? level : 'off', levels: available };
}

function set(session, enabled) {
  const thinking = view(session);
  if (!thinking.supported) return { ok: false, reason: '\u5f53\u524d\u6a21\u578b\u4e0d\u652f\u6301\u53ef\u63a7\u7684\u601d\u8003\u6a21\u5f0f', thinking };
  if (!thinking.canDisable && !enabled) {
    return { ok: false, reason: '\u5f53\u524d\u6a21\u578b\u59cb\u7ec8\u4f1a\u6267\u884c\u601d\u8003\uff0c\u4e0d\u652f\u6301\u5173\u95ed', thinking };
  }
  const next = Boolean(enabled) ? thinking.levels.find(level => level === 'medium') || thinking.levels.find(level => level !== 'off') || 'medium' : 'off';
  return setLevel(session, next);
}

function setLevel(session, level) {
  const thinking = view(session);
  if (!thinking.supported || !thinking.levels.includes(level))
    return { ok: false, reason: '当前模型不支持此思考强度', thinking };
  try { session.setThinkingLevel(level); }
  catch (_) { return { ok: false, reason: '思考强度更新失败，请重试', thinking: view(session) }; }
  return { ok: true, thinking: view(session) };
}

module.exports = { LEVELS, profile, view, choice, set, setLevel, conflict };
