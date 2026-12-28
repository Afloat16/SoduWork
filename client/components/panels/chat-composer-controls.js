/* Composer controls only; messages and the send pipeline remain owned by NativeChat. */
(function (global) {
  'use strict';
  const esc = value => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const tx = value => global.SoduWorkI18n?.translateText?.(value) || value;
  function create(el, options) {
    const lifecycle = new AbortController();
    const on = (target, type, handler, capture = false) => target.addEventListener(type, handler, { capture, signal: lifecycle.signal });
    const queue = el.querySelector('#nchatQueue'), wrap = el.querySelector('#nchatModel');
    const button = wrap.querySelector('button'), pop = wrap.querySelector('.nmodel-pop');
    pop.setAttribute('popover', 'manual');
    const thinkingDot = wrap.querySelector('.nmodel-thinking-dot');
    let drag = null, generation = 0, rows = [], selecting = false, lastAdapter = '', lastIdentity = '';
    let nativeModels = [], nativeView = 'effort', effortEpoch = 0, pendingEffort = null, effortPreview = null, effortRequest = null, modelRequest = null;
    let nativeReason = '', nativeRetryable = false, nativeDefaultAvailable = false;
    const effortView = () => global.ComposeModelPicker?.nativeEffort;
    let modelRuntime, choiceVersion = 0;
    const vendorRef = name => global.SoduWorkModelChoice?.parseVendorModelRef?.(name);
    const sharedMode = state => modelRuntime?.id === state.adapterId && !state.cloudHandoff &&
      (modelRuntime.vendorModels === true || (Array.isArray(modelRuntime.managedReasoning) && modelRuntime.managedReasoning.length > 0) ||
        state.adapterId === 'pi' && (state.draftOnly ? pickedModelRow(state.selection || {}, state.model)?.reasoningLevels?.length :
          state.thinking?.supported && state.thinking.adjustable !== false && state.thinking.levels?.length)) && Boolean(effortView());
    const usesCard = state => nativeMode(state) || sharedMode(state);
    const nativeMode = state => state.adapterId === 'codex' && !state.cloudHandoff && Boolean(effortView());
    let catalogScope = '', lastScope = '', catalogLoads = 0, catalogFlight = null, catalogVersion = 0;
    let catalogState = { scope: '', status: 'idle', reason: '' };
    // Account-mode runtimes own their model list. Codex enumerates it from a
    // local cache; custom ACP agents cannot be enumerated client-side at all.
    // An empty account directory is a read limitation, not an absence of
    // usable models — the Agent's own default still answers — so Send must
    // stay available for those scopes. Holds the last scope that resolved to
    // an account-mode runtime read locally (cloud handoff keeps fail-closed).
    let catalogNativeScope = '';
    let historyReadScope = '';
    const savedChoice = state => Boolean(state.devicePreview && (state.archivedModelName || state.deviceModelSelected) && state.selection?.name);
    const localChoice = state => {
      const name = state.selection?.name || '';
      return state.selection?.model?.localOnly || (global.SoduWorkModelChoice?.imageChoice(name)?.name || name).startsWith('local:');
    };
    const MODEL_WAIT_MS = 12000;
    const modelErrors = new WeakSet();
    const automaticSelections = new WeakMap();
    const modelError = (code, message) => {
      const error = Object.assign(new Error(tx(message)), { code });
      modelErrors.add(error); return error;
    };
    const catalogError = () => modelError('MODEL_CATALOG_UNAVAILABLE', '模型列表暂时无法读取，请检查连接或模型配置后重试；输入已保留。');
    const selectionTimeout = () => modelError('MODEL_SELECTION_UNCONFIRMED', '模型切换尚未确认，请稍候重试；当前请求仍在确认中，输入已保留。');
    function bounded(promise, deadline, timeoutError, expired) {
      let timer;
      return Promise.race([Promise.resolve(promise), new Promise((_, reject) => {
        timer = global.setTimeout(() => { expired?.(); reject(timeoutError()); }, Math.max(0, deadline - Date.now()));
      })]).finally(() => global.clearTimeout(timer));
    }
    function supersedeCatalog() {
      if (catalogFlight && !catalogFlight.done) {
        catalogFlight.invalidated = true;
        catalogFlight.wake();
      }
    }
    const modelScope = (state = options.state()) => {
      return JSON.stringify([global.SoduWorkAPI?.taskStorageKey?.('ops') || '',
        state.ref || 'draft:' + state.draftId, state.adapterId || 'pi', state.cloudHandoff?.phase || '']);
    };
    function modelCatalogState() {
      const state = options.state(), selected = state.selection?.model || state.model;
      const name = state.selection?.name || selected?.id || '';
      const current = catalogState.scope === modelScope() ? catalogState : { status: 'idle', reason: '' };
      if (missingChoice(state)) return { status: current.status, reason: tx('模型不存在'), blocked: true, missing: true };
      const accountDefault = catalogNativeScope === modelScope();
      return { status: current.status, reason: current.reason,
        blocked: state.adapterId !== 'codex' && !accountDefault && (!name || selected?.unavailable === true) &&
          ['loading', 'empty', 'error'].includes(current.status) };
    }
    function paintCatalogStatus() {
      if (catalogState.scope !== modelScope() || catalogState.status === 'ready') return false;
      const listNode = !pop.hidden && pop.querySelector('.nmodel-options');
      if (!listNode) return false;
      const loading = catalogState.status === 'loading';
      listNode.setAttribute('aria-busy', String(loading));
      // Revalidating the same list should keep the user's scroll and keyboard focus.
      if (loading && catalogScope === modelScope() && listNode.querySelector('[data-model-name]')) return true;
      listNode.innerHTML = '<p class="nmodel-message" role="status">' + esc(catalogState.reason) + '</p>' +
        (['empty', 'error'].includes(catalogState.status)
          ? '<button type="button" data-model-retry>' + esc(tx('重新加载')) + '</button>' : '');
      positionModels();
      return true;
    }
    function catalogChanged(flight, status, reason = '') {
      if (lifecycle.signal.aborted || flight.scope !== modelScope() || flight.version !== catalogVersion) return;
      catalogState = { scope: flight.scope, status, reason: status === 'ready' ? '' : tx(reason) };
      options.catalogChanged?.(modelCatalogState());
      paintCatalogStatus();
    }
    let verifiedModel;
    const chosenName = state => state.selection?.name || state.selection?.model?.id || state.model?.id || '';
    const chosenProvider = state => state.selection?.providerId || (state.selection?.model || state.model)?.providerId || '';
    const boundChoice = state => Boolean(chosenName(state) && (state.ref || state.devicePreview || state.deviceModelSelected));
    // A late snapshot or reappearing directory row cannot implicitly confirm a replacement.
    let missingKey = '';
    const choiceKey = state => JSON.stringify([modelScope(state), chosenName(state), chosenProvider(state)]);
    const missingChoice = state => (state.selection?.model || state.model)?.missing === true ||
      Boolean(missingKey && missingKey === choiceKey(state));
    const reusableModel = state => verifiedModel && !catalogLoads && !missingChoice(state) && verifiedModel.scope === modelScope() &&
      verifiedModel.name === chosenName(state) && verifiedModel.provider === chosenProvider(state) && !(state.selection?.model || state.model)?.unavailable &&
      Date.now() < verifiedModel.expiresAt;
    function hasLocalChoice(catalog, runtime, name, provider) {
      const image = global.SoduWorkModelChoice?.imageChoice(name);
      const rows = image ? catalog?.mediaUsable?.image : catalog?.usable;
      return rows?.some(row => row.localOnly === true && row.available !== false && !row.unavailable &&
        row.name === (image?.name || name) && (!provider || row.providerId === provider) &&
        (!image || runtime.id === 'pi' && row.providerId === image.providerId) &&
        global.ComposeModelPicker?.eligibleManagedRow?.(runtime, row) !== false);
    }
    // Missing credentials and runtime filters can hide configured models from
    // usable rows. Check the definitions before concluding a binding is gone.
    function configuredChoice(catalog, name, provider) {
      const image = global.SoduWorkModelChoice?.imageChoice(name);
      const target = image?.name || name, owner = image?.providerId || provider;
      const local = target.startsWith('local:');
      const normalize = value => local ? value?.replace(/^device:/, '') : value;
      const matches = (row, fallback) => {
        const id = row.providerId || fallback;
        if (owner && id && normalize(id) !== normalize(owner)) return false;
        return [row.id, row.name, row.selectionName].includes(target) ||
          local && row.localOnly && id && row.name && target === 'local:' + normalize(id) + ':' + encodeURIComponent(row.name);
      };
      return [catalog.usable, catalog.mediaUsable?.image, catalog.myModels].some(items =>
        items?.some(row => matches(row))) || catalog.providers?.some(source =>
        source.modelDefs?.some(row => matches(row, source.id)));
    }
    function admitOnCatalogTimeout(flight, requestedChoice) {
      const state = options.state(), selection = state.selection, model = selection?.model;
      if (flight !== catalogFlight || flight.invalidated || flight.scope !== modelScope() || lifecycle.signal.aborted ||
          flight.runtime?.modelMode !== 'managed' || flight.runtime.id !== state.adapterId ||
          !state.ref || state.draftOnly || state.devicePreview || state.devicePage || state.restoringHistory ||
          state.readOnlyHistory || state.cloudHandoff || state.runtimeSwitching || modelRequest || selecting || effortRequest ||
          requestedChoice !== choiceVersion || !selection?.name || !model?.id || selection.pending || model.unavailable || missingChoice(state) ||
          vendorRef(selection.name) || model.modelSource === 'vendor' ||
          selection.name !== flight.name || chosenProvider(state) !== flight.provider) return false;
      if (localChoice(state)) {
        const reference = global.SoduWorkModelChoice?.imageChoice(selection.name)?.name || selection.name;
        if (!flight.localConfirmed || !model.localOnly || model.historicalLocal || model.id !== reference) return false;
      }
      // Let an open picker finish loading, but never automatically switch the
      // model underneath a send already admitted on this directory read.
      flight.admittedOnTimeout = true;
      return true;
    }
    const meta = el.querySelector('#nchatMeta');
    let contextPinned = false;
    const sessionControls = global.ChatSessionControls?.create(el, options);
    const runtimePicker = global.ChatRuntimePicker?.create(el, options);
    function positionContext() {
      if (!meta || !meta.classList.contains('show-detail')) return;
      const hint = meta.querySelector('.nctx-pop');
      if (!hint) return;
      const anchor = meta.getBoundingClientRect(), width = hint.offsetWidth;
      const center = anchor.left + anchor.width / 2;
      const left = Math.max(12, Math.min(global.innerWidth - width - 12, center - width / 2));
      meta.style.setProperty('--ctx-shift', (left + width / 2 - center) + 'px');
    }
    function showContext() {
      if (!meta) return;
      meta.classList.add('show-detail'); meta.setAttribute('aria-expanded', 'true'); positionContext();
    }
    function closeContext() {
      contextPinned = false;
      if (meta) { meta.classList.remove('show-detail'); meta.setAttribute('aria-expanded', 'false'); }
    }
    if (meta) {
      // A custom tooltip replaces the browser title, including keyboard/touch access.
      meta.removeAttribute('title'); meta.setAttribute('aria-describedby', 'nchatContextHint');
      meta.setAttribute('aria-expanded', 'false');
      on(meta, 'mouseenter', showContext);
      on(meta, 'mouseleave', () => { if (!contextPinned) closeContext(); });
      on(meta, 'focus', showContext);
      on(meta, 'blur', () => { if (!contextPinned) closeContext(); });
      on(meta, 'click', event => {
        event.stopPropagation();
        if (contextPinned) closeContext();
        else { contextPinned = true; showContext(); }
      });
      on(global, 'resize', positionContext);
    }
    function close(focus) {
      generation++; pop.hidePopover?.(); pop.hidden = true; pop.classList.remove('show'); button.setAttribute('aria-expanded', 'false');
      if (focus) button.focus();
    }
    function positionModels() {
      if (pop.hidden) return;
      const anchor = button.getBoundingClientRect();
      const above = anchor.top - 24;
      // Use the viewport when a tall composer leaves too little room above its toolbar.
      pop.style.maxHeight = Math.max(160, Math.min(560, above >= 260 ? above : global.innerHeight - 24)) + 'px';
      const width = pop.offsetWidth, height = pop.offsetHeight;
      const left = Math.max(12, Math.min((anchor.left + anchor.right - width) / 2, global.innerWidth - 12 - width));
      pop.style.left = left + 'px';
      pop.style.setProperty?.('--model-anchor-x', Math.max(16, Math.min(width - 16, (anchor.left + anchor.right) / 2 - left)) + 'px');
      pop.style.top = Math.max(12, Math.min(anchor.top - 9 - height, global.innerHeight - 12 - height)) + 'px';
    }
    on(global, 'resize', positionModels);
    function renderThinking(state) {
      const panel = pop.querySelector('.nmodel-thinking');
      if (!panel) return;
      const thinking = state && state.thinking || {};
      const supported = Boolean(thinking.supported && !missingChoice(state));
      const canDisable = supported && thinking.canDisable !== false;
      const enabled = Boolean(supported && thinking.enabled);
      const toggle = panel.querySelector('[data-thinking-toggle]');
      const label = panel.querySelector('[data-thinking-label]');
      const hint = panel.querySelector('[data-thinking-hint]');
      if (toggle) {
        const hadFocus = document.activeElement === toggle;
        toggle.disabled = !supported || !canDisable || Boolean(effortRequest);
        // Keep keyboard focus in the picker when Chromium blurs a newly disabled control.
        if (hadFocus && toggle.disabled && !pop.hidden) pop.querySelector('[data-model-search], [data-model-close]')?.focus();
        toggle.setAttribute('aria-checked', enabled ? 'true' : 'false');
        toggle.classList.toggle('is-on', enabled);
      }
      if (label) label.textContent = !supported
        ? tx(state.adapterId && state.adapterId !== 'pi' ? '由底座自身管理' : '当前模型不提供可控思考')
        : tx(!canDisable ? '已开启 · 模型固定思考' : (enabled ? '已开启' : '已关闭'));
      if (hint) hint.textContent = !supported
        ? '切换到支持推理的模型后可使用'
        : (!canDisable ? '当前模型始终开启思考，不支持关闭'
          : '只对后续发送的消息生效，不会中断当前轮次');
    }
    // Image rows encode their provider in the picker key. Live Pi snapshots
    // also expose it on the model, while the picker sends only the key.
    const rowProvider = row => row.providerId || global.SoduWorkModelChoice?.imageChoice(row.name)?.providerId;
    function pickedModelRow(selection, fallbackModel) {
      const model = selection.model || fallbackModel;
      const selected = model?.selectionName || selection.name || model?.id;
      if (!selected) return null;
      const provider = selection.providerId || model?.providerId;
      const candidates = rows.filter(row => (row.name === selected || row.rawName === selected || row.historyAlias === selected) &&
        (!provider || rowProvider(row) === provider));
      if (candidates.length === 1) return candidates[0];
      const labeled = candidates.filter(row => row.label === model?.label);
      return labeled.length === 1 ? labeled[0] : null;
    }
    function render() {
      if (options.state().readOnlyHistory) { close(false); return; }
      sessionControls?.render(); runtimePicker?.render();
      const state = options.state(), selection = state.selection || {};
      global.SoduWorkQuotaNotice?.modelChanged?.(selection.model || state.model, state.adapterId || 'pi', el);
      const identity = state.ref || (state.draftOnly ? 'draft:' + state.draftId : '');
      const scope = modelScope();
      if (lastScope !== scope && historyReadScope) { historyReadScope = ''; supersedeCatalog(); }
      if (lastScope !== scope || lastIdentity !== identity || lastAdapter !== state.adapterId || state.runtimeSwitching) {
        close(false); rows = []; modelRuntime = null; nativeModels = []; nativeReason = ''; nativeRetryable = false; nativeDefaultAvailable = false; nativeView = 'effort'; effortEpoch++; pendingEffort = null; effortPreview = null; effortRequest = null; modelRequest = null; selecting = false;
        pop.removeAttribute('aria-busy');
        catalogState = { scope, status: 'idle', reason: '' }; options.catalogChanged?.(modelCatalogState());
      }
      lastScope = scope;
      lastIdentity = identity;
      lastAdapter = state.adapterId;
      const selectedName = selection.name || selection.model?.id || state.model?.id || '';
      const updated = catalogScope === modelScope() && pickedModelRow(selection, state.model);
      const selectedModel = selection.model || (!selection.name || selection.name === state.model?.id ? state.model : null);
      const missing = missingChoice(state);
      if (missing) missingKey = choiceKey(state);
      const deferName = state.deferHistoryModelName && !updated?.label && !state.historyModelLabel &&
        !selectedModel?.unavailable && ['idle', 'loading'].includes(catalogState.status);
      let label = selectedModel?.unavailable ? selectedModel.label : updated?.label || state.historyModelLabel;
      label ||= selectedModel?.label || selectedName;
      if (missing) label = tx('模型不存在');
      else if (deferName || !label && (state.restoringHistory || state.historyModelPending)) label = tx('正在加载…');
      else if (!label) label = nativeMode(state) && nativeDefaultAvailable ? 'Codex 默认' : tx('选择模型');
      if (!missing && savedChoice(state) && selectedModel?.unavailable && !localChoice(state))
        label += global.SoduWorkI18n?.translateText?.('（已保存，当前不可用）') || '（已保存，当前不可用）';
      const account = vendorRef(label);
      if (account) label = account.id || tx('使用底座账号默认模型');
      button.querySelector('span').textContent = label;
      button.classList?.toggle?.('is-restoring-choice', Boolean(state.restoringHistory));
      button.title = missing ? label : nativeMode(state) && nativeReason || '模型：' + label + ' · 用于之后发送的消息';
      button.setAttribute('aria-label', button.title);
      // New drafts can choose a model immediately. History needs its own live handle first.
      button.disabled = Boolean(!state.ref && !state.draftOnly || state.runtimeSwitching || state.cloudHandoff && state.cloudHandoff.phase !== 'committed');
      if (state.cloudHandoff && state.cloudHandoff.phase !== 'committed') { button.title = '请先完成云端交接'; if (!pop.hidden) close(false); }
      if (thinkingDot) {
        thinkingDot.hidden = missing || !Boolean(state.thinking && state.thinking.enabled);
        thinkingDot.title = thinkingDot.hidden ? '' : '思考模式已开启';
      }
      if (meta) meta.hidden = selection.model?.modality === 'image';
      if (!pop.hidden) {
        if (usesCard(state) && nativeView === 'effort' && pop.querySelector('.cp-effort-card')) paintNativeEffort(state);
        else renderThinking(state);
      }
      if ((state.devicePage || state.historyModelPending || missing) && pop.hidden) {
        // The saved badge needs no model list. Picker and send paths still
        // verify availability and the current account's selection.
        options.catalogChanged?.(modelCatalogState());
        return;
      }
      if (savedChoice(state) && state.adapterId !== 'codex') {
        if (!localChoice(state) && historyReadScope !== scope) {
          historyReadScope = scope; void loadModels();
        }
      } else if ((!selectedName || selectedModel?.unavailable) && (state.adapterId !== 'codex' || nativeMode(state) && !state.restoringHistory && !state.runtimeSwitching && identity) &&
          !catalogLoads && catalogScope !== scope && catalogState.status === 'idle') void loadModels();
      options.catalogChanged?.(modelCatalogState());
    }
    function activeEffortModel(state = options.state()) {
      if (missingChoice(state)) return null;
      if (nativeMode(state)) return nativeModels.find(row => row.id === chosenName(state));
      const model = pickedModelRow(state.selection || {}, state.model);
      if (model && !state.draftOnly && state.adapterId === 'pi' && state.thinking?.supported)
        return { ...model, reasoningLevels: state.thinking.levels, defaultReasoning: state.thinking.defaultLevel || 'off' };
      return model;
    }
    function nativeSelection(state) {
      if (missingChoice(state)) return { modelName: '', reasoningEffort: '' };
      const model = activeEffortModel(state);
      const effective = effortPreview?.epoch === effortEpoch ? effortPreview.level : state.thinking?.level;
      return { modelName: chosenName(state), reasoningEffort: effective && (!sharedMode(state) || effortView().levels(model).includes(effective))
        ? effective : effortView()?.defaultLevel?.(model) || '' };
    }
    function paintNativeEffort(state = options.state()) {
      const selected = nativeSelection(state);
      effortView()?.paint(pop, selected, activeEffortModel(state));
    }
    function modelHeader(back = false) {
      return '<header class="nmodel-header">' +
        (back ? '<button type="button" data-native-back aria-label="' + esc(tx('返回推理设置')) + '"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 4-6 6 6 6"/></svg></button>' : '') +
        '<label class="nmodel-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>' +
        '<input type="search" data-model-search aria-label="' + esc(tx('搜索模型')) + '" placeholder="' + esc(tx('搜索模型')) + '"></label>' +
        '<span class="model-count"></span><button type="button" data-model-close aria-label="' + esc(tx('关闭模型选择')) + '"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></header>';
    }
    function renderNativeEffort() {
      const state = options.state();
      const missing = missingChoice(state);
      if (missing) nativeView = 'models';
      pop.classList.add('cp-modelpop', 'show'); pop.dataset.modelView = nativeView;
      if (nativeView === 'models') {
        pop.innerHTML = modelHeader(!missing) +
          '<div class="nmodel-options" role="listbox" aria-label="可用模型"></div>';
        list();
        if (missing) pop.querySelector('[data-model-search]')?.focus({ preventScroll: true });
        if (nativeReason && !nativeMode(state)) pop.querySelector('.nmodel-options')?.insertAdjacentHTML?.('afterend',
          '<p class="cp-native-note is-warning" role="status">' + esc(nativeReason) + '</p>');
      } else {
        const selected = nativeSelection(state), model = activeEffortModel(state);
        pop.innerHTML = (nativeReason ? '<p class="cp-native-note is-warning" role="status">' + esc(nativeReason) + '</p>' : '') + effortView().html(selected, model, nativeDefaultAvailable && !selected.modelName, nativeMode(state) ? '选择 Codex 模型' : '选择模型');
        paintNativeEffort(state);
      }
      positionModels();
    }
    function chooseNativeEffort(level) {
      const state = options.state(), model = activeEffortModel(state);
      if (!usesCard(state) || state.runtimeSwitching || selecting || !effortView().levels(model).includes(level)) return;
      choiceVersion++;
      const epoch = effortEpoch, ref = state.ref, adapter = state.adapterId;
      pendingEffort = { level, ref, epoch }; effortPreview = { level, epoch }; paintNativeEffort(state);
      if (effortRequest) return;
      const request = (async () => {
        let accepted = true;
        while (pendingEffort && epoch === effortEpoch) {
          const next = pendingEffort; pendingEffort = null;
          try {
            const result = state.draftOnly ? options.draft.selectThinking(next.level, effortView().levels(model))
              : await global.soduWorkAPI.conversationSession.setThinking(next.ref, next.level);
            if (epoch !== effortEpoch || ref !== options.state().ref || adapter !== options.state().adapterId) return false;
            if (!result?.ok) { accepted = false; pendingEffort = null; options.say(result?.reason || '推理强度更新未完成，请重试'); break; }
            options.thinkingChanged?.(result.thinking);
          } catch (_) {
            if (epoch !== effortEpoch || ref !== options.state().ref || adapter !== options.state().adapterId) return false;
            accepted = false; pendingEffort = null; options.say('推理强度更新未完成，请重试'); break;
          }
        }
        return accepted;
      })().finally(() => {
        if (effortRequest === request) effortRequest = null;
        if (epoch === effortEpoch) { effortPreview = null; if (usesCard(options.state()) && !pop.hidden && nativeView === 'effort') paintNativeEffort(); }
      });
      effortRequest = request;
    }
    function list(filter = '') {
      if (paintCatalogStatus()) return;
      const state = options.state(), selection = state.selection || {};
      // 唯一选中：与按钮标签同一匹配规则（name+providerId+label），保证任何数据/恢复场景下
      // 不会出现两个条目同时打钩，按钮标签与浮窗勾选也不会指向不同的行。
      const pickedRow = missingChoice(state) ? null : pickedModelRow(selection, state.model);
      const isPicked = row => row === pickedRow;
      const query = filter.trim().toLowerCase();
      const visible = rows.filter(row => [row.label, row.name, row.subtitle, row.details].join(' ').toLowerCase().includes(query));
      const badge = pop.querySelector('.model-count');
      if (badge) badge.textContent = visible.length + ' ' + tx('个模型');
      const listNode = pop.querySelector('.nmodel-options');
      if (!listNode) return;
      listNode.setAttribute('aria-busy', 'false');
      listNode.innerHTML = visible.length ? visible.map(row =>
        '<button type="button" role="option" aria-selected="' + isPicked(row) +
        '" data-model-name="' + esc(row.name) + '"' + (row.providerId ? ' data-model-provider="' + esc(row.providerId) + '"' : '') +
        ' title="' + esc([row.label, row.details].filter(Boolean).join(' · ')) + '" data-user-attributes="title">' +
        '<span class="nmodel-symbol" aria-hidden="true">' + (global.WorkComposer?.icons?.model || '') + '</span>' +
        '<span class="nmodel-row-copy"><b data-user-content>' + esc(row.label) + '</b>' +
        (row.subtitle ? '<small class="nmodel-row-subtitle" data-user-content>' + esc(row.subtitle) + '</small>' : '') + '</span>' +
        '<i class="nmodel-tick" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></i></button>').join('') :
        '<p class="nmodel-message">' + esc(tx('没有匹配的可用模型')) + '</p>';
    }
    function thinkingMarkup() {
      return '<section class="nmodel-thinking" aria-label="思考模式">' +
        '<span class="nmodel-thinking-icon" aria-hidden="true">' + (global.WorkComposer?.icons?.thinking || '') + '</span>' +
        '<span class="nmodel-thinking-copy"><b>思考模式</b><small data-thinking-label>正在加载</small></span>' +
        '<button type="button" class="nmodel-switch" role="switch" aria-checked="false" data-thinking-toggle><i aria-hidden="true"></i><span class="sr-only">开关思考模式</span></button>' +
        '<small class="nmodel-thinking-hint" data-thinking-hint></small></section>';
    }
    on(button, 'click', async () => {
      if (!pop.hidden) { close(); return; }
      const current = options.state();
      nativeView = 'effort'; pop.classList.remove('cp-modelpop', 'show'); delete pop.dataset.modelView;
      pop.hidden = false; button.setAttribute('aria-expanded', 'true');
      pop.innerHTML = modelHeader() +
        '<div class="nmodel-options" role="listbox" aria-label="可用模型"><p class="nmodel-message">正在加载…</p></div>' +
        thinkingMarkup();
      pop.showPopover?.();
      renderThinking(current); positionModels();
      pop.querySelector('input').focus({ preventScroll: true });
      if (reusableModel(current)) {
        if (sharedMode(current)) renderNativeEffort();
        else { list(); positionModels(); }
        if (verifiedModel.catalogComplete && !sharedMode(current)) return;
      }
      // An explicit picker open can retry the Hub even while its background
      // catalog read is in backoff. A send only needs its selected model.
      await loadModels(false, verifiedModel?.scope === modelScope() && verifiedModel.retryManaged);
    });
    function loadModels(force = false, retryManaged = false) {
      const state = options.state();
      if (lifecycle.signal.aborted || state.readOnlyHistory || (!state.ref && !state.draftOnly)) return Promise.resolve(false);
      const scope = modelScope();
      if (!force && catalogFlight?.scope === scope && !catalogFlight.done && !catalogFlight.invalidated) {
        if (!paintCatalogStatus() && !pop.hidden && pop.querySelector('.nmodel-options')) list();
        return catalogFlight.promise;
      }
      verifiedModel = null;
      supersedeCatalog();
      const flight = { scope, retryManaged, version: ++catalogVersion, deadline: Date.now() + MODEL_WAIT_MS,
        stage: 'read', invalidated: false, done: false, stale: false, error: null };
      flight.superseded = new Promise(resolve => { flight.wake = resolve; });
      catalogFlight = flight;
      catalogChanged(flight, 'loading', '正在加载…');
      flight.promise = readModels(flight).finally(() => { flight.done = true; });
      return flight.promise;
    }
    async function retryModelCatalog() {
      if (lifecycle.signal.aborted) return false;
      const result = await loadModels(true, true);
      return result === true && modelCatalogState().blocked !== true;
    }
    async function readModels(flight) {
      catalogLoads++;
      const current = options.state(), scope = flight.scope;
      const selectedAtStart = chosenName(current), providerAtStart = chosenProvider(current), versionAtStart = choiceVersion;
      flight.name = selectedAtStart;
      flight.provider = providerAtStart;
      const historyChoice = savedChoice(current);
      const historyLocal = historyChoice && localChoice(current);
      const valid = () => !lifecycle.signal.aborted && !flight.invalidated && flight.version === catalogVersion && scope === modelScope() &&
        (!historyChoice || savedChoice(options.state()) && !options.state().readOnlyHistory);
      const stale = () => { flight.stale = true; return false; };
      const read = promise => bounded(Promise.race([promise, flight.superseded]), flight.deadline,
        () => modelError('MODEL_CATALOG_TIMEOUT', '读取模型列表超时，请检查连接后重试；输入已保留。'));
      const previousNativeModels = nativeModels, previousReason = nativeReason;
      let managedChoiceBlocked = false;
      try {
        const adapter = current.adapterId || 'pi';
        let native, response, catalog, accountConfirmed = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          let declarations;
          try {
            // Only model ownership metadata is needed here, not every Agent's health probe.
            const api = global.soduWorkAPI.conversationSession;
            const query = { catalogOnly: true };
            declarations = global.ChatRuntimePicker?.localInventory?.(api, query) ?? api.runtimes(query);
            catalog = await read(declarations);
            if (!valid()) return stale();
            const runtime = catalog?.ok && catalog.runtimes?.find(item => item.id === adapter);
            if (!runtime) throw new Error('Agent catalog unavailable');
            if (current.devicePage && pop.hidden && runtime.modelMode === 'account') {
              catalogChanged(flight, 'idle');
              return stale();
            }
            modelRuntime = runtime;
            flight.runtime = runtime;
            native = runtime.modelMode === 'account' && !(runtime.vendorModels === true && !current.cloudHandoff);
            // An account-mode Agent answers with its own default model even when
            // the client cannot enumerate its list (custom ACP agents have no
            // readable catalog at all). Exempt this scope from the send block;
            // cloud handoff keeps the fail-closed behavior.
            if (native && !current.cloudHandoff) catalogNativeScope = scope;
            else if (!native && catalogNativeScope === scope) catalogNativeScope = '';
            let confirmed = false;
            const readVendor = async () => {
              const result = await global.soduWorkAPI.conversationSession.runtimeModels(adapter,
                current.devicePreview || current.ownerModelRecovery ? undefined : current.ref, adapter === 'codex', vendorRef(selectedAtStart)?.id);
              confirmed = result?.ok === true && result.catalogAvailable === true && Array.isArray(result.models) &&
                !result.retryable && !result.upgradeState;
              return result;
            };
            const checkLocal = localChoice(current) && !current.draftOnly && !current.devicePage && !current.cloudHandoff;
            const readManaged = () => global.SoduWorkAPI.myModels({
              forSelection: true, allowStale: true,
              ...(checkLocal ? { onLocalCatalog: catalog => {
                // An earlier timed-out attempt may finish after the retry.
                if (!valid() || flight.localAttempt > attempt) return;
                flight.localAttempt = attempt;
                flight.localConfirmed = hasLocalChoice(catalog, runtime, selectedAtStart, providerAtStart);
              } } : {}),
              localDefaults: Boolean(current.devicePreview && !current.cloudHandoff && !historyChoice),
              ...(historyLocal ? { historyChoice: selectedAtStart } : historyChoice ? { refreshManaged: true } : {}),
              retryManagedRead: Boolean(current.ref && selectedAtStart && !current.cloudHandoff &&
                !localChoice(current) && !vendorRef(selectedAtStart)),
              ...(flight.retryManaged ? { refreshManaged: true, recoverManagedFailure: true } : {}),
            });
            if (native) response = current.cloudHandoff ? { models: [] } : await read(readVendor());
            else if (runtime.vendorModels && !current.cloudHandoff && global.ComposeModelPicker?.combinedCatalog &&
                (runtime.modelMode === 'account' || !pop.hidden || !selectedAtStart || vendorRef(selectedAtStart))) {
              // ACP may start a process to inspect its account. A send with a known
              // enterprise model needs only its managed catalog.
              flight.deadline = Math.max(flight.deadline, Date.now() + 35000);
              response = await read(global.ComposeModelPicker.combinedCatalog(runtime, readManaged, readVendor));
            }
            else if (runtime.modelMode === 'account') response = { usable: [] };
            else response = await read(readManaged());
            accountConfirmed = confirmed;
            break;
          } catch (error) {
            // Retry only our bounded read timeout. Storage/auth failures and model mutations
            // must never be replayed or interpreted as an empty directory.
            if (!modelErrors.has(error) || error.code !== 'MODEL_CATALOG_TIMEOUT') throw error;
            // A stalled declaration read must not capture every future retry.
            global.ChatRuntimePicker?.releaseInventory?.(declarations);
            if (attempt || !valid()) throw error;
            flight.deadline = Date.now() + MODEL_WAIT_MS;
            catalogChanged(flight, 'loading', '正在重试读取模型列表…');
          }
        }
        if (!valid()) return stale();
        if (native) {
          const localCodex = adapter === 'codex' && !current.cloudHandoff;
          const failed = response?.ok === false || !Array.isArray(response?.models);
          nativeModels = failed || localCodex && response.catalogAvailable === false ? [] : response.models;
          nativeDefaultAvailable = localCodex && global.SoduWorkModelChoice?.codexDefaultAvailable?.(response) === true;
          nativeRetryable = localCodex && (failed || response.catalogAvailable === false || response.retryable === true);
          nativeReason = localCodex && !nativeModels.length ? response?.reason || (nativeRetryable
            ? '本机 Codex 模型目录暂时无法读取，请刷新重试。' : '该 Agent 暂未提供可切换的模型。') : '';
          rows = nativeModels.map(row => ({ name: row.id, label: row.label || row.id }));
          if (localCodex && response?.upgradeState) {
            if (previousReason !== nativeReason) options.say(nativeReason);
            if (response.upgradeState === 'updating') global.setTimeout?.(() => { if (valid()) void loadModels(true); }, 2500);
          }
        }
        else {
          if (response?.ok === false || !Array.isArray(response?.usable)) throw new Error('Model catalog unavailable');
          nativeReason = response.vendorCatalogUnavailable && !response.usable.some(row => row.modelSource === 'vendor') ?
            tx('无法读取厂商账号模型，请检查 CLI 安装、登录状态和执行机版本。') : '';
          const presentation = row => global.ComposeModelPicker?.modelPresentation?.(modelRuntime, row, current.cloudHandoff);
          const deviceLocal = row => row.localOnly === true || String(row.name || '').startsWith('local:');
          const allowed = row => row && (row.modelSource === 'vendor' || global.ComposeModelPicker?.eligibleManagedRow?.(modelRuntime, row) !== false) &&
            row.available !== false && row.unavailable !== true &&
            !/^(?:unavailable:|local:unavailable$)/.test(String(row.name || '')) &&
            (!String(row.name || '').startsWith('vendor::') || !current.cloudHandoff && row.modelSource === 'vendor' && vendorRef(row.name)?.agent === adapter) &&
            (!current.cloudHandoff || !deviceLocal(row));
          rows = (response.usable || []).filter(allowed)
            .sort((a, b) => Number(deviceLocal(b)) - Number(deviceLocal(a)))
            .map(row => ({
              ...(!current.cloudHandoff && (modelRuntime.vendorModels || modelRuntime.managedProvider || modelRuntime.managedReasoning || current.draftOnly && adapter === 'pi') ? global.ComposeModelPicker?.effortModel?.(modelRuntime, row) : {}),
              name: row.selectionName || row.name, rawName: row.name, providerId: row.providerId || '',
              label: row.label || row.name, ...presentation(row), localOnly: deviceLocal(row),
            }));
          if (adapter === 'pi' && global.SoduWorkModelChoice) rows.push(...(response.mediaUsable?.image || []).filter(allowed).map(row => ({
            name: SoduWorkModelChoice.imageKey(row), label: '生成图片 · ' + (row.label || row.name), ...presentation(row), localOnly: deviceLocal(row),
          })));
        }
        const latest = options.state(), selection = latest.selection || {}, selected = chosenName(latest);
        const selectedProvider = chosenProvider(latest);
        const model = selection.model || latest.model || { id: selected };
        const markMissing = () => {
          managedChoiceBlocked = true;
          flight.error = modelError('MODEL_UNAVAILABLE', '模型不存在');
          if (missingChoice(latest)) return;
          missingKey = choiceKey(latest);
          options.modelAvailabilityChanged?.({ ...selection, name: selected, model: { ...model, unavailable: true, missing: true } });
        };
        if (selected !== selectedAtStart || selectedProvider !== providerAtStart || selecting || versionAtStart !== choiceVersion) {
          catalogChanged(flight, rows.length ? 'ready' : 'empty', rows.length ? '' : '暂无可用模型，请检查模型服务授权。');
          render(); if (!pop.hidden) list(pop.querySelector('input')?.value || ''); return stale();
        }
        if (missingChoice(latest) || native && adapter === 'codex' && accountConfirmed && boundChoice(latest) &&
            !nativeModels.some(row => row.id === selected)) {
          markMissing();
        } else if (!native || adapter === 'codex' && !current.cloudHandoff && !selectedAtStart && rows.length) {
          const image = global.SoduWorkModelChoice?.imageChoice(selected);
          const localReference = image?.name || selected;
          const named = rows.some(row => (row.name === selected || row.rawName === selected) &&
            (!selectedProvider || rowProvider(row) === selectedProvider));
          const availableRow = pickedModelRow(selection, latest.model) || rows.find(row => {
            if (historyLocal) return row.name === response.historyChoiceName;
            if (!image || !localReference.startsWith('local:')) return false;
            const candidate = global.SoduWorkModelChoice?.imageChoice(row.name);
            return candidate?.name === localReference &&
              candidate.providerId.replace(/^device:/, '') === image.providerId.replace(/^device:/, '');
          });
          if (historyLocal && availableRow && availableRow.name !== selected) availableRow.historyAlias = selected;
          const selectedIsLocal = model.localOnly || localReference?.startsWith('local:');
          let uncertain = response.managedCatalogUnavailable || response.managedCatalogStale || response.managedAuthorizationLost;
          if (vendorRef(selected)) uncertain = !accountConfirmed || response.vendorCatalogUnavailable;
          else if (selectedIsLocal) uncertain = response.localCatalogUnavailable;
          if (!availableRow && selected && uncertain) {
            // A failed read cannot establish that a model from that source was deleted.
            managedChoiceBlocked = true; flight.error = catalogError();
          } else if (!availableRow && named) {
            // The old account is gone or the archive cannot distinguish its namesakes.
            // Keep the menu usable until the user selects a known row.
            options.modelAvailabilityChanged?.({ ...selection, name: selected, model: {
              ...(selection.model || latest.model), unavailable: true, label: '请选择具体的模型账号',
            } });
            flight.error = modelError('MODEL_UNAVAILABLE', '请选择具体的模型账号后重试；输入已保留。');
            managedChoiceBlocked = true;
          } else if (boundChoice(latest) || !availableRow && selected && modelRuntime.vendorModels && !current.cloudHandoff) {
            // Catalog reads may change availability, never a conversation's binding.
            const savedHub = selected === latest.archivedModelName && !localChoice(latest);
            if (!availableRow && !configuredChoice(response, selected, selectedProvider)) {
              markMissing();
            } else if (!availableRow) {
              managedChoiceBlocked = true; flight.error = modelError('MODEL_UNAVAILABLE', '当前模型不可用，请选择可用模型。');
              if (!model.unavailable) options.modelAvailabilityChanged?.({ ...selection, name: selected, model: { ...model, unavailable: true } });
            } else if (savedHub || model.unavailable || (historyChoice || flight.admittedOnTimeout) && model.label !== availableRow.label) {
              options.modelAvailabilityChanged?.({ ...selection, name: selected, model: { ...model, label: availableRow.label, unavailable: false } }, savedHub);
            }
          } else if (!latest.ownerModelRecovery && (!availableRow || (selection.model || latest.model)?.unavailable)) {
            if (!rows.length) {
              options.modelAvailabilityChanged?.({ ...selection, name: selected, model: {
                ...(selection.model || latest.model || {}), unavailable: true,
                label: '暂无可用模型，请检查模型配置',
              } });
              flight.error = modelError('MODEL_UNAVAILABLE', '暂无可用模型，请检查模型配置后重试；输入已保留。');
              catalogScope = scope;
              catalogChanged(flight, 'empty', flight.error.message);
              render(); return false;
            }
            // Only an unbound conversation or new draft may acquire a default.
            const target = availableRow || (latest.devicePreview && rows.find(row => row.name === response.defaultModels?.[adapter])) || rows[0];
            // The directory is already known while a separate selection acknowledgement waits.
            catalogChanged(flight, 'ready');
            if (!pop.hidden) list(pop.querySelector('input')?.value || '');
            const request = (async () => {
              const result = latest.draftOnly
                ? await options.draft.selectModel(target.name, target.label, target.providerId)
                : await global.soduWorkAPI.conversationSession.selectModel(latest.ref, target.name, target.providerId);
              if (lifecycle.signal.aborted || scope !== modelScope() || !result?.ok) return false;
              const live = options.state(), liveName = chosenName(live), liveProvider = chosenProvider(live);
              if ((liveName !== selected || liveProvider !== selectedProvider) &&
                  (liveName !== target.name || liveProvider !== target.providerId)) return false;
              options.modelSelected(result.selection);
              if (result.thinking) options.thinkingChanged?.(result.thinking);
              return true;
            })();
            // A dispatched selection may commit after the caller stops waiting.
            // Retain its acknowledgement and never roll back or launch another mutation on timeout.
            modelRequest = request; selecting = true; flight.stage = 'selection'; flight.selection = request;
            automaticSelections.set(request, flight);
            try { if (!await request) {
              // A failed automatic replacement must not blank the picker: the
              // directory read succeeded and its list stays painted for manual
              // choice, while the acknowledgement failure still blocks sending
              // with its accurate message.
              flight.error = modelError('MODEL_SELECTION_FAILED', '模型切换未能确认，请重新选择模型后重试；输入已保留。');
              return false;
            } }
            finally { if (modelRequest === request) { modelRequest = null; selecting = false; } }
            if (!valid()) { render(); return stale(); }
          }
        }
        catalogScope = scope;
        const directoryError = managedChoiceBlocked && !missingChoice(latest);
        if (rows.length) catalogChanged(flight, 'ready');
        else if (directoryError) catalogChanged(flight, 'error', flight.error.message);
        else if (native) catalogChanged(flight, 'empty', current.cloudHandoff ? '云端 Agent 暂未提供模型列表。' : '该 Agent 暂未提供可切换的模型。');
        else catalogChanged(flight, 'empty', nativeReason || '暂无可用模型，请检查模型服务授权。');
        const active = chosenName(options.state());
        const known = rows.find(row => row.name === active || row.historyAlias === active);
        if (catalog.cacheVerifiedModel !== false && !native && known && !vendorRef(active) && !managedChoiceBlocked &&
            (known.localOnly ? !response.localCatalogUnavailable && Number.isSafeInteger(response.localRevision)
              : !response.managedCatalogUnavailable && Boolean(response.revision)))
          verifiedModel = { scope, name: active, provider: chosenProvider(options.state()), expiresAt: Date.now() + 15000,
            catalogComplete: !response.managedCatalogUnavailable && !response.localCatalogUnavailable,
            retryManaged: Boolean(response.managedCatalogUnavailable) };
        render();
        if (pop.hidden) return !managedChoiceBlocked;
        const view = options.state(), missing = missingChoice(view);
        if (missing && nativeView === 'models') pop.querySelector('[data-native-back]')?.remove();
        if (usesCard(view) && nativeView === 'effort' && (native || rows.length && !managedChoiceBlocked || missing)) {
          const selected = nativeSelection(view).modelName;
          const before = previousNativeModels.find(model => model.id === selected);
          const after = nativeModels.find(model => model.id === selected);
          if (native && !missing && previousReason === nativeReason && pop.querySelector('.cp-effort-card') && JSON.stringify(before) === JSON.stringify(after)) {
            paintNativeEffort();
          }
          else { renderNativeEffort(); pop.querySelector('[data-native-list]')?.focus({ preventScroll: true }); }
          return true;
        }
        if (!rows.length) {
          paintCatalogStatus(); return native;
        }
        const listNode = pop.querySelector('.nmodel-options'), scroll = listNode?.scrollTop || 0;
        const focused = pop.contains(document.activeElement) ? document.activeElement?.dataset : null;
        list(pop.querySelector('input')?.value || '');
        if (focused?.modelName) Array.from(pop.querySelectorAll('[data-model-name]')).find(row =>
          row.dataset.modelName === focused.modelName && row.dataset.modelProvider === focused.modelProvider)?.focus({ preventScroll: true });
        if (listNode) listNode.scrollTop = scroll;
        renderThinking(options.state()); positionModels();
        return !managedChoiceBlocked;
      } catch (error) {
        if (!lifecycle.signal.aborted && scope === modelScope() && flight.version === catalogVersion &&
            flight.stage === 'read' && nativeMode(options.state())) {
          nativeReason = '本机 Codex 模型目录暂时无法读取，请刷新重试。';
          nativeRetryable = true; nativeDefaultAvailable = false;
          nativeModels = []; rows = []; catalogScope = scope;
          catalogChanged(flight, 'error', nativeReason);
          render();
          if (!pop.hidden) renderNativeEffort();
          return true;
        }
        flight.error = modelErrors.has(error) ? error : flight.stage === 'selection'
          ? modelError('MODEL_SELECTION_FAILED', '模型切换未能确认，请重新选择模型后重试；输入已保留。') : catalogError();
        // A failure after the directory read must not blank the picker: the
        // selection-stage list stays painted for manual choice, while the
        // acknowledgement failure still blocks sending with its message.
        if (flight.stage !== 'selection') {
          catalogChanged(flight, 'error', flight.error.message);
          if (valid() && options.state().deferHistoryModelName) render();
        }
        return false;
      } finally { catalogLoads--; }
    }
    const passiveLocalPreview = () => pop.hidden && (options.state().devicePage || options.state().historyModelPending ||
      savedChoice(options.state()) && localChoice(options.state()));
    const offModels = global.soduWorkAPI?.conversationSession?.onModelsChanged?.(() => {
      const state = options.state();
      // An explicit model settings change may remove a saved selection.
      // Keep navigation passive and never start an account CLI in response.
      const boundPage = savedChoice(state) || state.ownerHistory && state.selection?.name;
      const checkSaved = state.devicePage && boundPage && !state.historyModelPending &&
        state.adapterId !== 'codex' && !vendorRef(chosenName(state)) && !missingChoice(state);
      if ((state.devicePage || state.historyModelPending) && pop.hidden && !checkSaved) {
        verifiedModel = null; catalogScope = ''; supersedeCatalog(); return;
      }
      void loadModels(true);
    });
    const refreshVisibleModels = () => {
      if (!reusableModel(options.state()) && !passiveLocalPreview() && !catalogLoads && el.isConnected && el.getClientRects().length && document.visibilityState !== 'hidden') void loadModels();
    };
    on(global, 'focus', refreshVisibleModels);
    const modelTimer = global.setInterval?.(refreshVisibleModels, 60000);

    on(pop, 'input', event => {
      if (event.target.matches('[data-effort-slider]')) {
        const model = activeEffortModel();
        chooseNativeEffort(effortView().levels(model)[Number(event.target.value)]); return;
      }
      if (event.target.matches('input[type=search]')) { list(event.target.value); positionModels(); }
    });
    on(pop, 'click', async event => {
      event.stopPropagation();
      if (event.target.closest('[data-model-close]')) { close(true); return; }
      if (event.target.closest('[data-model-retry]')) { await loadModels(); return; }
      if (event.target.closest('[data-native-list]')) {
        nativeView = 'models'; renderNativeEffort(); pop.querySelector('input')?.focus();
        if (nativeRetryable && !catalogLoads) void loadModels();
        return;
      }
      if (event.target.closest('[data-native-back]')) { nativeView = 'effort'; renderNativeEffort(); pop.querySelector('[data-native-list]')?.focus(); return; }
      if (event.target.closest('[data-effort-reset]')) {
        chooseNativeEffort(effortView().defaultLevel(activeEffortModel())); return;
      }
      const thinkingToggle = event.target.closest('[data-thinking-toggle]');
      if (thinkingToggle) {
        const state = options.state(), thinking = state.thinking || {};
        if (!state.ref || selecting || effortRequest || missingChoice(state) || !thinking.supported || thinking.canDisable === false) return;
        choiceVersion++;
        const epoch = effortEpoch, name = chosenName(state), provider = chosenProvider(state);
        const current = () => epoch === effortEpoch && name === chosenName(options.state()) && provider === chosenProvider(options.state());
        const request = (async () => {
          try {
            const result = await global.soduWorkAPI.conversationSession.setThinking(state.ref, !thinking.enabled);
            if (!current()) return false;
            if (!result?.ok) { options.say(result?.reason || '思考模式切换失败'); return false; }
            options.thinkingChanged?.(result.thinking);
            return true;
          } catch (_) { if (current()) options.say('思考模式更新未完成，请重试'); return false; }
        })().finally(() => {
          if (effortRequest !== request) return;
          effortRequest = null;
          if (!selecting) pop.removeAttribute('aria-busy');
          renderThinking(options.state());
        });
        effortRequest = request; pop.setAttribute('aria-busy', 'true'); renderThinking(state);
        await request;
        return;
      }
      const choice = event.target.closest('[data-model-name]');
      if (!choice || selecting) return;
      choiceVersion++;
      const ref = options.state().ref, adapterId = options.state().adapterId, name = choice.dataset.modelName, providerId = choice.dataset.modelProvider || '', epoch = effortEpoch;
      const current = () => epoch === effortEpoch && ref === options.state().ref && adapterId === options.state().adapterId;
      const viewGeneration = generation;
      selecting = true; pop.setAttribute('aria-busy', 'true');
      const request = (async () => { try {
        if ((effortRequest && !await effortRequest) || !current()) return false;
        if (options.state().ownerModelRecovery) return await options.recoverOwnerModel(name, providerId);
        const result = options.state().draftOnly
          ? await options.draft.selectModel(name, choice.querySelector?.('b')?.textContent, providerId)
          : await global.soduWorkAPI.conversationSession.selectModel(ref, name, providerId);
        if (!current()) return false;
        if (!result || !result.ok) { options.say(result && result.reason || '\u6a21\u578b\u5207\u6362\u5931\u8d25\uff0c\u5f53\u524d\u8bbe\u7f6e\u672a\u6539\u53d8'); return false; }
        // Some account CLIs only report a model's effort options once it has been selected.
        const levelsKnown = Array.isArray(result.thinking?.levels) && result.thinking.levelsKnown !== false;
        if (vendorRef(name)?.id && levelsKnown) {
          const row = rows.find(item => item.name === name && item.modelSource === 'vendor');
          if (row) {
            row.reasoningLevels = result.thinking.supported ? result.thinking.levels : [];
            row.defaultReasoning = result.thinking.defaultLevel || row.defaultReasoning;
          }
        }
        missingKey = '';
        options.modelSelected(result.selection, true);
        if (result.thinking) options.thinkingChanged?.(result.thinking);
        else if (options.state().draftOnly && usesCard(options.state())) {
          const model = activeEffortModel(), levels = effortView().levels(model);
          options.thinkingChanged?.({ supported: Boolean(levels.length), enabled: Boolean(levels.length),
            level: effortView().defaultLevel(model), levels, defaultLevel: effortView().defaultLevel(model) });
        }
        const viewOpen = !pop.hidden && generation === viewGeneration;
        if (viewOpen) {
          if (usesCard(options.state())) {
            nativeView = 'effort'; renderNativeEffort(); pop.querySelector('[data-native-list]')?.focus();
          } else close(true);
        }
        render();
        if (viewOpen && !pop.hidden && vendorRef(name)?.id && !levelsKnown && !activeEffortModel()?.reasoningLevels?.length) void loadModels(true);
        return true;
      } catch (_) { if (current()) options.say('\u6a21\u578b\u5207\u6362\u672a\u5b8c\u6210\uff0c\u8bf7\u91cd\u8bd5\uff1b\u4f1a\u8bdd\u5185\u5bb9\u5df2\u4fdd\u7559'); return false; }
      })().finally(() => {
        if (modelRequest === request) { modelRequest = null; selecting = false; pop.removeAttribute('aria-busy'); }
      });
      modelRequest = request;
      await request;
    });

    on(el, 'keydown', event => {
      if (pop.contains(event.target) && (event.isComposing || event.keyCode === 229)) { event.stopPropagation(); return; }
      if (event.key === 'Escape' && meta && meta.classList.contains('show-detail')) { event.stopPropagation(); closeContext(); }
      if (event.key === 'Escape' && !pop.hidden && usesCard(options.state()) && nativeView === 'models' && !missingChoice(options.state())) {
        event.preventDefault(); event.stopPropagation(); nativeView = 'effort'; renderNativeEffort(); pop.querySelector('[data-native-list]')?.focus(); return;
      }
      if (event.key === 'Escape' && !pop.hidden) { event.stopPropagation(); close(wrap.contains(event.target)); }
      if (pop.contains(event.target)) global.WorkComposer.handleModelListKey(event, pop, '[role="option"]:enabled');
      const grip = event.target.closest('[data-queue-grip]');
      if (grip && event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
        event.preventDefault(); void options.updateQueue(grip.dataset.queueGrip, event.key === 'ArrowUp' ? 'up' : 'down', '');
      }
    });
    on(document, 'click', event => {
      if (!wrap.contains(event.target)) close();
      if (meta && !meta.contains(event.target)) closeContext();
    });
    on(queue, 'toggle', event => {
      const menu = event.target;
      if (!menu.matches('.nqueue-more') || !menu.open) return;
      queue.querySelectorAll('.nqueue-more[open]').forEach(other => { if (other !== menu) other.open = false; });
      const rect = menu.querySelector('summary').getBoundingClientRect(), panel = menu.querySelector('div');
      panel.style.right = Math.max(8, innerWidth - rect.right) + 'px';
      panel.style.top = Math.max(8, rect.top - 84) + 'px';
    }, true);
    on(document, 'click', event => {
      if (!event.target.closest('.nqueue-more')) queue.querySelectorAll('.nqueue-more[open]').forEach(menu => { menu.open = false; });
    });
    const clearDrag = () => {
      queue.querySelectorAll('.is-dragging,.drop-before,.drop-after').forEach(row =>
        row.classList.remove('is-dragging', 'drop-before', 'drop-after'));
      drag = null; options.renderQueue();
    };
    // Pointer capture also works in Electron on Windows, where native HTML drag
    // from a nested button may never start. Only the grip consumes pointer input.
    on(queue, 'pointerdown', event => {
      const grip = event.target.closest('[data-queue-grip]');
      if (!grip || event.button !== 0) return;
      event.preventDefault();
      drag = { id: grip.dataset.queueGrip, ref: options.state().ref, pointer: event.pointerId,
        startY: event.clientY, moved: false, before: null };
      grip.setPointerCapture(event.pointerId); grip.focus();
    });
    on(queue, 'pointermove', event => {
      if (!drag || drag.pointer !== event.pointerId) return;
      if (!drag.moved && Math.abs(event.clientY - drag.startY) < 4) return;
      drag.moved = true;
      const items = [...queue.querySelectorAll('[data-queue-draggable]')];
      const source = items.find(row => row.dataset.queueRow === drag.id);
      if (source) source.classList.add('is-dragging');
      queue.querySelectorAll('.drop-before,.drop-after').forEach(row => row.classList.remove('drop-before', 'drop-after'));
      const others = items.filter(row => row !== source);
      const target = others.find(row => { const r = row.getBoundingClientRect(); return event.clientY < r.y + r.height / 2; });
      drag.before = target ? target.dataset.queueRow : '';
      if (target) target.classList.add('drop-before');
      else if (others.length) others.at(-1).classList.add('drop-after');
    });
    on(queue, 'pointerup', event => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const pending = drag; clearDrag();
      if (pending.moved && pending.before !== null && pending.ref === options.state().ref)
        void options.updateQueue(pending.id, 'before', pending.before);
    });
    on(queue, 'pointercancel', () => { if (drag && drag.pointer !== undefined) clearDrag(); });
    on(queue, 'dragstart', event => {
      if (drag && drag.pointer !== undefined) { event.preventDefault(); return; }
      const row = event.target.closest('[data-queue-draggable]');
      if (!row) { event.preventDefault(); return; }
      drag = { id: row.dataset.queueRow, ref: options.state().ref };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', drag.id);
      row.classList.add('is-dragging');
    });
    on(queue, 'dragover', event => {
      if (!drag) return;
      const row = event.target.closest('[data-queue-draggable]');
      if (!row) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move';
      queue.querySelectorAll('.drop-before,.drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after'));
      const after = event.clientY > row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2;
      row.classList.add(after ? 'drop-after' : 'drop-before');
    });
    on(queue, 'drop', event => {
      const row = event.target.closest('[data-queue-draggable]');
      if (!drag || !row) return;
      event.preventDefault();
      const { id, ref } = drag;
      const ordered = [...queue.querySelectorAll('[data-queue-draggable]')];
      const after = row.classList.contains('drop-after');
      const target = after ? ordered[ordered.indexOf(row) + 1] : row;
      const before = target ? target.dataset.queueRow : '';
      clearDrag();
      if (ref === options.state().ref && id !== before && id !== row.dataset.queueRow) void options.updateQueue(id, 'before', before);
    });
    on(queue, 'dragend', clearDrag);
    async function waitForAccess({ selectionOnly = false } = {}) {
      // Capture pending choices before other awaits can clear a failed result.
      const model = modelRequest, effort = effortRequest, deadline = Date.now() + MODEL_WAIT_MS;
      const identity = () => {
        const state = options.state();
        return JSON.stringify([global.SoduWorkAPI?.taskStorageKey?.('ops') || '',
          state.ref || 'draft:' + state.draftId, state.cloudHandoff?.phase || '']);
      };
      const requested = identity();
      const waitChoice = promise => bounded(promise || true, deadline, selectionTimeout);
      const waitedModels = [];
      const waitModel = promise => {
        if (promise) waitedModels.push(promise);
        return waitChoice(promise);
      };
      const waitAccess = promise => bounded(promise || true, deadline, () => modelError('EXECUTION_OPTIONS_UNCONFIRMED',
        '执行选项尚未确认，请稍候重试；输入已保留。'));
      const ready = (await waitAccess(runtimePicker?.wait())) && (await waitAccess(sessionControls?.wait())) &&
        (await waitModel(model)) && (await waitModel(modelRequest)) && (await waitChoice(effort)) &&
        (await waitChoice(effortRequest)) && (selectionOnly || await waitAccess(options.draft?.ready()));
      if (requested !== identity() || lifecycle.signal.aborted) return false;
      if (!options.state().ref && !options.state().draftOnly) return false;
      if (!ready) {
        const failed = waitedModels.map(request => automaticSelections.get(request)?.error).find(Boolean);
        if (failed) throw failed;
        return false;
      }
      // A device page must settle pending picker clicks before its handle
      // changes. Only the subsequent account preview can confirm access.
      const state = options.state();
      if (missingChoice(state)) throw modelError('MODEL_UNAVAILABLE', '模型不存在');
      if (selectionOnly) return true;
      if (state.adapterId === 'codex') {
        if (state.cloudHandoff) return true;
        const selected = nativeSelection(state).modelName;
        const model = state.selection?.model || (state.model?.id === selected ? state.model : null);
        if (model?.unavailable) throw modelError('MODEL_UNAVAILABLE', '原模型已不可用，请重新选择');
        if (selected) return true;
      }
      if (reusableModel(state)) return true;
      // A confirmed Agent switch may change the adapter while preserving the conversation.
      const scope = modelScope(), requestedChoice = choiceVersion;
      // Recheck at send time and share an in-flight read. A model-change push
      // supersedes that read; follow the latest directory without releasing send admission.
      const catalogDeadline = vendorRef(chosenName(state)) ? Math.max(deadline, Date.now() + 35000) : deadline;
      let promise = loadModels(), flight = catalogFlight;
      while (!lifecycle.signal.aborted && scope === modelScope()) {
        let result;
        try {
          result = await bounded(Promise.race([promise, flight.superseded]), catalogDeadline, () => {
            if (modelRequest || flight.stage === 'selection') return selectionTimeout();
            return modelError('MODEL_CATALOG_TIMEOUT', '读取模型列表超时，请检查连接后重试；输入已保留。');
          });
        } catch (error) {
          if (error?.code === 'MODEL_CATALOG_TIMEOUT' && admitOnCatalogTimeout(flight, requestedChoice)) return true;
          throw error;
        }
        if (scope !== modelScope() || lifecycle.signal.aborted) return false;
        if (flight !== catalogFlight) {
          flight = catalogFlight; promise = flight.promise; continue;
        }
        if (flight.error) {
          if (flight.error.code === 'MODEL_CATALOG_TIMEOUT' && admitOnCatalogTimeout(flight, requestedChoice)) return true;
          throw flight.error;
        }
        if (result && !flight.invalidated) {
          if (nativeMode(options.state()) && !nativeSelection(options.state()).modelName && !nativeDefaultAvailable)
            throw modelError('MODEL_UNAVAILABLE', nativeReason || '请选择可用的 Codex 模型后再发送。');
          return true;
        }
        if (!flight.stale && !flight.invalidated) throw catalogError();
        if (!await waitChoice(modelRequest)) throw modelError('MODEL_SELECTION_FAILED', '模型切换未能确认，请重新选择模型后重试；输入已保留。');
        promise = loadModels(true); flight = catalogFlight;
      }
      return false;
    }
    return { render, positionContext, waitForAccess, waitForSelection: () => waitForAccess({ selectionOnly: true }),
      retryModelCatalog, modelCatalogState, destroy() { offModels?.(); global.clearInterval?.(modelTimer); effortEpoch++; pendingEffort = null; options.draft?.destroy(); runtimePicker?.destroy(); sessionControls?.destroy(); close(); closeContext(); lifecycle.abort(); supersedeCatalog(); drag = null; }, isDragging: () => Boolean(drag), reset() { runtimePicker?.reset(); sessionControls?.reset(); close(); closeContext(); drag = null; render(); } };
  }
  global.ChatComposerControls = { create };
})(window);
