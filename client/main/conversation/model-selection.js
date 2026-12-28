'use strict';

const contextWindow = require('./context-window');
const thinkingCapabilities = require('./thinking-capabilities');
const { replaceFileSync } = require('../verified-file-replace.cjs');
const localPrivacy = require('../pi-session/local-model-runtime-privacy.cjs');
const { DEFAULT_OUTPUT_TOKENS } = require('../model-capability-contract.cjs');

function canonicalName(name, model) {
  if (model?.localOnly) {
    const reference = localPrivacy.reference(model);
    if (model.modality === 'image' && require('../../core/model-choice').imageChoice(name)?.name === reference) return name;
    return reference;
  }
  if (!String(name || '').startsWith('local:') || localPrivacy.OPAQUE_REFERENCE.test(name)) return name;
  const canonical = require('../local-model-store.cjs').canonicalReference(name, { rememberMissing: true });
  if (!canonical) throw new Error('Local model reference is unavailable');
  return canonical;
}

// Some older Hubs return a default row on lookup failure. A wire id and a
// picker alias may differ, but either must identify the requested model.
function matchesRestoredModel(name, providerId, model) {
  if (!name) return true;
  if (typeof model?.id !== 'string' || !model.id.trim()) return false;
  const image = require('../../core/model-choice').imageChoice(name);
  const expected = image?.name || name;
  if (model.localOnly) return expected.startsWith('local:') &&
    (!localPrivacy.OPAQUE_REFERENCE.test(expected) || expected === (model.modelRef || model.id));
  if (image) return model.id === image.name && model.providerId === image.providerId;
  const provider = model.quotaProvider || model.providerId;
  return (model.id === name || model.selectionName === name) && (!providerId || provider === providerId);
}

function publicModel(model) {
  const m = model || {};
  const resolved = contextWindow.resolveContextWindow(m);
  return { id: String(m.id || ''), label: String(m.label || m.name || m.id || '默认模型'),
    ...(!m.localOnly && (m.quotaProvider || m.providerId) ? { providerId: m.quotaProvider || m.providerId } : {}),
    ...(!m.localOnly && m.selectionName ? { selectionName: m.selectionName } : {}),
    ...(m.localOnly === true ? { localOnly: true } : {}),
    ...(m.vendorAccount && m.unavailable ? { unavailable: true } : {}),
    ...(m.missing === true ? { unavailable: true, missing: true } : {}),
    ...(m.historicalLocal === true ? { historicalLocal: true, unavailable: true,
      label: '原本地模型已删除或不可用' } : {}),
    ...(m.modality ? { modality: m.modality } : {}),
    ...(m.quotaVersion === 2 && ['personal', 'platform'].includes(m.quotaScope)
      ? { quotaVersion: 2, quotaScope: m.quotaScope } : {}),
    contextWindow: m.modality === 'image' ? 0 : resolved.contextWindow,
    contextWindowKnown: m.modality === 'image' ? false : resolved.contextWindowKnown,
    ...(m.modality === 'image' ? {} : {
      contextWindowEstimated: resolved.contextWindowEstimated,
      contextWindowSource: resolved.contextWindowSource,
    }) };
}

// A choice belongs to future submissions, never to the currently streaming turn.
// Queue only public model/provider identifiers. Credentials are resolved at the turn boundary.
function create({ name = '', model, providerId = '', resolve, apply, captureThinkingLevel, persist = () => {}, changed = () => {}, generation = () => 0 }) {
  name = canonicalName(name, model);
  // Missing credentials, locked storage and unsupported capabilities can also
  // yield a historical placeholder. Only the local definition proves removal.
  if (model?.historicalLocal && require('../local-model-store.cjs').historyModel(name)?.missing === true)
    model = { ...model, missing: true };
  // Older Hubs support name-only account admission. Only infer a pinned route
  // from the versioned reply that can also verify it at the next turn.
  const resolvedProvider = row => row?.quotaVersion === 2 ? row.quotaProvider || '' : '';
  let selected = name, active = name, selectedModel = model, activeModel = model,
    selectedProvider = String(providerId || '').trim(), activeProvider = selectedProvider || resolvedProvider(model);
  let selecting = false;
  let appliedGeneration = generation();
  // Two catalog rows can share a name while pointing at different provider
  // credentials. A switch between them keeps the name unchanged, so the stored
  // provider ids must be compared too before a turn reuses the applied runtime.
  const effectiveName = (name, row) => name || (resolvedProvider(row) ? row.selectionName || row.id : '');
  const selectedName = () => effectiveName(selected, selectedModel);
  const selectedRoute = () => selectedProvider || resolvedProvider(selectedModel);
  const matchesSelection = (name, provider) => (name === selected || name === selectedName()) && provider === selectedRoute();
  const providerFor = name => name === selected || name === selectedName() ? selectedRoute() : '';
  const needsApply = (name = selectedName(), provider = providerFor(name)) =>
    (name === selected ? selectedName() : name) !== effectiveName(active, activeModel) ||
    provider !== activeProvider || generation() !== appliedGeneration || activeModel?.unavailable === true ||
    (matchesSelection(name, provider) && (selectedModel?.runtimeRevision || selectedModel?.configRevision) !==
      (activeModel?.runtimeRevision || activeModel?.configRevision));
  return {
    capture: () => selected,
    captureTurn(options) {
      const override = options?.taskId && !options.controlled && typeof options.modelName === 'string';
      const modelName = override ? options.modelName : selectedName();
      const modelProviderId = override && typeof options.modelProviderId === 'string'
        ? options.modelProviderId : providerFor(modelName);
      return { modelName, modelProviderId, ...(captureThinkingLevel ? {
        thinkingLevel: matchesSelection(modelName, modelProviderId) ? captureThinkingLevel() : undefined,
      } : {}) };
    },
    needsApply,
    view: () => ({ name: selected, providerId: selectedProvider, activeName: active, model: publicModel(selectedModel),
      activeModel: publicModel(activeModel), pending: needsApply() }),
    async select(name, providerId) {
      if (typeof name !== 'string' || name.length > require('../../core/model-choice').nameLimit(name) || /[\r\n\0]/.test(name))
        return { ok: false, reason: '模型名称无效' };
      name = name.trim();
      if (selecting) return { ok: false, reason: '正在更新模型，请稍候' };
      selecting = true;
      try {
        // Callers that omit the provider id keep the stored provider choice;
        // an empty string switches back to the default provider row.
        const pickedProvider = providerId === undefined ? selectedProvider : String(providerId || '').trim();
        const resolved = await resolve(name, pickedProvider);
        if (!resolved || !resolved.ok || !resolved.model) return { ok: false,
          reason: require('../../core/token-quota').detail(resolved)
            ? '当前 AI 使用额度暂不可用，请查看额度详情' : '该模型当前不可用，请刷新模型列表后重试',
          ...require('../../core/token-quota').fields(resolved) };
        name = canonicalName(name || resolved.model.id || '', resolved.model);
        await persist(name, pickedProvider, resolved.model);
        selected = name; selectedModel = resolved.model; selectedProvider = pickedProvider; changed();
        return { ok: true, selection: this.view() };
      } catch (_) { return { ok: false, reason: '模型设置未保存，请重试；当前模型未改变' }; }
      finally { selecting = false; }
    },
    async applyForTurn(name = selectedName(), provider = providerFor(name)) {
      if (!needsApply(name, provider)) return;
      const applyingGeneration = generation();
      const resolved = await resolve(name, provider);
      if (!resolved || !resolved.ok || !resolved.model) throw Object.assign(
        new Error(require('../../core/token-quota').detail(resolved)
          ? '当前 AI 使用额度暂不可用，请查看额度详情' : '本轮所选模型不可用，队列已暂停，请调整模型后重试'),
        require('../../core/token-quota').fields(resolved));
      try { await apply(resolved.model, name); }
      catch (_) { throw new Error('模型未能切换，队列已暂停，原会话与历史已保留'); }
      active = canonicalName(name, resolved.model); activeModel = resolved.model;
      activeProvider = provider || resolvedProvider(resolved.model);
      appliedGeneration = applyingGeneration;
      if (matchesSelection(name, provider)) selectedModel = resolved.model;
      changed();
    },
  };
}

// Stores credential-free future choices independently of Runner logs or task bindings.
function preference(app, ref) {
  const fs = require('fs'), path = require('path'), crypto = require('crypto');
  const root = app && typeof app.getPath === 'function' ? app.getPath('userData') : '';
  const file = root && path.join(root, 'conversation-models', crypto.createHash('sha256').update(ref).digest('hex') + '.json');
  const readSelection = () => {
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) { return {}; }
    return { ...(typeof value.name === 'string' ? { name: canonicalName(value.name) } : {}),
      ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}),
      ...(typeof value.providerId === 'string' ? { providerId: value.providerId } : {}) };
  };
  return {
    read() { return readSelection().name; },
    readSelection,
    write(name, reasoningEffort = readSelection().reasoningEffort, providerId = readSelection().providerId) {
      if (!file) return;
      name = canonicalName(name);
      // Reopening a conversation must not rewrite an unchanged saved choice.
      // A transient destination lock may block new choices, but not restoration.
      const current = readSelection();
      if (current.name === name && current.reasoningEffort === reasoningEffort &&
        current.providerId === providerId) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + crypto.randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify({ name,
          ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
          ...(typeof providerId === 'string' && providerId ? { providerId } : {}) }), { mode: 0o600, flag: 'wx' });
        replaceFileSync(tmp, file);
      } catch (cause) {
        const error = new Error('会话模型设置未能保存，请检查本机存储后重试；当前 Agent 和对话已保留', { cause });
        error.code = cause.code;
        throw error;
      } finally { try { fs.unlinkSync(tmp); } catch (_) { /* renamed or failed staging */ } }
    },
  };
}

// Runner writes the full provider/effort choice here even for sessions that
// predate runtime segments. A different archived model cannot inherit its route.
function savedRunnerChoice(app, nativeId, active) {
  const saved = preference(app, nativeId).readSelection();
  const name = active?.modelName ?? saved.name;
  return { name, providerId: active?.modelProviderId ?? (name === saved.name ? saved.providerId : undefined),
    reasoningEffort: active?.reasoningEffort ?? (name === saved.name ? saved.reasoningEffort : undefined) };
}

function piProvider(next) {
  require('../model-capability-contract.cjs').assertRequired(next, ['streaming']);
  const thinking = thinkingCapabilities.profile(next);
  const localNoAuth = next?.localOnly === true && !String(next?.key || '').trim();
  const compat = {
    supportsDeveloperRole: false,
    ...require('../model-capability-contract.cjs').piCompatibility(next),
    supportsReasoningEffort: thinking.supportsReasoningEffort,
    ...(thinking.format ? { thinkingFormat: thinking.format } : {}),
  };
  return { name: 'SoduWork \u6a21\u578b\u670d\u52a1', baseUrl: next.baseUrl, api: 'openai-completions',
    // Pi's OpenAI transport requires a non-empty credential marker before it
    // creates a client. Session setup removes this marker from the wire request
    // after the model has been resolved.
    apiKey: localNoAuth ? 'soduwork-local-no-key' : next.key,
    compat, models: [{ id: next.localOnly ? localPrivacy.reference(next) : next.id,
      name: next.localOnly ? localPrivacy.LOCAL_LABEL : next.label || next.id,
      input: next.input || ['text'], reasoning: thinking.reasoning,
      ...(thinking.reasoning && thinking.thinkingLevelMap ? { thinkingLevelMap: thinking.thinkingLevelMap } : {}),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...contextWindow.resolveContextWindow(next), maxTokens: outputLimit(next),
      imageRouting: next.imageRouting || 'vision-fallback', compat }] };
}
function outputLimit(model) {
  const value = Number(model?.maxOutputTokens);
  const limit = Number.isInteger(value) && value >= 1024 && value <= 262144 ? value : DEFAULT_OUTPUT_TOKENS;
  const context = Number(model?.contextWindow);
  return Number.isInteger(context) && context >= 1024 ? Math.min(limit, context) : limit;
}
module.exports = { create, publicModel, matchesRestoredModel, preference, savedRunnerChoice, piProvider, outputLimit, DEFAULT_OUTPUT_TOKENS };
