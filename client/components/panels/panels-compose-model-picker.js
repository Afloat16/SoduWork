(function (global) {
  'use strict';

  const tx = value => (global.SoduWorkI18n && typeof global.SoduWorkI18n.translateText === 'function'
    ? global.SoduWorkI18n.translateText(value) : value) || value;

  const EFFORT_LABELS = Object.freeze({
    off: '关闭', minimal: '极简', low: '低', medium: '中', high: '高',
    xhigh: '极高', max: '最高', ultra: '超高',
  });
  const states = new Map();
  let enterpriseModels = [];
  let enterpriseDefaultErrors = {};
  let managedCatalogUnavailable = false;
  let localCatalogUnavailable = false, vendorCatalogUnavailable = false;
  let managedLoadState = 'idle';
  let managedAuthorizationLost = false;
  let managedHttpStatus = 0;
  let loadPromise = null;
  let loadChanged, signalLoadChange;
  let imageModels = [];
  let nativeModels = [], nativeCatalogAvailable = false, nativeDefaultAvailable = false;
  let nativeReason = '', nativeRetryable = false, updateTimer;
  let nativeLoading = false;
  let activeRuntime = '';
  let activeScope = '';
  let activeOwner = '';
  let loading = null;
  let enterpriseLoaded = false;
  let discovery = 'checking';
  let nativeLoaded = '';
  let loadSeq = 0;
  let options = {};
  let offModels = null;
  let searchQuery = '';
  let nativeView = 'effort';
  let preparedCatalog = null;
  let cancelReplacement = null;

  function runtime() {
    const id = global.ComposeRuntime ? ComposeRuntime.value() : 'pi';
    const rows = global.ComposeRuntime ? ComposeRuntime.catalog() : [];
    return rows.find((row) => row.id === id) ||
      { id, displayName: id === 'codex' ? 'Codex' : 'Agent', modelMode: 'managed' };
  }
  const cloud = () => global.ComposeRuntime?.location?.() === 'cloud';
  const deviceLocal = model => model?.localOnly === true || String(model?.name || '').startsWith('local:');
  const localChoice = name => deviceLocal({ name }) ||
    Boolean(global.SoduWorkModelChoice?.imageChoice(name)?.name.startsWith('local:'));
  const usable = model => typeof model?.name === 'string' && Boolean(model.name.trim()) &&
    model.available !== false && model.unavailable !== true &&
    !/^(?:unavailable:|local:unavailable$)/.test(String(model.name || '')) && (!deviceLocal(model) || !cloud());

  const vendorRef = name => global.SoduWorkModelChoice?.parseVendorModelRef?.(name);
  const directoryMode = row => row.modelMode === 'managed' || !cloud() && row.vendorModels === true;
  // A managed provider defines the model protocol, not support for effort levels.
  const sharedEffort = row => !cloud() && (row.vendorModels === true || (Array.isArray(row.managedReasoning) && row.managedReasoning.length > 0) ||
    row.id === 'pi' && Boolean(piEffortLevels(pickedModel(state(row.id))).length));

  function sourceLabel(row, item, remote) {
    if (deviceLocal(item)) return tx('本机添加的模型');
    if (item.own === true) return tx('账号添加的模型');
    return row.vendorModels && !remote && item.modelSource !== 'vendor' ? 'SoduWork' : '';
  }

  // Keep the searchable description independent of the compact visible label.
  function modelPresentation(row, item, remote, image = false) {
    const source = sourceLabel(row, item, remote);
    const short = deviceLocal(item) ? tx('本机') : item.own === true ? tx('账号') : source;
    const provider = item.providerName ? tx(item.providerName) : '';
    const protocol = item.providerKind === 'anthropic' ? 'Anthropic' :
      item.providerKind === 'openai-compat' ? tx('OpenAI 兼容') : '';
    const kind = image ? tx('生成图片') : '';
    const join = parts => [...new Set(parts.filter(Boolean))].join(' · ');
    return {
      subtitle: join([kind, short, provider || (!short && protocol)]),
      details: join([kind, source, provider, protocol, item.keyFrom === 'mine' && tx('自己的额度')]),
    };
  }

  function eligibleManagedRow(row, item) {
    return item && !String(item.name || '').startsWith('vendor::') &&
      !String(item.selectionName || '').startsWith('vendor::') &&
      (!(row.managedProvider || row.vendorModels) || !item.providerKind || item.providerKind === 'openai-compat');
  }

  const authorizationLost = issue => [401, 403].includes(issue?.status) || [
    'DEVICE_AUTH_INIT_TIMEOUT', 'STALE_TASK_SCOPE', 'STALE_AUTH_OPERATION', 'LOCAL_AGENT_MODEL_SCOPE_CHANGED',
    'CLIENT_AUTH_REQUIRED', 'DEVICE_AUTH_UNAVAILABLE',
  ].includes(issue?.code);

  // Keep the two credential sources independent. A failed account catalog does not
  // invalidate enterprise models, and an unavailable enterprise catalog is not empty.
  async function combinedCatalog(row, readManaged, readVendor) {
    if (row.modelMode === 'account') readManaged = () => ({ usable: [] });
    const enterpriseRow = item => eligibleManagedRow(row, item);
    if (row.vendorModels !== true || !readVendor) {
      const directory = await readManaged();
      return Array.isArray(directory?.usable) ? { ...directory, usable: directory.usable.filter(enterpriseRow) } : directory;
    }
    const [managed, vendor] = await Promise.allSettled([Promise.resolve().then(readManaged), Promise.resolve().then(readVendor)]);
    const directory = managed.value;
    const hasDirectory = directory?.ok !== false && Array.isArray(directory?.usable);
    const native = vendor.value;
    const accountRows = [];
    const add = (id, label, metadata = {}) => {
      const name = global.SoduWorkModelChoice?.vendorModelRef?.(row.id, id);
      if (name && !accountRows.some(item => item.name === name)) accountRows.push({
        name, label, modelSource: 'vendor', providerName: [row.displayName || row.id, tx('个人账号')].join(' · '),
        reasoningLevels: metadata.reasoningLevels || [], defaultReasoning: metadata.defaultReasoning || '',
      });
    };
    if (native?.ok) {
      if (native.nativeDefaultAvailable === true) add('', tx('使用底座账号默认模型'), native.defaultModel);
      if (native.catalogAvailable !== false) for (const model of native.models || []) {
        if (typeof model.id === 'string' && model.id) add(model.id, model.label || model.id, model);
      }
    }
    if (!hasDirectory && !accountRows.length) {
      throw managed.reason || Object.assign(Error('模型目录暂时不可用'), { status: directory?.status, code: directory?.code });
    }
    const base = hasDirectory ? directory : { managedCatalogUnavailable: true, localCatalogUnavailable: true,
      managedAuthorizationLost: authorizationLost(managed.reason || directory) };
    return { ...base, usable: [...(base.usable || []).filter(enterpriseRow), ...accountRows],
      vendorCatalogUnavailable: !native?.ok || native.catalogAvailable === false };
  }

  function readCatalog(row, options) {
    return combinedCatalog(row, () => global.SoduWorkAPI?.myModels?.(options), !cloud() && api()?.runtimeModels
      ? () => api().runtimeModels(row.id, undefined, false, vendorRef(state(row.id).modelName)?.id) : null);
  }

  function effortModel(row, model) {
    if (!model) return null;
    if (row.id === 'pi') {
      const profile = thinkingProfile(model);
      return { ...model, reasoningLevels: piEffortLevels(model, profile),
        defaultReasoning: 'off', piDefaultLevel: profile.canDisable ? 'off' : profile.onLevel };
    }
    return model.modelSource === 'vendor' ? model : { ...model,
      reasoningLevels: global.SoduWorkModelChoice?.managedEfforts?.(model, row.managedReasoning, row.managedReasoningModels) || [] };
  }

  function selectedEffortModel(selected) {
    return runtime().id === 'codex' ? modelById(selected.modelName) : effortModel(runtime(), pickedModel(selected));
  }

  const effortKey = selected => runtime().id === 'codex' || vendorRef(selected.modelName) ? 'reasoningEffort' : 'thinkingLevel';
  const effortState = selected => ({ ...selected, reasoningEffort: selected[effortKey(selected)] });

  function textChoice(model) {
    return { name: model.name, source: model.modelSource === 'vendor' ? 'vendor' : deviceLocal(model) ? 'local' : 'hub', provider: model.providerId || '' };
  }

  function selectableModel(item) {
    return item.selectionName ? { ...item, name: item.selectionName, wireModelId: item.wireModelId || item.name } : item;
  }

  function matchesChoice(choice, candidate) {
    return choice.name === candidate.name && choice.source === candidate.source &&
      (!choice.provider || choice.provider === candidate.provider);
  }

  function uniqueTextChoice(choice, models) {
    const matches = models.filter(model => matchesChoice(choice, textChoice(model)));
    return matches.length === 1;
  }

  function switchMatch(choice, candidates) {
    const matches = candidates.filter(candidate => matchesChoice(choice, candidate));
    return matches.length === 1 ? matches[0] : null;
  }

  function supportsTextModel(target, model) {
    // All local managed Agents obtain Hub models through ai-proxy/config.
    // Device models bypass that proxy. Remote runners supply their own adapters.
    if (!cloud() && !deviceLocal(model) && model.providerKind && model.providerKind !== 'openai-compat') return false;
    if (cloud() && ['codex-harness', 'qwen'].includes(target.id) && model.providerKind === 'anthropic') return false;
    return cloud() || target.id !== 'pi' || model.capabilityProfile?.streaming?.state !== 'unsupported';
  }

  function replacementLabel(target, model, image = false) {
    const source = sourceLabel(target, model, cloud()) || (model.modelSource === 'vendor' ? '' : tx('企业模型'));
    const publicName = model.modelName || model.wireModelId || vendorRef(model.name)?.id ||
      (!deviceLocal(model) && !vendorRef(model.name) ? model.name : '');
    return [...new Set([model.label || publicName, image && tx('生成图片'), source, model.providerName, publicName]
      .filter(Boolean))].join(' · ');
  }

  function selectReplacement(target, currentLabel, candidates) {
    if (!document.createElement || !candidates.length) return Promise.resolve(null);
    cancelReplacement?.();
    const dialog = document.createElement('dialog');
    dialog.className = 'app-confirm-dialog cp-switch-model';
    dialog.setAttribute('aria-label', tx('当前模型无法用于目标底座'));
    dialog.innerHTML = '<form method="dialog" class="app-confirm-card"><b class="app-confirm-title">' +
      escape(tx('当前模型无法用于目标底座')) + '</b><p class="app-confirm-message"></p><label>' +
      escape(tx('切换后使用')) + '<select required></select></label><footer class="app-confirm-foot">' +
      '<button type="button" class="app-confirm-cancel">' + escape(tx('取消')) + '</button>' +
      '<button type="submit" class="app-confirm-submit">' + escape(tx('使用此模型并切换')) + '</button></footer></form>';
    dialog.querySelector('p').textContent = currentLabel + ' → ' + (target.displayName || target.id);
    const list = dialog.querySelector('select');
    const counts = new Map();
    for (const item of candidates) counts.set(item.label, (counts.get(item.label) || 0) + 1);
    candidates.forEach((item, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = counts.get(item.label) > 1 && item.provider
        ? item.label + ' · ' + item.provider.replace(/^device:/, '') : item.label;
      list.append(option);
    });
    return new Promise(resolve => {
      const finish = value => { cancelReplacement = null; dialog.remove(); resolve(value); };
      cancelReplacement = () => finish(null);
      dialog.querySelector('form').onsubmit = event => { event.preventDefault(); finish(candidates[list.selectedIndex]); };
      dialog.querySelector('.app-confirm-cancel').onclick = cancelReplacement;
      dialog.oncancel = event => { event.preventDefault(); finish(null); };
      document.body.append(dialog); dialog.showModal(); list.focus();
    });
  }

  function loadContext(row = runtime()) {
    // This public scope contains Hub/device/account identifiers, never tokens.
    const owner = String(global.SoduWorkAPI?.taskStorageKey?.('ops') || 'renderer');
    return { owner, key: JSON.stringify([owner, cloud() ? 'cloud' : 'local', row.id, row.modelMode]) };
  }

  function state(id) {
    const key = (cloud() ? 'cloud:' : 'local:') + String(id || 'pi');
    if (!states.has(key)) states.set(key, { modelName: '', providerId: '', providerName: '', reasoningEffort: '', thinkingLevel: '', modelChosen: false });
    return states.get(key);
  }

  function protectedSelection(selected) {
    return selected.directoryPreference || selected.carriedChoice ||
      (selected.modelChosen && Boolean(global.ComposeRuntime?.pendingSelection?.()));
  }

  function escape(value) {
    return options.escape ? options.escape(value) : String(value == null ? '' : value)
      .replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function api() {
    return typeof options.api === 'function' ? options.api() : null;
  }

  function modelById(id) {
    return nativeModels.find((row) => row.id === id) || null;
  }

  function effortLabel(level) {
    return level ? tx(EFFORT_LABELS[level] || level) : '';
  }

  function effortChoices(selected) {
    if (selected?.modelSource === 'vendor' && Array.isArray(selected.reasoningLevels))
      return [...new Set(selected.reasoningLevels.filter(level => typeof level === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(level)))];
    return Object.keys(EFFORT_LABELS).filter(effort => selected?.reasoningLevels?.includes(effort));
  }

  function defaultEffort(model) {
    const levels = effortChoices(model);
    if (levels.includes(model?.piDefaultLevel)) return model.piDefaultLevel;
    if (model?.modelSource === 'vendor' && levels.includes(model.defaultReasoning)) return model.defaultReasoning;
    if (model?.defaultReasoning === 'off' && levels.includes('off')) return 'off';
    return levels.includes('medium') ? 'medium'
      : levels.includes(model?.defaultReasoning) ? model.defaultReasoning : levels[0] || '';
  }

  function reconcileEffort(selected) {
    const model = modelById(selected.modelName);
    if (!effortChoices(model).includes(selected.reasoningEffort)) {
      selected.reasoningEffort = defaultEffort(model);
    }
  }

  function usingCodexDefault(selected) {
    return !selected.modelName && (nativeDefaultAvailable ||
      selected.choice?.source === 'codex' && selected.choice.name === '' && nativeCatalogAvailable && nativeModels.length > 0);
  }

  function currentLabel(row, selected) {
    if (modelReadiness() === 'empty' && !selected.modelName) return tx('暂无可用模型');
    if (directoryMode(row) && !selected.modelName) {
      if (!enterpriseLoaded && managedLoadState !== 'error') return tx('正在加载模型…');
      const issue = managedIssue(selected);
      if (issue) return tx(issue);
      if (selected.unavailable) return tx('暂无可用模型');
    }
    if (selected.useSwitchDefault && !selected.modelName) return tx('选择模型');
    if (selected.catalogUnavailable) return localChoice(selected.modelName)
      ? tx('本地模型目录暂时不可用') : vendorRef(selected.modelName)?.id || (vendorRef(selected.modelName) ? tx('使用底座账号默认模型') : selected.modelName);
    if (selected.unavailable) return tx(localChoice(selected.modelName)
      ? '原本地模型已删除或不可用，请重新选择' : '原模型已不可用，请重新选择');
    if (row.id === 'codex') {
      if (nativeLoading && !nativeModels.length && !usingCodexDefault(selected)) return tx('正在加载模型…');
      if (nativeCatalogAvailable && !nativeModels.length && !selected.modelName) return tx('暂无可用模型');
      const model = modelById(selected.modelName);
      const modelLabel = model?.label || selected.modelName || tx(usingCodexDefault(selected) ? 'Codex 默认' : '选择模型');
      const effortLabel = selected.reasoningEffort
        ? EFFORT_LABELS[selected.reasoningEffort] || selected.reasoningEffort : '';
      return modelLabel + (effortLabel ? ' · ' + effortLabel : '');
    }
    const image = imageModels.find(item => global.SoduWorkModelChoice?.imageKey(item) === selected.modelName);
    if (image) return '生成图片 · ' + (image.label || image.name);
    const model = pickedModel(selected);
    return model ? (model.label || model.name) : tx('选择模型');
  }

  function pickedModel(selected) {
    const named = enterpriseModels.filter(item => item.name === selected.modelName);
    if (selected.providerId) return named.find(item => item.providerId === selected.providerId);
    // Older directory preferences stored the provider display name.
    if (named.length <= 1) return named[0];
    const legacy = selected.providerName ? named.filter(item => item.providerName === selected.providerName) : [];
    return legacy.length === 1 ? legacy[0] : null;
  }

  function managedIssue(selected) {
    if (vendorRef(selected.modelName) && pickedModel(selected) && managedLoadState === 'ready') return '';
    if (managedLoadState === 'error' || managedAuthorizationLost) return '模型目录暂时不可用';
    if (!cloud() && localCatalogUnavailable && (localChoice(selected.modelName) || !selected.modelName)) {
      return '本地模型目录暂时不可用';
    }
    if (selected.catalogUnavailable || !selected.modelName && managedCatalogUnavailable) return '模型目录暂时不可用';
    return '';
  }

  function managedImageAvailable(row, name) {
    return !cloud() && row.id === 'pi' && Boolean(global.SoduWorkModelChoice) &&
      imageModels.some(item => SoduWorkModelChoice.imageKey(item) === name);
  }

  function clearStaleManagedSelection(row) {
    if (!directoryMode(row)) return;
    const selected = state(row.id);
    selected.catalogUnavailable = false;
    const chatMatch = pickedModel(selected);
    const imageMatch = managedImageAvailable(row, selected.modelName);
    if (chatMatch && selected.choice && (!uniqueTextChoice(selected.choice, enterpriseModels) ||
        selected.carriedChoice && !supportsTextModel(row, chatMatch))) {
      selected.unavailable = true; return;
    }
    if (!chatMatch && !imageMatch) {
      // A partial directory cannot prove a choice from the unreadable source was removed.
      const sourceUnavailable = vendorRef(selected.modelName) ? vendorCatalogUnavailable : localChoice(selected.modelName) ? localCatalogUnavailable : managedCatalogUnavailable;
      if (selected.modelName && sourceUnavailable) {
        selected.unavailable = false;
        selected.catalogUnavailable = true;
        return;
      }
      // A directory preference is a pair. Keep a missing saved model visible
      // until the user explicitly chooses a replacement instead of sending with a fallback.
      if (protectedSelection(selected) || (selected.modelName && row.vendorModels === true) || enterpriseModels.some(item => item.name === selected.modelName ||
          (item.selectionName && item.wireModelId === selected.modelName))) {
        selected.unavailable = true; return;
      }
      const available = enterpriseModels.map(item => item.name);
      if (!cloud() && row.id === 'pi' && global.SoduWorkModelChoice) {
        available.push(...imageModels.map(item => SoduWorkModelChoice.imageKey(item)));
      }
      // New and removed choices use the first available row, with
      // device-owned models first. Valid current choices stay unchanged.
      const next = available[0];
      selected.unavailable = !next;
      if (!next && selected.useSwitchDefault) selected.modelName = '';
      if (next) {
        const fallback = enterpriseModels.find((item) => item.name === next);
        selected.modelName = next;
        selected.providerId = fallback?.providerId || '';
        selected.providerName = fallback?.providerName || '';
        selected.modelChosen = false;
      delete selected.choice; }
      selected.thinkingLevel = '';
    } else selected.unavailable = false;
    if (sharedEffort(row) && !selected.unavailable) {
      const model = selectedEffortModel(selected), key = effortKey(selected);
      if (!effortChoices(model).includes(selected[key])) selected[key] = defaultEffort(model);
    } else if (!selected.unavailable && selected.thinkingLevel) {
      const profile = toggleProfile(pickedModel(selected));
      if (!profile.supported || !profile.levels.includes(selected.thinkingLevel)) selected.thinkingLevel = '';
    }
  }

  function check() {
    return '<span class="cp-mtick"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>';
  }

  function heading(back = false, search = true) {
    return '<div class="cp-model-heading">' +
      (back ? '<button type="button" class="cp-model-back" data-native-back aria-label="' + escape(tx('返回推理设置')) + '"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 4-6 6 6 6"/></svg></button>' : '') +
      (search ? '<label class="cp-model-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>' +
        '<input type="search" aria-label="' + escape(tx('搜索模型')) + '" placeholder="' + escape(tx('搜索模型')) + '" value="' + escape(searchQuery) + '"></label>' +
        '<span class="model-count"></span>' : '<b>' + escape(tx('选择模型')) + '</b>') +
      '<button type="button" class="cp-model-close" data-model-close aria-label="' + escape(tx('关闭模型选择')) + '"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></div>';
  }

  function filterModels(pop) {
    const query = searchQuery.trim().toLocaleLowerCase();
    let count = 0;
    pop.querySelectorAll?.('.cp-mrow').forEach((row) => {
      row.hidden = !(row.textContent + ' ' + (row.title || '')).toLocaleLowerCase().includes(query);
      if (!row.hidden) count++;
    });
    const badge = pop.querySelector?.('.model-count');
    if (badge) badge.textContent = count + ' ' + tx('个模型');
    const empty = pop.querySelector?.('.cp-model-empty');
    if (empty) empty.hidden = count > 0;
  }

  function emptyList() {
    return '<p class="cp-model-empty" hidden role="status">没有匹配的可用模型</p>';
  }

  function position() {
    const pop = document.getElementById('cpModelPop');
    const button = document.getElementById('cpModelBtn');
    if (!pop?.classList.contains('show') || !pop.getBoundingClientRect || !button?.getBoundingClientRect) return;
    const anchor = button.getBoundingClientRect();
    const available = Math.min(global.innerHeight - 24, anchor.top - 24);
    pop.style.maxHeight = Math.max(160, Math.min(560, available)) + 'px';
    const rect = pop.getBoundingClientRect();
    const left = Math.max(12, Math.min((anchor.left + anchor.right - rect.width) / 2, global.innerWidth - 12 - rect.width));
    pop.style.left = left + 'px';
    pop.style.setProperty?.('--model-anchor-x', Math.max(16, Math.min(rect.width - 16, (anchor.left + anchor.right) / 2 - left)) + 'px');
    pop.style.top = Math.max(12, Math.min(anchor.top - 9 - rect.height, global.innerHeight - 12 - rect.height)) + 'px';
  }

  function thinkingProfile(item) {
    const value = item || {};
    const config = value.config && typeof value.config === 'object' ? value.config : {};
    const mode = String(value.thinkingMode || config.thinkingMode || '').trim().toLowerCase();
    const key = String(value.wireModelId || value.modelName || value.name || value.id || '').trim().toLowerCase();
    const fixedGlm = /(?:^|\/)glm[-_]?5[._]3(?:[-_]?flash)?$/i.test(key);
    const reasoning = typeof value.reasoning === 'boolean' ? value.reasoning
      : (typeof config.reasoning === 'boolean' ? config.reasoning : null);
    if (mode === 'none' || fixedGlm && reasoning === false) return { supported: false, canDisable: false };
    const format = String(value.thinkingFormat || config.thinkingFormat || value.reasoningFormat || value.format || '').trim().toLowerCase();
    // Mirror the Pi wire profile. Display names and provider labels do not establish effort support.
    const fixedMiniMax = /(?:^|\/)minimax-(?:m4(?:-highspeed)?|m3\.1-flash)$/.test(key) && reasoning !== false &&
      (!value.providerKind || ['openai-compat', 'openai', 'openrouter'].includes(value.providerKind)) &&
      (value.supportsReasoningEffort ?? config.supportsReasoningEffort) !== false && ['', 'openai', 'openrouter'].includes(format);
    const hinted = fixedMiniMax || Boolean(format) || /(?:deepseek|glm|zhipu|qwen|qwq|think|thinking|reason|reasoner|\br1\b|\bo[134]\b|gpt-5)/.test(key);
    const declared = value.thinkingLevels || config.thinkingLevels || value.reasoningLevels || config.reasoningLevels;
    const supported = reasoning !== false && (['always', 'controllable'].includes(mode) || reasoning === true || hinted ||
      Array.isArray(declared) && declared.some(level => level !== 'off'));
    const map = { ...(fixedGlm ? { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } : {}),
      ...(fixedMiniMax ? { xhigh: 'xhigh', max: 'max' } : {}),
      ...(value.thinkingLevelMap || config.thinkingLevelMap || {}) };
    if (fixedMiniMax) Object.assign(map, { off: null, minimal: null });
    if (fixedGlm || mode === 'always' || value.thinkingAlwaysOn || config.thinkingAlwaysOn) map.off = null;
    const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter(level => map[level] !== null &&
      (Array.isArray(declared) ? declared.includes(level) : !['xhigh', 'max'].includes(level) || map[level] !== undefined));
    if (!levels.some(level => level !== 'off')) return { supported: false, canDisable: false, levels: [] };
    return { supported, canDisable: supported && levels.includes('off'), levels,
      onLevel: !fixedMiniMax && levels.includes('medium') ? 'medium' : levels.find(level => level !== 'off') || 'low',
      unknown: !supported && reasoning === null };
  }

  // Only direct Pi can apply the binary thinking setting. Runner adapters
  // must explicitly declare their available efforts and use the shared card.
  function toggleProfile(model) {
    return !cloud() && runtime().id === 'pi' ? thinkingProfile(model)
      : { supported: false, canDisable: false, runtimeManaged: true };
  }

  function piEffortLevels(model, profile = thinkingProfile(model)) {
    if (!model) return [];
    const details = { ...model.config, ...model };
    const declared = details.thinkingLevels || details.reasoningLevels;
    if (!profile.supported || details.supportsReasoningEffort === false) return [];
    // Account for explicit declarations, including models whose wire id is an
    // opaque alias. Names alone do not prove that a gateway supports effort.
    if (!Array.isArray(declared) && !details.thinkingLevelMap && details.reasoning !== true &&
        !['always', 'controllable'].includes(details.thinkingMode) && profile.canDisable) return [];
    return profile.levels;
  }

  function fixedThinkingLevel(info, selected) {
    return info.levels?.includes(selected) ? selected : info.onLevel;
  }

  function managedHtml(selected) {
    const selectedModel = pickedModel(selected);
    const thinkingInfo = toggleProfile(selectedModel);
    const canThink = thinkingInfo.supported;
    const canDisable = thinkingInfo.canDisable;
    const thinkingOn = canThink && (!canDisable || (selected.thinkingLevel && selected.thinkingLevel !== 'off'));
    const rows = enterpriseModels.map(item => ({
      name: item.name, providerId: item.providerId || '', label: item.label || item.name,
      ...modelPresentation(runtime(), item, cloud()),
    }));
    if (!cloud() && runtime().id === 'pi' && global.SoduWorkModelChoice) rows.push(...imageModels.map(item => ({
      name: SoduWorkModelChoice.imageKey(item), label: item.label || item.name,
      ...modelPresentation(runtime(), item, false, true),
    })));
    const thinkingLabel = !canThink
      ? '\u5f53\u524d\u6a21\u578b\u4e0d\u63d0\u4f9b\u53ef\u63a7\u601d\u8003'
      : (!canDisable ? '\u5df2\u5f00\u542f \u00b7 \u6a21\u578b\u56fa\u5b9a\u601d\u8003'
        : (thinkingOn ? '已开启' : '\u5df2\u5173\u95ed \u00b7 \u66f4\u5feb\u54cd\u5e94'));
    const thinkingHint = !canThink ? '\u8bf7\u5207\u6362\u5230\u63a8\u7406\u6a21\u578b\u540e\u4f7f\u7528'
      : (!canDisable ? '\u5f53\u524d\u6a21\u578b\u4e0d\u652f\u6301\u5173\u95ed\u601d\u8003' : '\u53ea\u5bf9\u672c\u6b21\u65b0\u5efa\u7684\u4f1a\u8bdd\u751f\u6548');
    const thinkingIcon = '<span class="cp-thinking-icon" aria-hidden="true">' + (global.WorkComposer?.icons?.thinking || '') + '</span>';
    const thinking = !canThink ? '<div class="cp-model-summary">' + thinkingIcon + '<span class="cp-thinking-copy"><b>思考模式</b><i>' +
      (thinkingInfo.runtimeManaged ? '由底座自身管理' : thinkingInfo.unknown ? '由服务决定 · 未确认' : '不支持') +
      '</i></span></div>' : '<div class="cp-thinking' + (thinkingOn ? ' on' : '') + '">' + thinkingIcon +
      '<span class="cp-thinking-copy"><b>\u601d\u8003\u6a21\u5f0f</b><i>' + thinkingLabel + '</i><small>' + thinkingHint + '</small></span>' +
      '<button type="button" class="cp-thinking-switch" role="switch" aria-checked="' + (thinkingOn ? 'true' : 'false') + '" data-thinking-toggle' + (canThink && canDisable ? '' : ' disabled') + '><span></span><em class="sr-only">\u5207\u6362\u601d\u8003\u6a21\u5f0f</em></button></div>';
    const picked = rows.find(item => item.name === selected.modelName && (item.providerId || '') === (selectedModel?.providerId || ''));
    const title = heading(sharedEffort(runtime()) && Boolean(selectedModel), Boolean(rows.length));
    const issue = managedIssue(selected);
    const pending = managedLoadState === 'loading' || managedLoadState === 'idle';
    const nativeMissing = runtime().vendorModels && !cloud() && vendorCatalogUnavailable && !enterpriseModels.some(model => model.modelSource === 'vendor');
    const status = rows.length ? issue || (nativeMissing ? '无法读取厂商账号模型，请检查 CLI 安装、登录状态和执行机版本。' : '') :
      pending ? '正在加载模型…' : issue || (nativeMissing ? '无法读取厂商账号模型，请检查 CLI 安装、登录状态和执行机版本。' : '暂无可用模型');
    const httpStatus = managedLoadState === 'error' && managedHttpStatus ? ' (HTTP ' + managedHttpStatus + ')' : '';
    const notice = status ? '<div class="cp-model-status"><span role="status"><span>' + escape(tx(status)) + '</span>' + httpStatus + '</span>' +
      (!pending ? '<button type="button" data-model-retry>' + escape(tx('重新加载')) + '</button>' : '') + '</div>' : '';
    if (!rows.length) return title + notice;
    return title + notice +
      '<div class="cp-model-scroll">' + rows.map((item) =>
        '<button type="button" class="cp-mrow' + ((item === picked) ? ' on' : '') +
          '" aria-pressed="' + (item === picked) + '" data-model="' + escape(item.name) + '"' +
          (item.providerId ? ' data-model-provider="' + escape(encodeURIComponent(item.providerId)) + '"' : '') +
          ' title="' + escape([item.label, item.details].filter(Boolean).join(' · ')) + '" data-user-attributes="title">' + check() +
          '<span class="cp-model-symbol" aria-hidden="true">' + (global.WorkComposer?.icons?.model || '') + '</span>' +
          '<span class="cp-mtxt" data-user-content><b>' + escape(item.label) + '</b>' +
          (item.subtitle ? '<i>' + escape(item.subtitle) + '</i>' : '') + '</span></button>').join('') +
      emptyList() + '</div>' + (!selected.modelName && enterpriseDefaultErrors[runtime().id]
        ? '<div class="cp-native-note is-warning">默认模型暂不可用，请选择其他模型</div>' : '') +
      (enterpriseModels.some(item => item.providerKind === 'anthropic')
        ? '<div class="cp-native-note is-warning" role="note">企业模型对话通道只支持 OpenAI 兼容协议；列表中的 Anthropic 模型需使用支持其协议的 Agent。</div>' : '') + (sharedEffort(runtime()) ? '' : thinking);
  }

  function codexHtml(selected) {
    const selectedModel = modelById(selected.modelName);
    if (nativeLoading && !nativeModels.length && !usingCodexDefault(selected)) {
      return '<div class="cp-native-note" role="status">' + escape(tx('正在加载模型…')) + '</div>';
    }
    const reason = nativeReason && !nativeModels.length
      ? '<div class="cp-native-note is-warning">' + escape(tx(nativeReason)) + '</div>' : '';
    if (nativeView === 'models') return heading(true) +
      '<div class="cp-model-scroll cp-native-models">' + nativeModels.map((item) =>
        '<button type="button" class="cp-mrow' + (item.id === selected.modelName ? ' on' : '') +
          '" aria-pressed="' + (item.id === selected.modelName) + '" data-native-model="' + escape(item.id) + '">' + check() +
          '<span class="cp-model-symbol" aria-hidden="true">' + (global.WorkComposer?.icons?.model || '') + '</span>' +
          '<span class="cp-mtxt" data-user-content><b title="' + escape(item.label) + '">' + escape(item.label) + '</b></span></button>').join('') +
      (nativeModels.length ? emptyList() : '') + '</div>' + reason;
    return reason + effortCard(selected, selectedModel, usingCodexDefault(selected));
  }

  // Both composers use the same native account model and effort surface.
  function effortCard(selected, selectedModel, nativeDefault = false, pickerLabel = '选择 Codex 模型') {
    const efforts = effortChoices(selectedModel);
    const modelLabel = selectedModel?.label || selected.modelName || tx(nativeDefault ? 'Codex 默认' : '选择模型');
    return '<div class="cp-effort-card' + (!efforts.length ? ' is-unavailable' : '') + '">' +
        '<div class="cp-effort-heading"><span aria-hidden="true"></span>' +
          '<button type="button" class="cp-native-model-trigger" data-native-list aria-label="' + escape(tx(pickerLabel)) + '" aria-description="' + escape(modelLabel) + '" title="' + escape(modelLabel) + '" aria-haspopup="dialog"><b data-effort-label>' + escape(effortLabel(selected.reasoningEffort) || tx('选择模型')) + '</b>' +
          '<small><span class="cp-native-model-name">' + escape(modelLabel) + '</span><span aria-hidden="true"> ›</span></small></button>' +
          '<button type="button" data-effort-reset aria-label="重置推理强度" title="重置推理强度"' + (!efforts.length ? ' disabled' : '') + '><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 7a6.5 6.5 0 1 1-.3 5M4 3v4h4"/></svg></button></div>' +
        '<div class="cp-effort-track"><div class="cp-effort-fill" aria-hidden="true"><div class="cp-effort-sparks">' +
          [8, 22, 39, 55, 72, 88].map((left, index) => '<span style="--spark-x:' + left + '%;--spark-y:' + (index % 2 ? 68 : 30) + '%;--spark-delay:-' + (index * .21) + 's"></span>').join('') +
          '</div></div><div class="cp-effort-stops" aria-hidden="true">' +
          efforts.map(() => '<span></span>').join('') + '</div>' +
          '<span class="cp-effort-thumb" aria-hidden="true"></span>' +
          '<input type="range" min="0" max="' + Math.max(0, efforts.length - 1) + '" step="1" value="' + Math.max(0, efforts.indexOf(selected.reasoningEffort)) +
          '" data-effort-slider aria-label="推理强度" aria-valuetext="' + escape(effortLabel(selected.reasoningEffort) || tx('不可调节')) + '"' + (efforts.length < 2 ? ' disabled' : '') + '></div>' +
        (efforts.length > 1 ? '<div class="cp-effort-endpoints" aria-hidden="true"><span>' + escape(effortLabel(efforts[0])) + '</span><span>' + escape(effortLabel(efforts.at(-1))) + '</span></div>' : '') + '</div>';
  }

  function paintEffort() {
    const selected = state(runtime().id);
    paintEffortCard(document.getElementById('cpModelPop'), effortState(selected), selectedEffortModel(selected));
  }

  function paintEffortCard(pop, selected, model) {
    const levels = effortChoices(model);
    const index = Math.max(0, levels.indexOf(selected.reasoningEffort));
    const card = pop?.querySelector?.('.cp-effort-card');
    if (!card) return;
    const position = String(levels.length > 1 ? index / (levels.length - 1) : 0);
    card.style.setProperty('--effort-fill', position);
    // The thumb follows the committed stop, not the raw pointer: every level
    // has a stable capture region, with a short transition when crossing it.
    card.style.setProperty('--effort-position', position);
    card.classList.toggle('is-intense', index > 0 && index >= levels.length - 2);
    card.querySelectorAll('.cp-effort-stops span').forEach((dot, i) => dot.classList.toggle('is-reached', i < index));
    const slider = card.querySelector('[data-effort-slider]');
    slider.value = index;
    slider.setAttribute('aria-valuetext', effortLabel(selected.reasoningEffort) || tx('不可调节'));
    card.querySelector('[data-effort-label]').textContent = effortLabel(selected.reasoningEffort) || tx('选择模型');
  }

  function previewEffort(event) {
    const slider = event.target.closest?.('[data-effort-slider]');
    if (!slider || slider.disabled) return;
    const card = slider.closest('.cp-effort-card');
    const bounds = slider.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - bounds.left - 14) / Math.max(1, bounds.width - 28)));
    const levels = effortChoices(selectedEffortModel(state(runtime().id)));
    const index = Math.round(ratio * (levels.length - 1));
    const pressed = card.dataset.pointerId === String(event.pointerId);
    if (pressed && event.type === 'pointermove') {
      card.classList.add('is-dragging');
    }
    const onThumb = Math.abs(ratio * (levels.length - 1) - Number(slider.value)) *
      (bounds.width - 28) / Math.max(1, levels.length - 1) <= 18;
    card.classList.add('is-hovering');
    card.classList.toggle('is-thumb-hover', onThumb);
    card.querySelectorAll('.cp-effort-stops span').forEach((dot, i) => dot.classList.toggle('is-preview', i === index && !onThumb));
  }

  function finishEffortPointer() {
    const card = document.getElementById('cpModelPop')?.querySelector?.('.cp-effort-card');
    if (!card) return;
    const slider = card.querySelector('[data-effort-slider]');
    const pointerId = Number(card.dataset.pointerId);
    delete card.dataset.pointerId;
    card.classList.remove('is-pressed', 'is-dragging');
    if (slider?.hasPointerCapture?.(pointerId)) slider.releasePointerCapture(pointerId);
    paintEffort();
  }

  function leaveEffort(event) {
    const slider = event.target.closest?.('[data-effort-slider]');
    if (!slider) return;
    const card = slider.closest('.cp-effort-card');
    card.classList.remove('is-hovering', 'is-thumb-hover');
    card.querySelectorAll('.cp-effort-stops span').forEach(dot => dot.classList.remove('is-preview'));
  }

  function render() {
    const wrap = document.querySelector('.cp-modelwrap');
    const pop = document.getElementById('cpModelPop');
    const button = document.getElementById('cpModelBtn');
    const name = document.getElementById('cpModelName');
    if (!wrap || !pop || !button || !name) return;

    const row = runtime();
    if (enterpriseLoaded && managedLoadState !== 'error') clearStaleManagedSelection(row);
    const selected = state(row.id);
    const supported = directoryMode(row) || row.id === 'codex';
    wrap.style.display = supported ? '' : 'none';
    if (cloud() && row.modelMode === 'account') {
      wrap.style.display = ''; name.textContent = tx('云端默认模型'); button.disabled = true;
      button.title = tx('使用云端执行机账号配置的模型'); close(); return;
    }
    button.disabled = false;
    if (!supported) {
      close();
      return;
    }

    const label = currentLabel(row, selected);
    name.textContent = label;
    button.dataset.label = '模型';
    button.dataset.runtimeMode = row.id === 'codex' ? 'native' : 'managed';
    button.title = row.id === 'codex' && nativeReason ? tx(nativeReason) : (row.id === 'codex' ? tx('Codex 设置：') : tx('模型：')) + label;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-haspopup', 'dialog');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', tx(row.id === 'codex' ? 'Codex 模型与推理设置' : '对话与图片模型选择'));
    const active = document.activeElement;
    const focused = pop.contains?.(active) ? {
      search: active.matches('input[type="search"]'),
      start: active.selectionStart, end: active.selectionEnd,
      nativeModel: active.getAttribute('data-native-model'), model: active.getAttribute('data-model'),
      provider: active.getAttribute('data-model-provider'),
      effort: active.matches('[data-effort-slider]'), reset: active.matches('[data-effort-reset]'), thinking: active.matches('[data-thinking-toggle]'),
      nativeList: active.matches('[data-native-list]'), back: active.matches('[data-native-back]'),
      close: active.matches('[data-model-close]'), retry: active.matches('[data-model-retry]'),
    } : null;
    const scroll = pop.querySelector?.('.cp-model-scroll')?.scrollTop || 0;
    const shared = sharedEffort(row) && pickedModel(selected) && !selected.unavailable && !selected.catalogUnavailable;
    pop.dataset.modelView = row.id === 'codex' || shared ? nativeView : 'managed';
    if (directoryMode(row)) pop.setAttribute('aria-busy', String(managedLoadState === 'loading'));
    pop.innerHTML = row.id === 'codex' ? codexHtml(selected) : shared && nativeView === 'effort'
      ? effortCard(effortState(selected), selectedEffortModel(selected), false, '选择模型') : managedHtml(selected);
    try { global.SoduWorkI18n?.translateNode?.(pop); } catch (_) {}
    paintEffort();
    filterModels(pop);
    position();
    if (focused && pop.classList.contains('show')) {
      const target = focused.search ? pop.querySelector('input[type="search"]')
        : focused.effort ? pop.querySelector('[data-effort-slider]')
          : focused.reset ? pop.querySelector('[data-effort-reset]')
          : focused.nativeList ? pop.querySelector('[data-native-list]')
          : focused.back ? pop.querySelector('[data-native-back]')
          : focused.thinking ? pop.querySelector('[data-thinking-toggle]')
            : focused.retry ? pop.querySelector('[data-model-retry]')
            : focused.close ? pop.querySelector('[data-model-close]')
              : Array.from(pop.querySelectorAll('.cp-mrow')).find((item) =>
                focused.nativeModel !== null ? item.getAttribute('data-native-model') === focused.nativeModel
                  : focused.model !== null && item.getAttribute('data-model') === focused.model &&
                    item.getAttribute('data-model-provider') === focused.provider);
      if (target && !target.hidden) {
        target.focus({ preventScroll: true });
        if (focused.search) target.setSelectionRange(focused.start, focused.end);
      }
    }
    const list = pop.querySelector?.('.cp-model-scroll');
    if (list) list.scrollTop = scroll;
  }

  async function load(force, row, sequence, scope, refreshManaged) {
    const current = () => sequence === loadSeq && scope === loadContext().key;
    const prepared = preparedCatalog?.scope === scope ? preparedCatalog.response : null;
    preparedCatalog = null;
    if (cloud() && row.modelMode === 'account') return render();
    if (directoryMode(row)) {
      if (enterpriseLoaded && !force) { render(); notify(); return; }
      discovery = 'checking';
      global.FirstChatReadiness?.paint();
      managedLoadState = 'loading';
      managedHttpStatus = 0;
      render();
      let timer;
      try {
        const fresh = refreshManaged || managedAuthorizationLost;
        const readOptions = {
          forSelection: true, localDefaults: !cloud(),
          ...(fresh ? { refreshManaged: true } : {}),
          ...(refreshManaged ? { recoverManagedFailure: true } : {}),
        };
        const response = (!fresh && prepared) || await Promise.race([
          readCatalog(row, readOptions),
          new Promise((_, reject) => { timer = global.setTimeout(() => reject(Error('Model catalog load timed out')), !cloud() && row.vendorModels ? 35000 : 20000); }),
        ]);
        if (!current()) return;
        if (response?.ok === false || !Array.isArray(response?.usable)) {
          throw Object.assign(Error('模型目录暂时不可用'), { status: response?.status, code: response?.code });
        }
        // Device-owned connections can be paired with any local managed
        // runtime. Cloud execution must never receive their private references.
        enterpriseModels = response.usable.filter(usable).map(selectableModel);
        if (state(row.id).useSwitchDefault) enterpriseModels = compatibleTextModels(row, enterpriseModels);
        enterpriseModels.sort((a, b) => Number(deviceLocal(b)) - Number(deviceLocal(a)));
        enterpriseDefaultErrors = response?.defaultModelErrors || {};
        managedCatalogUnavailable = response.managedCatalogUnavailable === true;
        localCatalogUnavailable = response.localCatalogUnavailable === true;
        vendorCatalogUnavailable = response.vendorCatalogUnavailable === true;
        imageModels = Array.isArray(response?.mediaUsable?.image)
          ? response.mediaUsable.image.filter(usable) : [];
        clearStaleManagedSelection(row);
        managedLoadState = 'ready';
        enterpriseLoaded = true;
        discovery = 'loaded';
        if (response.managedAuthorizationLost) managedAuthorizationLost = true;
        else if (row.modelMode === 'managed' && !managedCatalogUnavailable) managedAuthorizationLost = false;
      } catch (error) {
        if (!current()) return;
        discovery = 'unknown';
        // Keep the same-owner directory on transient failure. An authorization
        // failure requires a fresh confirmation even if a later lookup also fails.
        managedLoadState = 'error';
        if (vendorRef(state(row.id).modelName)) state(row.id).catalogUnavailable = true;
        const status = error?.status;
        managedHttpStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 0;
        managedAuthorizationLost ||= authorizationLost(error);
      } finally {
        global.clearTimeout(timer);
      }
      global.FirstChatReadiness?.paint();
      render();
      notify();
      return;
    }
    if (row.id === 'codex') {
      if (nativeLoaded === row.id && !force) return render();
      discovery = 'checking';
      global.FirstChatReadiness?.paint();
      nativeLoading = true;
      render();
      try {
        const bridge = api();
        const response = prepared || await bridge?.runtimeModels?.(row.id, undefined, true);
        if (!current()) return;
        if (!response?.ok || !Array.isArray(response.models)) throw Error('模型目录暂时不可用');
        nativeCatalogAvailable = response.catalogAvailable !== false;
        nativeModels = nativeCatalogAvailable ? response.models : [];
        nativeDefaultAvailable = global.SoduWorkModelChoice?.codexDefaultAvailable?.(response) === true;
        const selected = state(row.id);
        const protectedChoice = selected.modelChosen || protectedSelection(selected);
        if (nativeCatalogAvailable) {
          if (!usingCodexDefault(selected) && (!selected.modelName || (!protectedChoice && !modelById(selected.modelName))))
            selected.modelName = nativeModels[0]?.id || '';
          selected.unavailable = Boolean(protectedChoice && selected.modelName && !modelById(selected.modelName));
          reconcileEffort(selected);
        }
        const previousReason = nativeReason;
        nativeReason = nativeCatalogAvailable && !nativeModels.length ? '暂无可用模型' :
          String(response.reason || (nativeCatalogAvailable ? '' : '本机 Codex 模型目录暂时无法读取，请刷新重试。'));
        if (response.upgradeState && previousReason !== nativeReason) global.petSay?.(tx(nativeReason));
        nativeRetryable = response.retryable === true || !nativeCatalogAvailable;
        nativeLoaded = row.id;
        discovery = 'loaded';
        global.clearTimeout?.(updateTimer);
        if (response.upgradeState === 'updating') updateTimer = global.setTimeout?.(() => {
          if (scope === loadContext().key) void refresh(true);
        }, 2500);
      } catch (error) {
        if (!current()) return;
        discovery = 'unknown';
        nativeModels = []; nativeCatalogAvailable = false; nativeDefaultAvailable = false; nativeRetryable = true;
        nativeReason = '本机 Codex 模型目录暂时无法读取，请刷新重试。';
      }
      global.FirstChatReadiness?.paint();
      nativeLoading = false;
      render();
      notify();
    }
  }

  function chooseModel(id, providerId) {
    global.ComposeDirectoryPreferences?.selectionCommitted?.();
    const row = runtime();
    const selected = state(row.id);
    selected.modelChosen = true;
    selected.useSwitchDefault = false;
    selected.unavailable = false;
    selected.catalogUnavailable = false;
    selected.carriedChoice = false;
    if (row.id !== 'codex' && (selected.modelName !== id || selected.providerId !== String(providerId || ''))) {
      selected.reasoningEffort = '';
      selected.thinkingLevel = '';
    }
    selected.modelName = String(id || '');
    selected.providerId = String(providerId || '');
    selected.providerName = '';
    const chatModel = enterpriseModels.find(item => item.name === id && (!providerId || providerId === item.providerId));
    selected.choice = !directoryMode(row) ? { source: row.id, name: id }
      : chatModel ? textChoice(chatModel) : { source: 'image', name: id };
    if (chatModel && !uniqueTextChoice(selected.choice, enterpriseModels)) selected.unavailable = true;
    if (sharedEffort(row)) { nativeView = 'effort'; searchQuery = ''; }
    else if (row.id !== 'codex') {
      const picked = pickedModel(selected) || (selected.modelName ? null : enterpriseModels[0]);
      const info = toggleProfile(picked);
      if (!info.supported) selected.thinkingLevel = '';
      else if (!info.canDisable) selected.thinkingLevel = fixedThinkingLevel(info, selected.thinkingLevel);
    }
    if (row.id === 'codex') { reconcileEffort(selected); nativeView = 'effort'; searchQuery = ''; }
    render();
    notify();
    if (vendorRef(id)?.id && chatModel && !chatModel.reasoningLevels?.length) void refresh(true);
  }

  function compatibleTextModels(target, models) {
    const identities = new Map(), names = new Map();
    const identity = model => JSON.stringify([model.name, model.providerId || '']);
    for (const model of models) {
      names.set(model.name, (names.get(model.name) || 0) + 1);
      const key = identity(model);
      identities.set(key, (identities.get(key) || 0) + 1);
    }
    return models.filter(model => (model.providerId ? identities.get(identity(model)) : names.get(model.name)) === 1 &&
      supportsTextModel(target, model));
  }

  async function switchCatalog(target, choice) {
    let response, candidates;
    if (directoryMode(target)) {
      response = await readCatalog(target, { forSelection: true, localDefaults: !cloud() });
      const hubChoice = choice.source === 'hub' || choice.source === 'image' && !localChoice(choice.name);
      if (!Array.isArray(response?.usable) || response.ok === false ||
          response.managedCatalogUnavailable && hubChoice ||
          response.localCatalogUnavailable && localChoice(choice.name)) {
        return null;
      }
      const models = response.usable.filter(usable).map(selectableModel);
      candidates = compatibleTextModels(target, models).map(model => ({
        ...textChoice(model), label: replacementLabel(target, model),
      }));
      if (!cloud() && target.id === 'pi' && global.SoduWorkModelChoice) {
        for (const model of (response.mediaUsable?.image || []).filter(usable)) candidates.push({
          name: SoduWorkModelChoice.imageKey(model), source: 'image', label: replacementLabel(target, model, true),
        });
      }
    } else if (target.id === 'codex' && !cloud()) {
      response = await api()?.runtimeModels?.(target.id, undefined, true);
      if (!response?.ok || !Array.isArray(response.models)) return null;
      candidates = (response.catalogAvailable === false ? [] : response.models).map(model => ({ source: target.id, name: model.id, label: model.label || model.id }));
    }
    if (!candidates) {
      candidates = [{ source: 'account', name: '', label: tx('使用底座账号默认模型') }];
    }
    return { response, candidates };
  }

  // The caller commits this prepared model and its Agent in one turn. Until
  // then the input, its capabilities and its current model stay together.
  async function prepareRuntimeSwitch(target, isCurrent, say = () => {}) {
    const source = runtime(), selected = state(source.id);
    if (source.id === target.id || !selected.modelChosen || !selected.choice) return;
    const choice = selected.choice, scope = loadContext().key;
    const current = () => isCurrent() && scope === loadContext().key && state(source.id).choice === choice;
    let catalog = await switchCatalog(target, choice);
    if (!current()) return false;
    if (!catalog) { say(tx('模型目录暂时不可用')); return false; }
    const { candidates } = catalog;
    let next = switchMatch(choice, candidates);
    const preservesModel = Boolean(next);
    if (!next && target.id === 'codex' && target.modelMode === 'account' && !cloud() &&
        (candidates.length || catalog.response?.catalogAvailable === true ||
          global.SoduWorkModelChoice?.codexDefaultAvailable?.(catalog.response))) {
      next = { source: 'codex', name: '' };
    }
    const useSwitchDefault = !next && source.id === 'codex' && !cloud();
    if (useSwitchDefault) {
      next = candidates.find(candidate => candidate.source === 'local') || candidates[0];
    } else if (!next) {
      if (!candidates.length) { say(tx(catalog.response?.reason || '目标底座没有可明确选择的可用模型')); return false; }
      next = await selectReplacement(target, currentLabel(source, selected), candidates);
      if (!next || !current()) return false;
      catalog = await switchCatalog(target, next);
      if (!current()) return false;
      next = catalog && switchMatch(next, catalog.candidates);
      if (!next) {
        say(tx('原模型已不可用，请重新选择')); return false;
      }
    }
    return {
      preservesModel,
      apply() {
        const dest = state(target.id);
        const name = next?.name || '';
        if (dest.modelName !== name || dest.providerId !== (next?.provider || '')) {
          dest.thinkingLevel = '';
          dest.reasoningEffort = '';
        }
        const chosen = Boolean(name) && !useSwitchDefault;
        Object.assign(dest, { modelName: name, providerId: next?.provider || '', providerName: '', modelChosen: chosen, choice: next, useSwitchDefault,
          carriedChoice: chosen, unavailable: !next, catalogUnavailable: false });
        preparedCatalog = { scope: loadContext(target).key, response: catalog.response };
      },
    };
  }

  function chooseEffort(value) {
    if (runtime().id !== 'codex' && !sharedEffort(runtime())) return;
    const selected = state(runtime().id);
    if (!effortChoices(selectedEffortModel(selected)).includes(value)) return;
    global.ComposeDirectoryPreferences?.selectionCommitted?.();
    selected[effortKey(selected)] = value;
    // Keep the native range element alive throughout a pointer drag.
    paintEffort();
    const name = document.getElementById('cpModelName');
    if (name) name.textContent = currentLabel(runtime(), selected);
    const button = document.getElementById('cpModelBtn');
    if (button) {
      button.title = tx(runtime().id === 'codex' ? 'Codex 设置：' : '模型：') + currentLabel(runtime(), selected);
      button.setAttribute('aria-label', button.title);
    }
    position();
    notify();
  }

  function notify() {
    if (typeof options.onChange === 'function') options.onChange(value());
  }

  function close() {
    const pop = document.getElementById('cpModelPop');
    const button = document.getElementById('cpModelBtn');
    if (pop) {
      finishEffortPointer();
      const card = pop.querySelector?.('.cp-effort-card');
      card?.classList.remove('is-hovering', 'is-thumb-hover');
      pop.hidePopover?.();
      pop.classList.remove('show');
    }
    if (button) button.setAttribute('aria-expanded', 'false');
  }

  async function toggle() {
    const pop = document.getElementById('cpModelPop');
    const button = document.getElementById('cpModelBtn');
    if (!pop || !button) return;
    const opening = !pop.classList.contains('show');
    close();
    if (!opening) return;
    searchQuery = '';
    nativeView = 'effort';
    const row = runtime();
    if (directoryMode(row)) {
      const selected = state(row.id);
      if (activeScope !== loadContext(row).key ||
          !loading && !managedIssue(selected) && (selected.modelName || !selected.unavailable)) void refresh(true);
      pop.classList.add('show');
      pop.showPopover?.();
      button.setAttribute('aria-expanded', 'true');
      render();
      focusManagedPicker(pop);
      return;
    }
    const pending = runtime().id === 'codex' && loading?.scope === loadContext().key ? loading.promise : refresh(true);
    pop.classList.add('show');
    pop.showPopover?.();
    button.setAttribute('aria-expanded', 'true');
    position();
    pop.setAttribute('aria-busy', 'true');
    const empty = pop.querySelector?.('.cp-model-empty');
    if (empty && !empty.hidden) empty.textContent = tx('正在加载模型…');
    await pending;
    pop.setAttribute('aria-busy', 'false');
    if (pop.classList.contains('show')) pop.querySelector?.(runtime().id === 'codex' ? '[data-native-list]' : 'input')?.focus();
  }

  function focusManagedPicker(pop) {
    (pop.querySelector?.('input[type="search"]') ||
      pop.querySelector?.('[data-native-list]') || pop.querySelector?.('[data-model-retry]') || pop.querySelector?.('[data-model-close]'))?.focus();
  }

  function bind(config) {
    const hadModelBridge = typeof options.api === 'function';
    options = config || {};
    const button = document.getElementById('cpModelBtn');
    const pop = document.getElementById('cpModelPop');
    if (!button || !pop || button.dataset.modelPickerBound === '1') return;
    // Keep theme inheritance while escaping sidebar stacking and overflow clips.
    pop.setAttribute('popover', 'manual');
    button.dataset.modelPickerBound = '1';
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      toggle();
    });
    pop.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (event.target.closest('[data-model-close]')) { close(); button.focus?.(); return; }
      if (event.target.closest('[data-model-retry]')) {
        const scope = loadContext().key;
        if (managedLoadState === 'loading') return;
        await refresh(true, true);
        if (scope === loadContext().key && pop.classList.contains('show')) focusManagedPicker(pop);
        return;
      }
      if (event.target.closest('[data-native-list]')) {
        nativeView = 'models'; searchQuery = ''; render();
        if (nativeRetryable && !loading) void refresh(true);
        pop.querySelector?.('input[type="search"]')?.focus(); return;
      }
      if (event.target.closest('[data-native-back]')) {
        nativeView = 'effort'; searchQuery = ''; render();
        pop.querySelector?.('[data-native-list]')?.focus(); return;
      }
      if (event.target.closest('[data-effort-reset]')) {
        chooseEffort(defaultEffort(selectedEffortModel(state(runtime().id)))); return;
      }
      const thinkingToggle = event.target.closest('[data-thinking-toggle]');
      if (thinkingToggle) {
        const selected = state(runtime().id);
        const picked = pickedModel(selected) || (selected.modelName ? null : enterpriseModels[0]);
        const info = toggleProfile(picked);
        if (info.supported && info.canDisable) {
          global.ComposeDirectoryPreferences?.selectionCommitted?.();
          selected.thinkingLevel = selected.thinkingLevel && selected.thinkingLevel !== 'off' ? 'off' : info.onLevel;
          render();
          notify();
        }
        return;
      }
      const model = event.target.closest('[data-model]');
      if (model) {
        // Provider names double as locale keys: the DOM attribute stores the
        // encoded form so the raw key never appears in markup; decode on click.
        chooseModel(model.getAttribute('data-model'), model.getAttribute('data-model-provider') ? decodeURIComponent(model.getAttribute('data-model-provider')) : null);
        if (sharedEffort(runtime())) pop.querySelector?.('[data-native-list]')?.focus();
        else close();
        return;
      }
      const nativeModel = event.target.closest('[data-native-model]');
      if (nativeModel) {
        chooseModel(nativeModel.getAttribute('data-native-model'));
        pop.querySelector?.('[data-native-list]')?.focus();
        return;
      }
    });
    pop.addEventListener('input', (event) => {
      if (event.target.matches('[data-effort-slider]')) {
        const levels = effortChoices(selectedEffortModel(state(runtime().id)));
        chooseEffort(levels[Number(event.target.value)]); return;
      }
      if (!event.target.matches('input[type="search"]')) return;
      searchQuery = event.target.value;
      filterModels(pop);
      position();
    });
    pop.addEventListener('pointermove', previewEffort);
    pop.addEventListener('pointerover', previewEffort);
    pop.addEventListener('pointerout', leaveEffort);
    pop.addEventListener('pointerdown', (event) => {
      const slider = event.target.closest?.('[data-effort-slider]');
      if (!slider || slider.disabled || event.button !== 0) return;
      const card = slider.closest('.cp-effort-card');
      card.dataset.pointerId = String(event.pointerId);
      card.classList.add('is-pressed');
      slider.setPointerCapture(event.pointerId);
    });
    pop.addEventListener('pointerup', finishEffortPointer);
    pop.addEventListener('pointercancel', finishEffortPointer);
    pop.addEventListener('lostpointercapture', finishEffortPointer);
    pop.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
      if (event.key === 'Escape') {
        if ((runtime().id === 'codex' || sharedEffort(runtime())) && nativeView === 'models') {
          event.preventDefault(); event.stopPropagation(); nativeView = 'effort'; searchQuery = ''; render();
          pop.querySelector?.('[data-native-list]')?.focus(); return;
        }
        event.preventDefault(); event.stopPropagation(); close(); button.focus?.(); return;
      }
      global.WorkComposer.handleModelListKey(event, pop, '.cp-mrow:not([hidden]):enabled');
    });
    // Initial preference paint can already have started discovery before bind.
    // Reuse that request; a newly mounted draft with no pending load still
    // refreshes the directory to pick up settings changed elsewhere.
    // Native discovery needs the bridge first supplied by bind.
    offModels?.();
    offModels = api()?.onModelsChanged?.(() => { void refresh(true); }) || null;
    const needsNativeBridge = (runtime().id === 'codex' || sharedEffort(runtime())) && !hadModelBridge;
    refresh(needsNativeBridge || loading?.scope !== loadContext().key);
  }

  function refresh(force, refreshManaged = false) {
    const row = runtime();
    const context = loadContext(row);
    if (activeScope !== context.key) {
      cancelReplacement?.();
      if (activeOwner !== context.owner) {
        if (activeOwner) states.clear();
        managedAuthorizationLost = false;
      }
      activeOwner = context.owner;
      activeScope = context.key;
      discovery = 'checking';
      enterpriseModels = [];
      enterpriseDefaultErrors = {}; imageModels = []; enterpriseLoaded = false;
      managedCatalogUnavailable = false; localCatalogUnavailable = false; vendorCatalogUnavailable = false; managedLoadState = 'idle';
      global.clearTimeout?.(updateTimer);
      nativeLoading = false;
      nativeModels = []; nativeCatalogAvailable = false; nativeDefaultAvailable = false; nativeReason = ''; nativeRetryable = false; nativeLoaded = '';
      nativeView = 'effort';
      close();
    }
    if (activeRuntime !== row.id) {
      activeRuntime = row.id;
      close();
      notify();
    }
    render();
    // Layout and permission updates all refresh this control. They must await
    // the first request, not replace it with an ever-later model lookup.
    if (!force && loading?.scope === context.key) return loading.promise;
    const changed = signalLoadChange;
    loadChanged = new Promise(resolve => { signalLoadChange = resolve; });
    const sequence = ++loadSeq;
    const promise = load(Boolean(force), row, sequence, context.key, refreshManaged).finally(() => {
      if (loading?.promise === promise) loading = null;
    });
    loading = { scope: context.key, promise };
    loadPromise = promise;
    changed?.();
    return loadPromise;
  }

  function retryUnavailableNativeCatalog() {
    if (runtime().id !== 'codex' || cloud() || activeScope !== loadContext().key || loading ||
        !nativeRetryable || nativeCatalogAvailable || nativeDefaultAvailable) return;
    const selected = state('codex');
    if (!selected.modelName || selected.unavailable) return refresh(true);
  }

  async function ready() {
    if (!loadPromise || activeScope !== loadContext().key) refresh();
    let pending;
    do {
      pending = loadPromise;
      await Promise.race([pending, loadChanged]);
      if (activeScope !== loadContext().key) refresh();
    } while (pending !== loadPromise);
    const row = runtime(), selected = state(row.id);
    if (selected.unavailable || selected.catalogUnavailable) return false;
    if (directoryMode(row)) {
      return enterpriseLoaded && (!managedAuthorizationLost || pickedModel(selected)?.modelSource === 'vendor') &&
        (enterpriseModels.some(item => item.name === selected.modelName) || managedImageAvailable(row, selected.modelName));
    }
    if (row.id === 'codex' && !cloud()) return Boolean(selected.modelName || usingCodexDefault(selected));
    return true;
  }

  function value() {
    const row = runtime();
    const selected = state(row.id);
    if (cloud()) {
      // Cloud sessions resolve their model through the same Hub proxy, so the
      // picked row's providerId must travel with the name: identical names
      // across providers would otherwise send with the wrong provider ticket.
      const picked = directoryMode(row) ? pickedModel(selected) : null;
      return { modelName: directoryMode(row) && !vendorRef(selected.modelName) ? selected.modelName : '',
        providerId: picked?.providerId || '',
        reasoningEffort: '', thinkingLevel: '' };
    }
    if (row.id === 'codex') {
      return { modelName: selected.modelName, reasoningEffort: selected.reasoningEffort };
    }
    if (directoryMode(row)) {
      const picked = pickedModel(selected) || (selected.modelName ? null : enterpriseModels[0]);
      if (sharedEffort(row)) {
        const vendor = picked?.modelSource === 'vendor';
        const level = effortChoices(selectedEffortModel(selected)).includes(selected[effortKey(selected)]) ? selected[effortKey(selected)] : '';
        return { modelName: selected.modelName, providerId: vendor ? '' : picked?.providerId || '',
          reasoningEffort: vendor ? level : '', thinkingLevel: vendor ? '' : level };
      }
      const info = toggleProfile(picked);
      const level = !info.supported ? '' : info.canDisable ? selected.thinkingLevel : fixedThinkingLevel(info, selected.thinkingLevel);
      return { modelName: selected.modelName, providerId: picked?.providerId || '', reasoningEffort: '', thinkingLevel: level };
    }
    return { modelName: '', reasoningEffort: '' };
  }

  function resetSelection(localOnly) {
    cancelReplacement?.();
    preparedCatalog = null;
    if (localOnly) {
      for (const key of states.keys()) if (key.startsWith('local:')) states.delete(key);
    } else states.clear();
    activeScope = ''; activeRuntime = '';
    // Directory changes supersede local lookups without discarding this draft's cloud choice.
    return refresh(true);
  }
  const resetNewDraft = () => resetSelection(false);
  const resetDirectory = () => resetSelection(true);

  async function restoreSelection(saved, isCurrent = () => true) {
    const row = runtime(), context = loadContext().key;
    if (row.id !== saved.adapterId || !isCurrent()) return false;
    await refresh();
    if (!isCurrent() || context !== loadContext().key) return false;
    const selected = state(row.id);
    selected.modelName = String(saved.modelName || (row.id === 'codex' && !cloud() && nativeModels[0]?.id) || '');
    selected.reasoningEffort = String(saved.reasoningEffort || '');
    selected.thinkingLevel = String(saved.thinkingLevel || '');
    // The saved pair carries the provider identity too: without it pickedModel
    // falls back to a name-only match and paints another twin row's label.
    selected.providerId = String(saved.providerId || '');
    selected.providerName = String(saved.providerName || '');
    selected.directoryPreference = true;
    selected.modelChosen = false;
    selected.useSwitchDefault = false;
    delete selected.choice; delete selected.carriedChoice;
    if (!cloud() && row.vendorModels && vendorRef(selected.modelName)?.id && !pickedModel(selected)?.reasoningLevels?.length) {
      const name = selected.modelName;
      await refresh(true);
      if (!isCurrent() || context !== loadContext().key || selected.modelName !== name) return false;
      selected.reasoningEffort = String(saved.reasoningEffort || '');
    }
    if (directoryMode(row)) {
      if (!enterpriseLoaded || managedAuthorizationLost && !vendorRef(selected.modelName)) { selected.catalogUnavailable = true; render(); notify(); return false; }
      clearStaleManagedSelection(row);
    } else if (row.id === 'codex' && !cloud()) {
      selected.unavailable = Boolean(selected.modelName && nativeCatalogAvailable && !modelById(selected.modelName));
      if (!selected.unavailable && nativeCatalogAvailable) reconcileEffort(selected);
    } else selected.unavailable = Boolean(selected.modelName);
    render(); notify();
    return !selected.unavailable && !selected.catalogUnavailable;
  }

  function releasePreference() {
    for (const selected of states.values()) delete selected.directoryPreference;
  }

  function modelReadiness() {
    const row = runtime();
    if (activeScope !== loadContext(row).key) return 'checking';
    const selected = state(row.id);
    if (!directoryMode(row)) {
      if (cloud() || row.id !== 'codex') return 'native';
      if (discovery === 'loaded' && selected.unavailable) return 'choose';
      return discovery === 'loaded' && modelById(selected.modelName) ? 'ready' : 'native';
    }
    if (discovery !== 'loaded') return discovery;
    if (selected.catalogUnavailable) return 'unknown';
    if (!selected.unavailable && selected.modelName) return 'ready';
    if (managedCatalogUnavailable) return 'unknown';
    return enterpriseModels.length || (!cloud() && row.id === 'pi' && imageModels.length) ? 'choose' : 'empty';
  }

  global.ComposeModelPicker = { sourceLabel, modelPresentation, eligibleManagedRow, combinedCatalog, effortModel, bind, close, refresh, ready, retryUnavailableNativeCatalog, value, prepareRuntimeSwitch, modelReadiness, resetNewDraft, resetDirectory, restoreSelection, releasePreference,
    unavailableReason: () => {
      const row = runtime(), selected = state(row.id);
      if (row.id === 'codex' && !cloud()) return nativeReason;
      return directoryMode(row) ? tx(managedIssue(selected) || (!selected.modelName && selected.unavailable ? '暂无可用模型' : '')) : '';
    },
    hasManualChoice: () => state(runtime().id).modelChosen,
    usesSwitchDefault: () => state(runtime().id).useSwitchDefault === true,
    nativeEffort: { html: effortCard, paint: paintEffortCard, levels: effortChoices, defaultLevel: defaultEffort },
    label: () => currentLabel(runtime(), state(runtime().id)) };
  const scopeChanged = () => {
    if (activeScope && activeScope !== loadContext().key) void refresh();
  };
  global.addEventListener?.('soduwork-data-scope-changed', scopeChanged);
  global.addEventListener?.('soduwork-device-auth', scopeChanged);
  // Hubs without model-change push still converge while the composer is visible.
  const refreshVisibleModels = () => {
    const button = document.getElementById('cpModelBtn');
    const visible = button?.getClientRects?.().length || document.getElementById('cpInput')?.getClientRects?.().length;
    if (visible && document.visibilityState !== 'hidden' && !loading) {
      void global.ComposeRuntime?.refreshAccess?.();
      void refresh(true);
    }
  };
  global.addEventListener?.('focus', refreshVisibleModels);
  global.setInterval?.(refreshVisibleModels, 60000);
  global.addEventListener?.('resize', position);
  if (typeof module !== 'undefined' && module.exports) module.exports = global.ComposeModelPicker;
})(typeof window !== 'undefined' ? window : globalThis);
