/* Renderer behavior extracted without copying its owner's state. */
(function (global) {
  'use strict';
  function outputPreviewButton(target) {
    const explicit = target.closest('[data-open-app]');
    if (explicit || target.closest('button,a,summary,[role="button"]')) return explicit;
    // Delegate only the file row/header and the single-file card's own padding.
    // Expanded lists and embedded previews keep their own click handling.
    const libraryRow = target.closest('.noutput-library-row') ||
      (target.matches?.('.noutput-library') && target.querySelector(':scope > .noutput-library-row:only-child'));
    const header = target.closest('.ndelivery[data-preview-file] > header') ||
      (target.matches?.('.ndelivery[data-preview-file]') && target.querySelector(':scope > header'));
    const surface = libraryRow || header;
    if (!surface) return null;
    const selection = target.ownerDocument?.getSelection?.();
    if (selection && !selection.isCollapsed && (surface.contains(selection.anchorNode) || surface.contains(selection.focusNode))) return null;
    return libraryRow ? libraryRow.querySelector('.noutput-library-name[data-preview-file]')
      : header.querySelector('.ndelivery-heading > button[data-open-app]');
  }
  function mergeDevicePageSnapshot(previous, next) {
    if (!previous?.devicePage || !next) return next;
    const merged = { ...next, devicePage: true };
    for (const key of ['adapterId', 'displayName', 'modelSelection', 'previewAccessMode']) {
      if (Object.hasOwn(previous, key)) merged[key] = previous[key];
    }
    if (previous.historyRecovery && !next.historyRecovery) merged.historyRecovery = previous.historyRecovery;
    return merged;
  }
  function updateAccess(ctx, result) {
    const value = result.snapshot || result;
    if (!ctx._snap || !('accessPolicy' in value)) return;
    const previous = ctx._snap.nextAccessPolicy || ctx._snap.accessPolicy;
    const selected = value.nextAccessPolicy || value.accessPolicy;
    if (previous?.revision > selected?.revision) return;
    ctx._snap = { ...ctx._snap, accessPolicy: value.accessPolicy, nextAccessPolicy: value.nextAccessPolicy || null,
      ...(value.accessControl ? { accessControl: value.accessControl } : {}) };
    // A quick return to this chat can beat the native event or sidebar refresh.
    ctx._rememberConversationSnapshot?.(ctx._sessionId, ctx._snap);
    ctx._paintBar?.();
  }
  // The text page and its authorized details have different references. Wait
  // for the latter's verdict even if the text page already has a mode label.
  const pendingDeviceAccess = new WeakMap(), pendingLabels = new WeakMap();
  function beginDeviceAccess(ctx) {
    if (ctx._ref && ctx._snap?.devicePage && ctx._snap.execution?.canContinueOnDevice)
      pendingDeviceAccess.set(ctx, ctx._ref);
  }
  function finishDeviceAccess(ctx, ref) {
    if (!ref || pendingDeviceAccess.get(ctx) !== ref) return;
    pendingDeviceAccess.delete(ctx);
    if (ctx._ref === ref && ctx._snap?.devicePage) ctx._paintBar();
  }
  async function refreshDeviceLabels(ctx) {
    const ref = ctx._ref, epoch = ctx._viewEpoch, scope = ctx._draftScopeEpoch;
    const owner = ctx._draftOwnerScope?.() || '', initial = ctx._snap?.modelSelection;
    const read = { ref, epoch, scope, owner };
    pendingLabels.set(ctx, read);
    let response;
    try { response = await ctx._api().snapshot(ref, { readLabels: true }); }
    catch { /* Keep the transcript usable and finish the loading state. */ }
    // A late badge is not a new user selection. Do not invalidate a pending
    // archive read by changing its model in the middle of the request.
    if (ctx._openingTask?.previewRef === ref && ref) await ctx._openingTask.catch(() => {});
    const draft = ctx._sessionOptions;
    if (pendingLabels.get(ctx) !== read) return;
    pendingLabels.delete(ctx);
    if (ref !== ctx._ref || epoch !== ctx._viewEpoch ||
        scope !== ctx._draftScopeEpoch || owner !== (ctx._draftOwnerScope?.() || '') ||
        !ctx._snap?.devicePage || draft.deviceRuntimeSelected) return;
    // Copy presentation fields only. A late badge cannot grant access or
    // replace a choice made while this page was reading the archive.
    const { modelSelection, previewAccessMode } = response?.ok && response.labels || {};
    const patch = {};
    if (previewAccessMode && !draft.accessMode) patch.previewAccessMode = previewAccessMode;
    if (modelSelection?.name && !draft.deviceModelSelected && ctx._snap.modelSelection === initial) {
      patch.modelSelection = modelSelection;
      draft.archivedModelName = draft.modelName = modelSelection.name;
      draft.modelProviderId = modelSelection.providerId || '';
    }
    if (Object.keys(patch).length) {
      ctx._snap = { ...ctx._snap, ...patch };
      ctx._rememberConversationSnapshot?.(ctx._sessionId, ctx._snap);
    }
    ctx._paintBar();
  }
  const nextMessageWindowSize = current => Math.min(2000, Math.max(80, Number(current) || 80) + 80);
  // Empty and form-only conversations use new-session options; selecting an option does not initialize an Agent.
  function createDraftControls(ctx) {
    let checkedAt, retryable, catalogOnly = false, declarations = [];
    let destroyed = false, loaded = false, loading = null, loadGeneration = 0, catalog = [], missing = [], defaultMode = 'standard', error = '';
    let choiceScope = null, preferenceVersion = 0, preferenceRead = null;
    const devicePreview = () => Boolean(ctx._ref && ctx._snap?.execution?.canContinueOnDevice &&
      !ctx._snap.execution.ownerHistoryPreview);
    const continuationAccess = () => {
      const saved = ctx._snap?.execution?.continuationAccess;
      return devicePreview() && saved?.adapterId === (ctx._snap.adapterId || ctx._sessionOptions.adapterId) &&
        ['standard', 'readonly', 'full'].includes(saved?.mode) ? saved : null;
    };
    const previewMode = () => continuationAccess()?.mode || (defaultMode === 'readonly' ? 'readonly' : 'standard');
    const active = () => !destroyed && (devicePreview() || !ctx._ref && (!ctx._sessionId || ctx._snap?.workOnly === true));
    const owner = () => ctx._draftOwnerScope?.() || '';
    const scope = () => ({epoch:ctx._viewEpoch, sessionId:ctx._sessionId, owner:owner(), account:ctx._draftScopeEpoch});
    const samePage = value => value?.epoch === ctx._viewEpoch && value?.sessionId === ctx._sessionId &&
      value?.owner === owner() && value?.account === ctx._draftScopeEpoch;
    const matches = value => active() && samePage(value);
    const api = () => ctx._api?.() || global.soduWorkAPI?.conversationSession;
    const paint = () => { if (active()) ctx._paintBar?.(); };
    const say = message => { if (active()) global.petSay?.(message); };
    const consent = global.ComposeSurface?.createAccessConsent({api, select: mode => { if (matches(choiceScope)) ctx._sessionOptions.accessMode = mode; }, paint, say});
    const discardStaleChoice = () => { if (choiceScope && !matches(choiceScope)) { consent?.reset(); choiceScope = null; } };
    const off = global.soduWorkAPI?.accessPreferences?.onChange?.(value => {
      if (['standard', 'readonly', 'full'].includes(value?.mode)) { preferenceVersion++; defaultMode = value.mode; paint(); }
    });
    function loadPreference(requested, force = false) {
      if (preferenceRead && matches(preferenceRead.scope) && (!force || !preferenceRead.done)) return preferenceRead.promise;
      const version = preferenceVersion;
      const read = { scope: requested, done: false };
      preferenceRead = read;
      read.promise = Promise.resolve().then(() => global.soduWorkAPI?.accessPreferences?.get?.()).then(value => {
        read.done = true;
        if (read !== preferenceRead || !matches(requested)) return false;
        if (version === preferenceVersion && ['standard', 'readonly', 'full'].includes(value?.mode)) defaultMode = value.mode;
        return true;
      }).catch(reason => {
        if (preferenceRead === read) preferenceRead = null;
        throw reason;
      });
      return read.promise;
    }
    async function load(force = false, residentOnly = false) {
      // A blank view can acquire a draft id during discovery. A new picker
      // must not cache the empty result of an obsolete view's request.
      if (loading && !force && matches(loading.scope) && (residentOnly || !loading.residentOnly)) return loading.promise;
      if (force) { loaded = false; error = ''; }
      const generation = ++loadGeneration;
      const requested = scope();
      const query = residentOnly ? { catalogOnly: true } : force ? { force: true } : undefined;
      // An archived permission does not depend on the new-chat preference service.
      const inventory = global.ChatRuntimePicker?.localInventory?.(api(), query) ?? api()?.runtimes?.(query);
      const job = Promise.all([inventory, continuationAccess() || loadPreference(requested, force)]).then(([runtimes]) => {
        if (generation !== loadGeneration || !matches(requested)) return;
        if (!runtimes?.ok) throw Error(runtimes?.reason || 'Agent 列表暂不可用，请重新打开选择器');
        const declared = Array.isArray(runtimes.runtimes) ? runtimes.runtimes : [];
        declarations = declared;
        catalogOnly = residentOnly;
        // New bridges expose an explicit availableRuntimes list. Older
        // declaration-only responses cannot prove that a Runner is installed,
        // so keep only the resident Pi fallback in the conversation picker.
        catalog = Array.isArray(runtimes.availableRuntimes)
          ? runtimes.availableRuntimes
          : declared.filter(item => item && item.id === 'pi');
        const declaredPi = declared.find(item => item && item.id === 'pi');
        if (declaredPi && !catalog.some(item => item && item.id === 'pi')) catalog = [declaredPi, ...catalog];
        missing = Array.isArray(runtimes.missing) ? runtimes.missing : [];
        checkedAt = runtimes.checkedAt;
        retryable = runtimes.retryable;
        loaded = true; error = '';
      }).catch(reason => { if (generation === loadGeneration && matches(requested)) { error = String(reason.message || reason); loaded = true; } })
        .finally(() => { if (loading?.promise === job) { loading = null; paint(); } });
      loading = {scope:requested, promise:job, residentOnly};
      return job;
    }
    const offRuntimes = api()?.onRuntimesChanged?.(() => {
      if (!active()) return;
      if (ctx._snap?.devicePage && (loading ? loading.residentOnly : !loaded || catalogOnly)) return;
      void load(true);
    });
    function runtimeAccess(runtime) {
      if (!loaded || error || !runtime) return null;
      // Resident Pi runs in the desktop and is also available during Runner discovery.
      const health = runtime.availability;
      if (health && !health.ok) return null;
      const access = health?.accessControl ||
        (runtime.id === 'pi' && runtime.accessControl?.supported === true ? runtime.accessControl : null);
      return access?.schema === 'soduwork.access-policy/v1' ? access : null;
    }
    function state() {
      discardStaleChoice();
      if (!active()) return {};
      const previewAdapter = devicePreview() && ctx._snap.adapterId;
      const form = ctx._snap?.workOnly === true && !ctx._ref;
      // Read declarations only. A Runner may preview a supported default,
      // but changing it still requires explicit discovery through the picker.
      const catalogForm = form && ctx._snap.devicePage &&
        ((ctx._sessionOptions.adapterId || 'pi') === 'pi' || !ctx._sessionOptions.accessMode);
      if ((!ctx._snap?.devicePage || catalogForm) && !loaded && (!loading || !matches(loading.scope)))
        void load(false, previewAdapter === 'pi' || catalogForm);
      // Discovery can temporarily return only Pi while the Runner starts.
      // A history snapshot or an explicit switch already identifies the selected runtime.
      if (devicePreview() && !previewAdapter && loaded && !error && catalog.some(item => item.id === 'pi') &&
          !catalog.some(item => item.id === ctx._sessionOptions.adapterId)) {
        ctx._sessionOptions.adapterId = 'pi'; ctx._sessionOptions.modelName = ''; ctx._sessionOptions.modelLabel = '';
        ctx._sessionOptions.reasoningEffort = ''; ctx._sessionOptions.thinkingLevel = '';
        ctx._snap = { ...ctx._snap, modelSelection: null };
      }
      const adapterId = previewAdapter || ctx._sessionOptions.adapterId || 'pi', runtime = catalog.find(item => item.id === adapterId);
      const explicitAccessMode = ['standard', 'readonly', 'full'].includes(ctx._sessionOptions.accessMode)
        ? ctx._sessionOptions.accessMode : '';
      const mode = explicitAccessMode || (ctx._sessionOptions.mode === 'readonly' ? 'readonly' :
        devicePreview() ? previewMode() : defaultMode);
      const selection = ctx._snap?.modelSelection;
      const access = runtimeAccess(runtime);
      const saved = continuationAccess();
      const legacyAccess = devicePreview() && !explicitAccessMode && !ctx._sessionOptions.deviceRuntimeSelected &&
        adapterId === 'pi' && ctx._snap.execution.legacyAccess === true;
      const accessControl = devicePreview() && !saved && Array.isArray(access?.modes)
        ? { ...access, modes: access.modes.filter(value => value === 'readonly' || value === 'standard') } : access;
      const read = pendingLabels.get(ctx);
      const pending = ctx._snap?.devicePage && !form && !explicitAccessMode && !ctx._sessionOptions.deviceRuntimeSelected &&
        (pendingDeviceAccess.get(ctx) === ctx._ref || read && read.ref === ctx._ref && read.epoch === ctx._viewEpoch &&
          read.scope === ctx._draftScopeEpoch && read.owner === owner());
      let previewAccessMode;
      if (ctx._snap?.devicePage && !form) {
        if (explicitAccessMode && !accessControl) previewAccessMode = explicitAccessMode;
        else if (!explicitAccessMode && !pending) previewAccessMode = ctx._snap.previewAccessMode || saved?.mode;
      } else if (saved) {
        // The authenticated archive already knows this session's choice.
        // Discovery decides whether it can be edited, never what to display.
        previewAccessMode = mode;
      } else if (form && explicitAccessMode && !accessControl) {
        // Offline Runner drafts still have a requested mode. A display label
        // alone never enables a picker or grants the selected permissions.
        previewAccessMode = explicitAccessMode;
      } else if (catalogForm && loaded && !error && !accessControl && !runtime?.availability) {
        const contract = declarations.find(item => item?.id === adapterId)?.accessControl;
        if (contract?.schema === 'soduwork.access-policy/v1' && contract.supported === true &&
            contract.modes?.includes(mode)) previewAccessMode = mode;
      } else if (!loaded && !devicePreview()) {
        const pref = global.AccessPreferences?.snapshot?.();
        previewAccessMode = explicitAccessMode || (adapterId === 'pi' && pref?.loaded ? pref.mode : undefined);
      } else if (!loaded && explicitAccessMode) previewAccessMode = explicitAccessMode;
      return {draftOnly:true, devicePreview:devicePreview(), archivedModelName:ctx._sessionOptions.archivedModelName,
        draftId:ctx._sessionId || 'new:' + ctx._viewEpoch, adapterId,
        displayName:runtime?.displayName || (previewAdapter && ctx._snap.displayName) || ctx._sessionOptions.displayName,
        legacyAccess, accessPolicy:!legacyAccess && accessControl?.supported === true && accessControl.modes?.includes(mode) &&
          (form || !ctx._snap?.devicePage || Boolean(explicitAccessMode)) ? {mode} : null,
        previewAccessMode, accessPending: !legacyAccess && Boolean(pending || !loaded && loading),
        nextAccessPolicy:null, accessControl:accessControl || null,
        draftAccessHint:ctx._workCards?.draftSelectionError?.() || error || (!loaded ? '正在读取执行选项…' : ''),
        selection:(selection && (!devicePreview() || selection.name || selection.model?.unavailable) ? selection : null) || {name:ctx._sessionOptions.modelName || '',
          providerId:ctx._sessionOptions.modelProviderId || '', model:ctx._sessionOptions.modelName ? {id:ctx._sessionOptions.modelName,
            label:ctx._sessionOptions.modelLabel || ctx._sessionOptions.modelName} : null},
        ...(adapterId === 'pi' || adapterId === 'codex' || runtime?.vendorModels || Array.isArray(runtime?.managedReasoning)
          ? {thinking:{level:(adapterId === 'codex' || global.SoduWorkModelChoice?.parseVendorModelRef?.(ctx._sessionOptions.modelName)
            ? ctx._sessionOptions.reasoningEffort : ctx._sessionOptions.thinkingLevel) || ''}} : {})};
    }
    return {active, state, prepareAccess() {
        if (active() && (ctx._snap?.devicePage || continuationAccess()) &&
            (!loaded || error || catalogOnly && ctx._snap.adapterId !== 'pi'))
          void load(Boolean(error), ctx._snap.adapterId === 'pi');
      },
      async runtimes(force = false) {
        const requested = scope();
        await load(force === true);
        if (!matches(requested)) return {ok:false, reason:'会话已切换，请重新选择 Agent'};
        return {ok:!error, reason:error, runtimes:catalog, availableRuntimes:catalog, missing, checkedAt, retryable};
      },
      async selectRuntime(id) {
        const unavailable = {ok:false, reason:'请选择当前可用的 Agent'};
        if (!active() || !loaded || error || !catalog.some(item => item.id === id)) return unavailable;
        const requested = scope(), ref = ctx._ref, bridge = api();
        let health;
        // An open draft menu can outlive the vendor login. Recheck only the
        // chosen Runner and use its current permission contract for this click.
        if (id !== 'pi') {
          if (typeof bridge?.probe === 'function') {
            const generation = loadGeneration;
            health = await bridge.probe(id);
            if (generation !== loadGeneration) return unavailable;
            if (!health?.ok) return { ...unavailable, reason:health?.reason || unavailable.reason,
              unavailable:{ ok:false, state:health?.state || 'unknown' } };
          } else {
            await load(true);
          }
        }
        const row = catalog.find(item => item.id === id);
        if (!matches(requested) || ctx._ref !== ref || !loaded || error || !row) return unavailable;
        const runtime = health ? { ...row, availability:health } : row;
        if (health) catalog = catalog.map(item => item === row ? runtime : item);
        const mode = ctx._sessionOptions.accessMode || (ctx._sessionOptions.mode === 'readonly' || defaultMode === 'readonly' ? 'readonly' : '');
        const accessControl = runtimeAccess(runtime);
        if (mode && (accessControl?.supported !== true || !accessControl.modes?.includes(mode)))
          return {ok:false, reason:'该 Agent 不支持所选权限，请先调整权限'};
        return {ok:true, adapterId:id, displayName:runtime.displayName, snapshot:{...ctx._snap, adapterId:id,
          displayName:runtime.displayName, modelSelection:null, accessControl}};
      },
      selectModel(name, label, providerId = '') { return active() ? {ok:true, selection:{name, providerId, model:{id:name, label:label || name}}}
        : {ok:false, reason:'会话已变化，请重新选择模型'}; },
      selectThinking(level, levels) { return active() && (ctx._sessionOptions.adapterId === 'codex' || levels?.includes(level))
        ? {ok:true,thinking:{level,enabled:true,supported:true}} : {ok:false,reason:'会话已变化，请重新选择推理强度'}; },
      async chooseAccess(mode, adapterId, anchor) {
        if (!active() || !consent) return false;
        const original = continuationAccess();
        if (original) {
          // Bind the normal session permission dialog to the executable handle,
          // preserving its revision and native confirmation on a new full grant.
          if (adapterId !== original.adapterId) return false;
          const requested = scope(), previewRef = ctx._ref, draft = ctx._sessionOptions;
          const previous = draft.accessMode;
          // Preserve an explicit restriction until the native change succeeds.
          let openingMode = original.mode;
          if (previous === 'readonly' || previous === 'standard' && original.mode === 'full') openingMode = previous;
          draft.accessMode = openingMode;
          let opened;
          try { opened = await ctx._ensure(ctx._sessionId, previewRef); }
          finally {
            if (ctx._ref === previewRef && ctx._sessionOptions === draft && draft.accessMode === openingMode) {
              if (previous) draft.accessMode = previous;
              else delete draft.accessMode;
            }
          }
          const ref = ctx._ref;
          const current = () => !destroyed && samePage(requested) && ctx._ref === ref &&
            !ctx._snap?.localReplica && !ctx._snap?.execution?.readOnly && (!ctx._snap?.adapterId || ctx._snap.adapterId === adapterId);
          if (!opened || !ref || ref === previewRef || !current()) return false;
          const policy = ctx._snap.nextAccessPolicy || ctx._snap.accessPolicy;
          if (policy?.mode !== openingMode) {
            global.petSay?.(global.SoduWorkI18n?.translateText?.('权限状态已变化，请重新选择') || '权限状态已变化，请重新选择');
            return false;
          }
          const result = await api().setAccessMode(ref, mode, policy.revision, { anchor });
          if (!current()) return false;
          if (result?.snapshot || result?.accessPolicy) updateAccess(ctx, result);
          if (!result?.ok && !result?.cancelled) global.petSay?.(result?.reason || '权限更新失败，请重试');
          return !!result?.ok;
        }
        if (devicePreview() && mode === 'full') return false;
        discardStaleChoice();
        const requested = choiceScope = scope(), oldDraft = ctx._sessionOptions.accessDraftId;
        if (mode === 'full' && ctx._sessionOptions.accessMode === 'full' && ctx._sessionOptions.accessConsentId) return true;
        const accepted = await consent.choose(mode, adapterId, anchor);
        if (!accepted || !matches(requested)) return false;
        if (oldDraft) void api()?.revokeNewChatAccess?.({draftId:oldDraft});
        delete ctx._sessionOptions.accessDraftId; delete ctx._sessionOptions.accessConsentId;
        Object.assign(ctx._sessionOptions, consent.options());
        ctx._choices?.pick({ accessMode: mode });
        if (ctx._snap?.workOnly) void ctx._workCards?.saveDraftSelection?.();
        paint(); return true;
      },
      async ready() {
        discardStaleChoice();
        if (!active()) return true;
        const requested = scope();
        if (!await (consent?.ready() || true) || !matches(requested)) return false;
        if (devicePreview()) {
          if (ctx._snap.adapterId === 'pi') {
            // A saved resident Pi does not depend on discovery of optional Runners.
            if (!continuationAccess() && !await loadPreference(requested)) return false;
            if (!matches(requested) || ctx._snap?.adapterId !== 'pi') return false;
          } else {
            if (!loaded) await load();
            if (!matches(requested) || error) return false;
          }
          if (!ctx._snap?.devicePage && (continuationAccess() || !ctx._snap?.execution?.requirementPreview))
            ctx._sessionOptions.accessMode ||= previewMode();
          return true;
        }
        const saved = await (ctx._workCards?.ensureDraftSelectionSaved?.() ?? true);
        return saved && matches(requested);
      },
      destroy() { destroyed = true; consent?.reset(); off?.(); offRuntimes?.(); },
    };
  }
  function create(ctx) {
  let resetHistoryLoad;
  let skillLoading = null, skillLoadingPicker = null, skillRefreshQueued = false;
  const refreshSkills = () => {
    const picker = ctx._skillPicker;
    if (!picker) return;
    ctx._skillLoadSeq++;
    if (picker.invalidate?.() === false) skillRefreshQueued = false;
    else void _loadChatSkills(true);
  };
  global.addEventListener?.('soduwork:skills-changed', refreshSkills);
  global.addEventListener?.('soduwork-data-scope-changed', () => {
    resetHistoryLoad?.();
    ctx._skillLoadSeq++;
    ctx._skillPicker?.setItems([]);
    refreshSkills();
  });
  function _refreshDisclaimer(root) {
    const node = root?.querySelector?.('.ai-disclaimer [data-i18n]');
    if (!node) return;
    const source = node.getAttribute('data-i18n') || '内容由 AI 生成，请核实重要信息';
    node.textContent = global.SoduWorkI18n?.translateText?.(source) || source;
  }
  function _bindComposerLocale(root) {
    if (!root || root.dataset.disclaimerLocaleBound === 'true') return;
    const refresh = () => {
      _refreshDisclaimer(root);
      const input = root.querySelector('#nchatInput');
      const source = input?.dataset?.placeholderSource;
      if (source) input.placeholder = global.SoduWorkI18n?.translateText?.(source) || source;
    };
    root.dataset.disclaimerLocaleBound = 'true';
    global.addEventListener('soduwork-locale-change', refresh);
    refresh();
  }
function _mount({ sendingStarter = false } = {}) {
    ctx._ensureHlCss();
    // Global keyboard/outside-click behavior of the chain popover binds once; binding failure must not affect the message flow.
    try { global.ChatCrew?.bind(); } catch (error) { /* popover degrades to title */ }
    if (!document.getElementById('cpChat')) global.prepareComposePanel?.();
    const host = document.getElementById('cpChat');
    if (!host) return null;
    let el = host.querySelector('.nchat');
    if (el) { ctx._ensureCollabView(el); _bindComposerLocale(el); return el; }
    host.innerHTML =
      '<div class="nchat">' +
        '<div class="nchat-stage"><div class="nchat-main">' +
        (global.ChatChrome ? ChatChrome.header() : '') +
        '<div class="nchat-content-area">' +
          '<div class="nchat-scroll" id="nchatScroll" tabindex="0">' +
            '<div class="nchat-history-status" role="status" data-history-status></div>' +
            '<div class="nchat-inner" id="nchatList"></div>' +
            '<div class="nchat-inner nchat-draft">' +
              '<div class="nchat-task-suggest" id="nchatTaskSuggest"></div>' +
              '<div class="cp-draft" id="cpDraft"></div>' +
            '</div>' +
          '</div>' +
          '<div class="nchat-collab-slot" id="nchatCollab"></div>' +
        '</div>' +
        '<div class="nchat-foot"><div class="nchat-footin"><div class="nchat-entry-dock">' +
          '<div class="nchat-workflow-actions" data-chat-workflow-actions></div>' +
          '<div class="nchat-queue" id="nchatQueue" aria-live="polite"></div>' +
          '<div class="nchat-rework-mode" data-chat-rework hidden><span data-i18n="返修中">返修中</span>' +
            '<span data-chat-rework-title></span><button type="button" data-chat-rework-exit data-i18n="返回普通对话">返回普通对话</button></div>' +
          '<div class="nbox">' +
            '<textarea id="nchatInput" rows="1" placeholder="接着说…"></textarea>' +
            '<div class="nbar">' +
              '<div class="nbar-left">' +
                '<button type="button" class="nmeta" id="nchatMeta" title="查看上下文用量" aria-label="查看上下文用量"></button>' +
                '<button class="nmode" id="nchatMode" title="只读＝只让它看，不许写文件、不许跑命令">' +
                  '<span></span></button>' +
              '</div>' +
              '<button class="nsend" id="nchatSend" title="发送">' +
                '<svg viewBox="0 0 24 24"><path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/></svg></button>' +
            '</div>' +
          '</div>' +
          '<p class="ai-disclaimer"><span data-i18n="内容由 AI 生成，请核实重要信息">内容由 AI 生成，请核实重要信息</span></p>' +
        '</div></div></div>' +
        '</div></div>' +
      '</div>';
    if (global.WorkComposer) {
      WorkComposer.upgradeChat(host.querySelector('.nbox'), {
        picker: () => ctx._pluginMention,
        onCreate: (kind, brief) => global.SoduWorkCreation.start(ctx, kind, { brief }),
        activeCreator: () => global.SoduWorkCreation.current(ctx)?.kind,
        scope: () => JSON.stringify([ctx._viewEpoch, ctx._ref, ctx._draftScopeEpoch,
          ctx._draftOwnerScope(), ctx._pluginResolveSeq]),
        state: () => ({ cloudHandoff: ctx._snap?.cloudHandoff,
          goal: ctx._sessionOptions.intent === 'goal' || ctx._sessionOptions.mode === 'goal' }),
        changed: () => ctx._rememberConversationDraft(),
      });
      // WorkComposer owns the single nchatSend action. It changes between
      // send and stop in place, so a running turn never renders two primary
      // actions beside the composer.
    }
    const composer = host.querySelector('.nbox.work-composer');
    const rail = composer && composer.querySelector('#nchatIntentRail');
    const dock = composer && composer.closest('.nchat-entry-dock');
    const shell = dock && dock.parentElement;
    if (rail && shell) {
      shell.classList.add('nchat-compose-shell');
      dock.insertBefore(rail, dock.firstChild);
    }
    el = host.querySelector('.nchat');
    _bindComposerLocale(el);
    ctx._ensureCollabView(el);
    // Binding annotations emits input synchronously. The outgoing starter stays
    // in its own draft until admission. Seeding it here would fold a long prompt
    // into a second, unsent TXT card in the follow-up composer.
    if (!sendingStarter) el.querySelector('#nchatInput').value = ctx._conversationDraftText();
    if (ctx._withConversationDraftRestore) ctx._withConversationDraftRestore(() => _bind(el));
    else _bind(el);
    return el;
  }

function _openPluginBuilder(seed, context) {
    if (global.SoduWorkCreation?.enabled('plugin')) {
      return global.SoduWorkCreation.start(ctx, 'plugin', { brief: seed });
    }
    /*
     * Within an existing conversation, treat the plugin-development helper as this turn's
     * personal plugin. Do not create another WorkspaceHost session and lose context.
     */
    if (ctx._ref && ctx._pluginMention && typeof ctx._pluginMention.select === 'function') {
      const payload = global.PluginBuilderEntry.buildPayload(seed, context);
      const input = document.getElementById('nchatInput');
      if (typeof ctx._pluginMention.clearAction === 'function') ctx._pluginMention.clearAction();
      return Promise.resolve(ctx._pluginMention.select('local:plugin-builder', () => Boolean(ctx._ref)))
        .then((item) => {
          const selected = typeof ctx._pluginMention.selected === 'function'
            ? ctx._pluginMention.selected() : [];
          if (!item || !ctx._ref || !selected.some((row) => row && row.pluginId === 'local:plugin-builder')) return false;
          if (input) {
            input.value = payload.prefill;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
          }
          return true;
        })
        .catch((error) => {
          if (typeof petSay === 'function') petSay(String(error && error.message || error || '插件开发助手暂不可用'));
          return false;
        });
    }
    return global.PluginBuilderEntry.open(seed, context);
  }

function _loadChatSkills(force) {
    const picker = ctx._skillPicker;
    const api = global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
    if (!picker) return;
    const auth = global.SoduWorkAPI?.clientAuthSnapshot?.();
    if (auth?.state && auth.state !== 'active') {
      ctx._skillLoadSeq++; skillRefreshQueued = false; picker.setItems([]);
      return Promise.resolve();
    }
    // A changed catalog invalidates the active response, but only one trailing
    // request is needed even when several install or preference events arrive.
    if (force === true) ctx._skillLoadSeq++;
    if (skillLoading) {
      if (force === true || picker !== skillLoadingPicker) skillRefreshQueued = true;
      return skillLoading;
    }
    if (!api || typeof api.capabilities !== 'function') {
      picker.setError('\u5f53\u524d\u5ba2\u6237\u7aef\u6682\u4e0d\u652f\u6301\u56e2\u961f Skill');
      return;
    }
    const seq = ++ctx._skillLoadSeq;
    picker.setLoading(true, '\u6b63\u5728\u52a0\u8f7d\u56e2\u961f Skill\u2026');
    const task = (async () => {
    let timer;
    try {
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('capability timeout')), 12000);
      });
      const result = await Promise.race([api.capabilities({ force: force === true,
        adapterId: ctx._snap?.adapterId || ctx._sessionOptions.adapterId || '',
        executionLocation: ctx._snap?.cloudHandoff?.phase === 'committed' ? 'cloud' : ctx._sessionOptions.executionLocation,
        modelName: ctx._sessionOptions.modelName || '', modelProviderId: ctx._sessionOptions.modelProviderId || '' }), timeout]);
      if (seq !== ctx._skillLoadSeq) return;
      if (!result || result.ok === false || result.policyOk === false) {
        picker.setError((result && (result.policyReason || result.reason)) || '\u56e2\u961f Skill \u6682\u65f6\u4e0d\u53ef\u7528');
        return;
      }
      const skills = Array.isArray(result && result.skills) ? result.skills.slice() : [];
      // The capability response is authoritative for availability. Render it
      // before asking the network for optional plugin icons, otherwise a slow or
      // offline catalog leaves the palette stuck on its loading spinner.
      picker.setItems(skills);
      if (skills.some(item => !item.icon) && global.ComposeSkills && typeof ComposeSkills.withPluginIcons === 'function' &&
          global.SoduWorkAPI && typeof SoduWorkAPI.pluginCatalog === 'function') {
        Promise.resolve().then(() => (global.WorkComposer?.loadMenuPlugins?.() || global.SoduWorkAPI.pluginCatalog())).then((catalog) => {
          if (seq !== ctx._skillLoadSeq) return;
          picker.setItems(ComposeSkills.withPluginIcons(skills, catalog));
        }).catch(() => { /* catalog is optional */ });
      }
    } catch (_) {
      if (seq === ctx._skillLoadSeq) picker.setError('\u56e2\u961f Skill \u6682\u65f6\u4e0d\u53ef\u7528\uff0c\u8bf7\u68c0\u67e5\u7f51\u7edc');
    } finally {
      if (timer) clearTimeout(timer);
    }
    })();
    skillLoading = task;
    skillLoadingPicker = picker;
    task.finally(() => {
      if (skillLoading === task) { skillLoading = null; skillLoadingPicker = null; }
      const again = skillRefreshQueued; skillRefreshQueued = false;
      if (again && ctx._skillPicker) void _loadChatSkills(true);
    });
    return task;
  }

function _canStop() {
    if (global.PluginDebugCard?.canContinue?.(ctx._ref)) return false;
    const snap = ctx._snap || {}, execution = snap.execution || {}, phase = execution.quality?.phase || '';
    return ['streaming', 'queued'].includes(snap.status) || execution.running === true || execution.waitingForStart === true ||
      ['executing', 'implementing', 'reviewing', 'repairing'].includes(phase);
  }

/* Build a bounded, output-only context for explicit plugin follow-up references. */
function _pluginConversationContext(ctx) {
  const snapshot = ctx && ctx._snap;
  const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
  const rows = [];
  const clean = value => String(value || '')
    .replace(/<soduwork-internal-[^>]+>[\s\S]*?<\/soduwork-internal-[^>]+>/gi, '')
    .replace(/<soduwork-internal-[^>]+>[\s\S]*/gi, '')
    .replace(/(["']?\b(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|passwd|authorization|private[ _-]?key|token|session(?:[_-]?id)?|cookie(?:s)?|jwt|signing[_-]?key)\b["']?\s*[:=]\s*["']?)([^"'`\s,;}\]]+)/gi, (_match, prefix) => prefix + '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .trim();
  const redact = value => clean(value);
  const textOf = value => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
    if (!value || typeof value !== 'object') return '';
    if ((value.kind && value.kind !== 'text') ||
        (value.type && !['text', 'input_text', 'output_text'].includes(value.type))) return '';
    if (typeof value.text === 'string') return value.text;
    if (typeof value.output === 'string') return value.output;
    if (typeof value.result === 'string') return value.result;
    if (Array.isArray(value.content)) return textOf(value.content);
    if (Array.isArray(value.blocks)) return textOf(value.blocks);
    return '';
  };
  const seen = new Set();
  const append = (label, value) => {
    const text = redact(value);
    if (!text || seen.has(text)) return;
    seen.add(text);
    rows.push(label + text);
  };
  messages.forEach(message => {
    if (!message || message.hidden || !['assistant', 'toolResult'].includes(String(message.role || ''))) return;
    append(message.role === 'toolResult' ? 'Previous tool result:\n' : 'Previous assistant result:\n',
      textOf(message.text || message.content || message.blocks));
  });
  (Array.isArray(snapshot?.tools) ? snapshot.tools : []).forEach(tool => {
    if (!tool || !['done', 'error', 'cancelled'].includes(String(tool.state || ''))) return;
    append('Previous tool result:\n', textOf(tool.result || tool.output || tool.content));
  });
  const selected = rows.slice(-6).map(row => row.slice(-2400));
  const priorConversationText = selected.join('\n\n').slice(-12000).trim();
  return priorConversationText ? { priorConversationText } : {};
}

function bindHistoryScroll(el) {
    const scroll = el.querySelector('#nchatScroll');
    const status = el.querySelector('[data-history-status]');
    let pending = null, lastTop = scroll.scrollTop, generation = 0;
    resetHistoryLoad = () => { generation++; pending = null; status.textContent = ''; };
    async function loadOlder() {
      if (scroll.scrollTop > 48 || !ctx._ref || !el.querySelector('[data-load-older]')) return;
      const ref = ctx._ref, epoch = ctx._viewEpoch, owner = ctx._draftScopeEpoch, version = generation;
      const current = () => ref === ctx._ref && epoch === ctx._viewEpoch && owner === ctx._draftScopeEpoch &&
        generation === version && el.isConnected;
      if (pending?.()) return;
      const api = ctx._api();
      if (!api?.snapshot) return;
      const history = ctx._snap?.history || {};
      const archive = scroll.querySelector('.nchat-archive');
      const end = Number(archive?.dataset.historyStart ?? ctx._earliestLiveIndex);
      const page = Number.isSafeInteger(history.messageEnd) && end > 0 && ctx._openEarlierPage;
      const nextSize = nextMessageWindowSize(ctx._messageWindowSize);
      const atLimit = nextSize <= ctx._messageWindowSize;
      if ((archive || atLimit) && !page) return;
      pending = current;
      scroll.__soduworkScrollFollow?.pause?.();
      const tr = value => global.SoduWorkI18n?.translateText?.(value) || value;
      status.textContent = tr('正在加载更早记录…');
      let error = '';
      try {
        // Keep one expanded, interactive live window. Older cursor reads must
        // never rebuild the increasingly large tail the reader already saw.
        if (archive || atLimit || (page && ctx._messageWindowSize >= 160)) {
          await page(end, current); return;
        }
        let snapshot;
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = ctx._snap;
          const got = await api.snapshot(ref, { messageLimit: nextSize, toolLimit: nextSize * 2 });
          if (!current()) return;
          if (!got?.ok || !got.snapshot) throw Error(got?.reason);
          if (ctx._snap === before) { snapshot = mergeDevicePageSnapshot(ctx._snap, got.snapshot); break; }
          // Prefer a newer publication if it already covers the expanded window.
          if (ctx._snap?.history?.messageLimit >= nextSize) { snapshot = ctx._snap; break; }
        }
        if (!snapshot) throw Error(tr('更早的对话暂时加载失败，请稍后重试'));
        if (page && snapshot.history?.messageStart === end && ctx._messageWindowSize >= ctx._snap.messages.length) {
          await page(end, current); return;
        }
        const bounds = scroll.getBoundingClientRect();
        const anchor = scroll.__soduworkScrollFollow?.follow ? null : [...el.querySelectorAll('#nchatList > [data-message-owner]')]
          .find(node => node.getBoundingClientRect().bottom > bounds.top);
        const offset = anchor?.getBoundingClientRect().top, messageOwner = anchor?.dataset.messageOwner;
        ctx._rememberExpandedPage?.(snapshot);
        ctx._messageWindowSize = nextSize; ctx._snap = snapshot; ctx._render();
        if ((messageOwner !== null && messageOwner !== undefined)) {
          const same = el.querySelector('#nchatList > [data-message-owner="' + messageOwner + '"]');
          if (same) scroll.scrollTop += same.getBoundingClientRect().top - offset;
        }
      } catch {
        error = tr('更早的对话暂时加载失败，请稍后重试');
      } finally {
        if (pending === current) {
          pending = null;
          status.textContent = current() ? error : '';
        }
      }
    }
    scroll.addEventListener('scroll', () => {
      const up = lastTop > 48 && scroll.scrollTop <= 48;
      lastTop = scroll.scrollTop;
      if (up && !scroll.__soduworkScrollFollow?.follow) void loadOlder();
    }, { passive: true });
    // At the boundary a wheel or Home key may produce no scroll event.
    scroll.addEventListener('wheel', event => {
      if (!event.ctrlKey && event.deltaY < 0) { lastTop = scroll.scrollTop; void loadOlder(); }
    }, { passive: true });
    scroll.addEventListener('keydown', event => {
      if (event.target === scroll && ['Home', 'PageUp', 'ArrowUp'].includes(event.key)) void loadOlder();
    });
  }

function _bindWorkbenchReference(el) {
    el.addEventListener('soduwork-workbench-reference', (event) => {
      const detail = event.detail || {}, value = String(detail.text || '').trim();
      const target = el.querySelector('#nchatInput');
      if (!value || !target) return;
      if (detail.attachment) {
        const picker = ctx._messageAttachments;
        if (!picker || global.ChatStatus?.canSendHistoryDraft?.(ctx._snap) || ctx._snap?.cloudHandoff?.workflow === true) {
          global.petSay?.('当前对话暂不支持引用附件');
          return;
        }
        if (!(detail.attachment instanceof File) || detail.attachment.type !== 'image/svg+xml') return;
        picker.add([detail.attachment], 'workbench');
        // The picker may refuse a duplicate or an input over its limits.
        if (!picker.files().includes(detail.attachment)) return;
      }
      const current = String(target.value || '').trimEnd();
      target.value = current ? current + '\n' + value : value;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.focus();
      if (typeof petSay === 'function') petSay(detail.kind === 'browser-element'
        ? '网页元素已引用到对话输入框'
        : detail.kind === 'browser' ? '网页已引用到对话输入框' : '文件已引用到对话输入框');
    });
  }

function _bind(el) {
    bindHistoryScroll(el);
    const input = el.querySelector('#nchatInput');
    const needsRelocation = () => global.ChatStatus?.needsWorkspaceRelocation?.(ctx._snap);
    // A recovered history only carries text to the fresh conversation.
    const preventHistoryFilePaste = event => {
      if (!needsRelocation() && !global.ChatStatus?.canSendHistoryDraft?.(ctx._snap) && !(ctx._snap?.cloudHandoff?.workflow === true)) return;
      const transfer = event.clipboardData || event.dataTransfer;
      if (Array.from(transfer?.types || []).includes('Files')) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    input.addEventListener('paste', preventHistoryFilePaste, true);
    const composer = input.closest?.('.nbox');
    for (const type of ['dragover', 'drop']) composer?.addEventListener(type, preventHistoryFilePaste, true);
    el.querySelector('[data-chat-rework-exit]')?.addEventListener('click', () => {
      ctx._discardComposerRework();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      ctx._render();
      input.focus();
    });
    if (global.ComposeSkills) {
      ctx._skillPicker = ComposeSkills.create({
        host: el.querySelector('.nbox'), input, loading: false,
        onRefresh: force => _loadChatSkills(force),
        onChange: names => {
          el.dataset.skillCount = String(names.length);
          ChatTools.paintSendButton(el, ctx._runtimeBusy(), ctx._messageAttachments, ctx._stopState, _canStop(), ctx._sendState);
          ctx._rememberConversationDraft();
        },
        say: (message) => { if (typeof petSay === 'function') petSay(message); },
      });
    }
    if (global.ChatPluginMention) {
      ctx._pluginMention = ChatPluginMention.create({
        input, host: el.querySelector('.nbox'),
        formHost: () => el.querySelector('.nchat-draft'),
        formAnchor: () => el.querySelector('#nchatTaskSuggest'),
        questionScope: () => ctx._viewEpoch,
        inputText: () => ctx._messageAttachments?.submissionText?.(input.value) ?? input.value,
        inputContext: () => ({
          attachmentNames: ctx._messageAttachments ? ctx._messageAttachments.names() : [],
          ..._pluginConversationContext(ctx),
        }),
        catalog: async ({ fresh } = {}) => {
          if (!global.SoduWorkAPI || typeof SoduWorkAPI.pluginCatalog !== 'function') throw new Error('Plugin service unavailable');
          return global.WorkComposer?.loadMenuPlugins?.(fresh, 5000) || SoduWorkAPI.pluginCatalog();
        },
        actions: () => global.PluginUIHost ? PluginUIHost.actions() : [],
        createPlugin: (seed, context) => _openPluginBuilder(seed, context),
        debugPlugin: item => ctx._openPluginDebug({ pluginId: item.pluginId,
          text: ctx._messageAttachments?.submissionText?.(input.value) ?? input.value }),
        onChange: () => ctx._rememberConversationDraft(),
        say: (message) => { if (typeof petSay === 'function') petSay(message); },
      });
    }
    if (global.ChatMateMention) {
      ctx._mateMention = ChatMateMention.create({
        input, host: el.querySelector('.nbox'),
        mates: () => SoduWorkAPI.listTeammates(),
        send: (uid, text, outputs) => SoduWorkAPI.sendMateMessage(uid, text, outputs),
        context: () => ({ ref: ctx._ref, api: ctx._api(), hub: SoduWorkAPI,
          taskIds: [...new Set(((ctx._snap || {}).messages || []).map(m => m.taskId).filter(Boolean))] }),
        progress: files => SoduWorkAPI.draftMateMessage(ChatMateMention.progressContext(ctx._snap, {
          topic: (ctx._sessionOptions.goal || '').trim(), files,
        })),
        say: (message) => { if (typeof petSay === 'function') petSay(message); },
      });
    }
    input.addEventListener('keydown', (e) => {
      // Modified combinations belong to ShortcutSettings; pickers may consume Enter first.
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
          !e.isComposing && !e.defaultPrevented) {
        if (needsRelocation()) return;
        e.preventDefault();
        if (global.ChatStatus?.canSendHistoryDraft?.(ctx._snap) || (ctx._snap?.cloudHandoff?.workflow === true)) {
          ctx._send(); return;
        }
        const hasPayload = global.ChatTools?.composerHasPayload
          ? global.ChatTools.composerHasPayload(el, ctx._messageAttachments)
          : Boolean(String(input.value || '').trim());
        if ((ctx._sendState === 'sending' && !_canStop()) || ctx._stopState === 'requested') return;
        // Enter queues follow-ups. Only the stop button can cancel or retry a stop.
        if (_canStop() && !hasPayload) return;
        ctx._send();
      }
    });
    input.addEventListener('input', () => {
      ctx._rememberConversationDraft();
      if (input.dataset) input.dataset.editRevision = String(Number(input.dataset.editRevision || 0) + 1);
      // CSS caps growth to the viewport and scrolls internally, including restored drafts.
      input.style.height = 'auto';
      ChatTools.paintSendButton(el, ctx._runtimeBusy(), ctx._messageAttachments, ctx._stopState, _canStop(), ctx._sendState);
    });
    el.querySelector('[data-close-chat-rework]')?.addEventListener('click', () => {
      ctx._discardComposerRework?.();
      ctx._sessionOptions = { ...ctx._sessionOptions, reworkSession: false };
      ctx._render();
      input.focus();
    });
    el.querySelector('#nchatSend').addEventListener('click', () => {
      if (needsRelocation()) return;
      if (global.ChatStatus?.canSendHistoryDraft?.(ctx._snap) || ctx._snap?.cloudHandoff?.workflow === true) {
        ctx._send(); return;
      }
      if ((ctx._sendState === 'sending' && !_canStop()) || ctx._stopState === 'requested') return;
      if (_canStop()) { ctx._cancel(); return; }
      ctx._send();
    });
    const draftControls = createDraftControls(ctx);
    // A protected archive is a passive view. Reopen the owner's native
    // session on an explicit picker click before accepting any changes.
    const needsOwnerModel = () => Boolean(ctx._snap?.execution?.ownerHistoryPreview &&
      ctx._snap.execution.canContinueOnDevice && (ctx._sessionOptions.ownerModelUnavailable ||
        ctx._snap.modelSelection?.model?.missing));
    let pickerRequest = 0, showingPageOptions = false;
    async function activatePicker(event) {
      // A text-only page has a badge but no authenticated policy. Reuse an
      // in-flight detail read, or ask for the same passive preview on click.
      const accessPage = !showingPageOptions && event.currentTarget === el.querySelector('#nchatMode') &&
        ctx._snap?.devicePage && !ctx._snap.deviceLive && !ctx._sessionOptions.deviceRuntimeSelected &&
        ctx._snap.execution?.canContinueOnDevice && ctx._ref;
      if (!accessPage && !ctx._snap?.execution?.ownerHistoryPreview && !needsRelocation()) return;
      const modelButton = event.currentTarget === el.querySelector('#nchatModel .nmodel-button');
      if (modelButton && needsOwnerModel() && !needsRelocation()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (needsRelocation() || !ctx._ref || !ctx._snap.execution.canContinueOnDevice) return;
      const button = event.currentTarget, ref = ctx._ref, id = ctx._sessionId;
      const request = ++pickerRequest, epoch = ctx._viewEpoch, scope = ctx._draftScopeEpoch, owner = ctx._draftOwnerScope?.();
      let opened;
      if (accessPage) {
        const current = ctx._openingTask;
        if (current && (current.previewRef !== ref || !current.previewOnly)) return;
        opened = await (current || ctx._ensure(id, ref, '', '', { previewOnly: true })).catch(() => false);
      } else opened = await ctx._ensure(id, ref);
      if (request !== pickerRequest || epoch !== ctx._viewEpoch || scope !== ctx._draftScopeEpoch ||
          owner !== ctx._draftOwnerScope?.() || id !== ctx._sessionId || !button.isConnected) return;
      if (accessPage) {
        // A refusal leaves only the restricted page choices available.
        if (!ctx._ref || !ctx._snap?.execution?.canContinueOnDevice || needsRelocation() ||
            (!opened && ctx._ref !== ref)) return;
        showingPageOptions = true;
        try { button.click(); } finally { showingPageOptions = false; }
      } else if (modelButton && ctx._ref === ref && needsOwnerModel()) button.click();
      else if (opened && ctx._ref && ctx._ref !== ref && !ctx._snap?.localReplica &&
          !ctx._snap?.execution?.readOnly && !ctx._snap?.execution?.ownerHistoryPreview) button.click();
    }
    for (const selector of ['#nchatMode', '#nchatRuntime', '#nchatModel .nmodel-button'])
      el.querySelector(selector)?.addEventListener('click', activatePicker, true);
    // The access picker can be opened with a keyboard or pointer. Do not probe
    // installed agents just because the transcript or its footer is visible.
    el.querySelector('#nchatMode')?.addEventListener('click', () => draftControls.prepareAccess());
    if (global.ChatComposerControls) ctx._composerControls = ChatComposerControls.create(el, {
      draft: draftControls,
      async recoverOwnerModel(name, providerId) {
        if (!needsOwnerModel() || !ctx._ref || !name) return false;
        const options = ctx._sessionOptions;
        options.ownerModelPick = { name, providerId };
        try { return await ctx._ensure(ctx._sessionId, ctx._ref); }
        finally { delete options.ownerModelPick; }
      },
      state: () => {
        const snapshot = ctx._snap, execution = snapshot?.execution;
        const ownerHistory = Boolean(ctx._ref && execution?.ownerHistoryPreview);
        const saved = ownerHistory && execution.continuationAccess;
        const adapterId = snapshot?.adapterId || ctx._sessionOptions.adapterId || 'pi';
        // Cached transcripts have no handle. Owner previews carry only a
        // verified display mode and cannot acquire a draft policy by default.
        const current = ctx._ref && !ownerHistory ? snapshot : null;
        const state = {
          ownerHistory, ownerModelRecovery: needsOwnerModel(),
          deviceModelSelected: !!ctx._sessionOptions.deviceModelSelected,
          ref: ctx._ref, devicePage: snapshot?.devicePage === true || ownerHistory,
          restoringHistory: Boolean(ctx._sessionId && !ctx._ref && !snapshot?.workOnly && !snapshot?.openBlocked),
          readOnlyHistory: !!snapshot?.localReplica && !execution?.canContinueOnDevice,
          adapterId, displayName: snapshot?.displayName || ctx._sessionOptions.displayName, model: ctx._model,
          mode: ctx._mode, accessPolicy: current?.accessPolicy, nextAccessPolicy: current?.nextAccessPolicy, accessControl: current?.accessControl,
          previewAccessMode: saved?.adapterId === adapterId ? saved.mode : undefined,
          legacyAccess: ownerHistory && adapterId === 'pi' && execution.legacyAccess === true,
          selection: snapshot?.modelSelection, thinking: snapshot?.thinking,
          taskRuntime: ctx._activeCollabTaskId && !(ctx._sessionOptions.acceptanceSession || ctx._sessionOptions.acceptanceExecutionSession) &&
            global.RequirementSessionContext?.executionRuntime(ctx._collabTasks?.get(ctx._activeCollabTaskId)?.task ||
              (ctx._collaborationTask?.id === ctx._activeCollabTaskId ? ctx._collaborationTask : null),
            ctx._sessionId, execution?.taskExecutions),
          cloudHandoff: current?.cloudHandoff, busy: ctx._runtimeBusy(), runtimeSwitching: snapshot?.runtimeSwitching,
          recoveryRequired: execution?.recoveryRequired, recoveryReason: snapshot?.statusText, ...draftControls.state(),
        };
        const pending = ownerHistory && ctx._sessionOptions.ownerPendingChoice;
        if (pending) {
          // A replacement for a removed model must come from the original
          // runtime's catalog, even if the text page had a pending switch.
          if (!state.ownerModelRecovery && pending.deviceRuntimeSelected) {
            state.adapterId = pending.adapterId;
            state.displayName = pending.displayName;
            state.previewAccessMode = undefined;
          }
          if (!state.ownerModelRecovery && (pending.deviceRuntimeSelected || pending.deviceModelSelected)) {
            state.selection = pending.selection;
            state.deviceModelSelected = true;
            state.thinking = undefined;
          }
          if (pending.accessMode && state.previewAccessMode !== 'readonly') state.previewAccessMode = pending.accessMode;
        }
        ctx._choices?.display(state);
        return state;
      },
      say: message => { if (typeof petSay === 'function') petSay(message); },
      catalogChanged: state => {
        el.dataset.modelCatalogBlocked = String(state.blocked);
        el.dataset.modelCatalogReason = state.reason || '';
        ChatTools.paintSendButton(el, ctx._runtimeBusy(), ctx._messageAttachments, ctx._stopState, _canStop(), ctx._sendState);
      },
      accessChanged: result => updateAccess(ctx, result),
      renderQueue: () => ctx._renderQueue(el),
      updateQueue: ctx._updateQueueOrder,
      runtimeSelected: result => { const draft = draftControls.active();
        ctx._choices?.clear();
        delete ctx._sessionOptions.archivedModelName;
        if (result.snapshot) ctx._snap = result.snapshot;
        if (ctx._snap?.devicePage && ctx._ref) {
          ctx._sessionOptions.deviceRuntimeSelected = true;
          delete ctx._sessionOptions.deviceModelSelected;
          delete ctx._snap.previewAccessMode;
        }
        ctx._sessionOptions.adapterId = result.snapshot?.adapterId || result.adapterId;
        ctx._sessionOptions.displayName = result.snapshot?.displayName || result.displayName;
        ctx._sessionOptions.modelName = result.snapshot?.modelSelection?.name || '';
        ctx._sessionOptions.modelLabel = result.snapshot?.modelSelection?.model?.label || ctx._sessionOptions.modelName;
        ctx._sessionOptions.modelProviderId = result.snapshot?.modelSelection?.providerId || '';
        if (draft) {
          ctx._sessionOptions.reasoningEffort = ''; ctx._sessionOptions.thinkingLevel = '';
          if (ctx._snap?.execution?.canContinueOnDevice && ctx._sessionOptions.accessMode === 'full')
            delete ctx._sessionOptions.accessMode;
        }
        ctx._model = result.snapshot?.modelSelection?.model || null;
        if (draft && ctx._snap?.workOnly) void ctx._workCards?.saveDraftSelection?.(); ctx._render(); },
      modelSelected: (selection, manual) => { const draft = draftControls.active();
        if (manual) {
          if (draft) ctx._choices?.pick({ selection, effort: '', removed: null });
          else ctx._choices?.clear();
        }
        if (ctx._snap?.devicePage && ctx._ref || manual && ctx._snap?.execution?.canContinueOnDevice)
          ctx._sessionOptions.deviceModelSelected = true;
        const providerId = selection.providerId || selection.model?.providerId || '';
        if (draft && (ctx._sessionOptions.modelName !== selection.name || (ctx._sessionOptions.modelProviderId || '') !== providerId)) {
          ctx._sessionOptions.reasoningEffort = ''; ctx._sessionOptions.thinkingLevel = '';
        }
        if (ctx._snap) {
          ctx._snap = { ...ctx._snap, modelSelection: selection };
          if (ctx._ref && !draft) ctx._rememberConversationSnapshot(ctx._sessionId, ctx._snap);
        }
        ctx._sessionOptions.modelName = selection.name;
        ctx._sessionOptions.modelProviderId = providerId;
        ctx._sessionOptions.modelLabel = selection.model?.label || selection.name;
        if (draft && ctx._snap?.workOnly) void ctx._workCards?.saveDraftSelection?.(); ctx._render(); },
      modelAvailabilityChanged: (selection, confirmedHubLabel) => {
        if (ctx._snap) {
          ctx._snap = { ...ctx._snap, modelSelection: selection };
          if (selection.model?.missing) ctx._choices?.removed(selection);
          if (confirmedHubLabel || selection.model?.missing)
            ctx._rememberConversationSnapshot(ctx._sessionId, ctx._snap, confirmedHubLabel);
        }
        ctx._render();
      },
      thinkingChanged: thinking => { if (ctx._snap) ctx._snap.thinking = thinking;
        if (draftControls.active()) {
          if (ctx._sessionOptions.adapterId === 'codex' || global.SoduWorkModelChoice?.parseVendorModelRef?.(ctx._sessionOptions.modelName)) ctx._sessionOptions.reasoningEffort = thinking.level || '';
          else ctx._sessionOptions.thinkingLevel = thinking.level || '';
          ctx._choices?.pick({ effort: thinking.level || '' });
          if (ctx._snap?.workOnly) void ctx._workCards?.saveDraftSelection?.(); }
        if (ctx._composerControls && typeof ctx._composerControls.render === 'function') ctx._composerControls.render(); },
    });
    el.querySelector('[data-chat-requirement]')?.addEventListener('click', () => {
      if (ctx._collabState?.().picker?.open) ctx._collabAction?.('picker-close');
      else void ctx._openTaskPicker();
    });
    el.querySelector('#nchatQueue').addEventListener('click', (event) => {
      const rework = event.target.closest('[data-task-rework]');
      if (rework) { void ctx._collabAction('rework-task', { taskId: rework.getAttribute('data-task-rework') }); return; }
      const receipt = event.target.closest('[data-task-receipt]');
      if (receipt) { ctx._collabAction('open-task', { taskId: receipt.dataset.taskReceipt }); return; }
      const button = event.target.closest('[data-queue-cancel]');
      if (button) { ctx._cancelQueued(button.getAttribute('data-queue-cancel')); return; }
      const action = event.target.closest('[data-queue-action]');
      if (action) void ctx._queueAction(action.dataset.queueAction, action.dataset.queueId || '', action.dataset.taskId || '');
    });
    el.querySelector('#nchatTaskSuggest').addEventListener('click', async (event) => {
      if (event.target.closest('[data-acceptance-plugin-picker]')) {
        if (ctx._pluginMention && typeof ctx._pluginMention.open === 'function') {
          ctx._pluginMention.open();
        } else if (typeof petSay === 'function') {
          petSay('插件选择器暂时不可用，请稍后重试');
        }
        return;
      }
      if (event.target.closest('[data-task-start-cancel]')) {
        ctx._taskStartPrompt = null; ctx._renderTaskStartPrompt(); return;
      }
      const dispatch = event.target.closest('[data-task-start-dispatch]');
      if (dispatch) {
        const select = document.getElementById('nchatTaskAgent');
        const candidate = (ctx._taskStartPrompt && ctx._taskStartPrompt.agents || []).find((row) =>
          String(row && row.id) === String(select && select.value));
        if (candidate) await ctx._startTask(ctx._taskStartPrompt.task, { candidate, retry: ctx._taskStartPrompt.retry });
        return;
      }
      if (event.target.closest('[data-task-start-confirm]')) {
        if (ctx._collaborationTask) await ctx._startTask(ctx._collaborationTask, {fromComposer:true});
        return;
      }
      const choice = event.target.closest('[data-task-start-id]');
      if (choice) {
        const item = (ctx._taskStartPrompt && ctx._taskStartPrompt.tasks || []).find((task) => String(task.id) === choice.getAttribute('data-task-start-id'));
        if (item) {
          ctx._bindCollaborationTask(item.id, item.title);
          ctx._taskStartPrompt = { kind: 'confirm', title: item.title };
          ctx._renderTaskStartPrompt();
        }
        return;
      }
      ctx._proposalAction(event);
    });
    ctx._paintBar();
    if (global.ChatChrome) ChatChrome.bind(el, () => ({
      ref: ctx._ref, sessionId: ctx._sessionId, viewEpoch: ctx._viewEpoch, snapshot: ctx._snap,
    }));
    if (global.LibraryTransfer?.bindSession) global.LibraryTransfer.bindSession(() => ({
      ref: ctx._ref, sessionId: ctx._sessionId,
      conversationTitle: (global.ChatChrome?.sessionTitle || '').trim(),
    }));
    if (global.ConversationAttachments) {
      ctx._messageAttachments = ConversationAttachments.create({
        host: el.querySelector('.nbox'), input, fileInput: el.querySelector('#nchatFile'),
        button: null, tray: el.querySelector('#nchatAtts'),
        librarySource: () => ({ sessionId: ctx._sessionId, conversationTitle: (global.ChatChrome?.sessionTitle || '').trim() }),
        say: (message) => { if (typeof petSay === 'function') petSay(message); },
        onChange: () => {
          ctx._pluginMention?.refresh?.();
          ctx._rememberConversationDraft();
          ChatTools.paintSendButton(el, ctx._runtimeBusy(), ctx._messageAttachments, ctx._stopState, _canStop(), ctx._sendState);
        },
      });
    }
    if (global.ChatWorkbench) ChatWorkbench.bind(el, () => ({
      ref: ctx._ref, sessionId: ctx._sessionId || ctx._draftKey, viewEpoch: ctx._viewEpoch,
      outputsReady: Boolean(ctx._outAt), openBlocked: ctx._snap?.openBlocked,
      // A device page owns a text reader, not an output handle. Ask the same
      // history viewer used by "load original" for an authorized artifact index.
      prepareDeviceOutputs: ctx._snap?.devicePage && ctx._ref && !ctx._outAt ? async () => {
        if (document.documentElement.classList.contains('soduwork-auth-pending') ||
            ctx._sessionOptions?.relocateWorkspace || ctx._snap?.workOnly) return false;
        return ctx._ensure(ctx._sessionId, ctx._ref);
      } : undefined,
      cwd: ctx._wd?.dir, intent: ctx._sessionOptions, pending: ctx._pending,
      revealTool(id) {
        const tool = ctx._snap?.tools?.find(item => String(item.id) === id);
        if (!tool) return;
        const size = (ctx._snap.messages?.length || 0) - Math.max(0, Number(tool.after) || 0);
        if (size > ctx._messageWindowSize) { ctx._messageWindowSize = size; ctx._render(); }
      },
    }));
    if (global.ChatWorkbenchAnnotations) ChatWorkbenchAnnotations.bind(el, {
      scope: () => ctx._sessionId || ctx._ref || 'draft:' + ctx._viewEpoch,
      ref: () => ctx._ref, send: batch => ctx._sendCore(null, { annotationBatch: batch }),
      changed: () => { if (global.ChatWorkbench) ChatWorkbench.syncAnnotations(); },
    });
    _bindWorkbenchReference(el);
    el.addEventListener('soduwork-workbench-send-annotations', () => {
      if (global.ChatWorkbenchAnnotations) {
        void ChatWorkbenchAnnotations.submit(batch => ctx._sendCore(null, { annotationBatch: batch }));
      }
    });
    el.querySelector('#nchatList').addEventListener('keydown', (e) => {
      if (!e.target.matches('[data-chat-app]') || !['Enter', ' '].includes(e.key)) return;
      e.preventDefault(); e.target.click();
    });
    function handleMessageContent(e, historyPage) {
      if (ctx._snap?.devicePage && !historyPage) {
        const button = e.target.closest('[data-device-expand]');
        if (button) {
          const ref = ctx._ref;
          button.disabled = true;
          const expand = async () => {
            const result = await ctx._api().snapshot(ref, { expandMessage: Number(button.dataset.deviceExpand) });
            if (ctx._ref !== ref || !button.isConnected) return;
            if (!result?.ok || result.message?.historyDisplayTruncated)
              throw Error(global.SoduWorkI18n?.translateText?.('消息暂时无法完整展开') || '消息暂时无法完整展开');
            const text = document.createElement('pre');
            text.className = 'nchat-device-text';
            text.dataset.userContent = '';
            text.textContent = result.message.text;
            button.replaceWith(text);
          };
          void expand().catch(error => {
            if (button.isConnected && ctx._ref === ref) global.petSay?.(error.message);
          }).finally(() => { if (button.isConnected) button.disabled = false; });
          return true;
        }
      }
      const attachmentImage = e.target.closest('[data-catt-message-image]');
      const attachmentFile = e.target.closest('[data-catt-message-file]');
      if (attachmentImage || attachmentFile) {
        if (!global.ConversationAttachments) return true;
        const ref = historyPage?.ref || ctx._ref, epoch = ctx._viewEpoch, owner = ctx._draftScopeEpoch;
        const isCurrent = () => ctx._viewEpoch === epoch && ctx._draftScopeEpoch === owner &&
          (historyPage ? e.target.isConnected && global.LocalChatFork.pageFor(e.target) === historyPage : ctx._ref === ref);
        const options = { ref, api: ctx._api(), isCurrent, say: text => { if (isCurrent()) global.petSay?.(text); } };
        if (attachmentImage) void ConversationAttachments.openMessageImage(attachmentImage, options);
        else void ConversationAttachments.openMessageFile(attachmentFile, options);
        return true;
      }
      const copyMessage = e.target.closest('[data-copy-message]');
      if (copyMessage) {
        const afterBlock = Number(copyMessage.getAttribute('data-copy-after-block') ?? -1);
        const sources = Array.from(copyMessage.closest('.nmsg.ai')?.querySelectorAll('.ntext .nmd') || [])
          .filter(source => afterBlock < 0 || Number(source.closest('.ntext')?.dataset.block) > afterBlock);
        const value = sources.length ? sources.map(source => source.innerText).join('\n\n') : (copyMessage.getAttribute('data-copy-message') || '');
        const html = sources.map(source => source.innerHTML).join('<br><br>');
        copyMessage.disabled = true;
        (async () => {
          let ok = false;
          try {
            if (html && navigator.clipboard?.write && global.ClipboardItem) {
              await navigator.clipboard.write([new ClipboardItem({
                'text/html': new Blob([html], { type: 'text/html' }),
                'text/plain': new Blob([value], { type: 'text/plain' }),
              })]);
              ok = true;
            } else if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); ok = true; }
          } catch (_) {}
          if (!ok) {
            try {
              const area = document.createElement('textarea'); area.value = value; area.setAttribute('readonly', '');
              area.style.cssText = 'position:fixed;opacity:0;pointer-events:none'; document.body.appendChild(area);
              area.select(); ok = document.execCommand('copy'); area.remove();
            } catch (_) {}
          }
          copyMessage.disabled = false;
          copyMessage.classList.toggle('is-copied', ok);
          copyMessage.setAttribute('aria-label', ok ? '已复制' : '复制失败');
          copyMessage.title = ok ? '已复制' : '复制失败';
          if (ok) setTimeout(() => { if (copyMessage.isConnected) { copyMessage.classList.remove('is-copied'); copyMessage.title = '\u590d\u5236\u5185\u5bb9'; copyMessage.setAttribute('aria-label', copyMessage.title); } }, 1200);
          if (!ok && typeof petSay === 'function') petSay('暂时没能复制，请选中文字后按 Ctrl+C');
        })();
        return true;
      }
      return false;
    }
    function openMarkdownLink(e) {
      const link = e.target.closest('.nmd a[href],.nmd a[data-output-href]');
      if (link) {
        e.preventDefault();
        const href = link.getAttribute('data-output-href') || link.getAttribute('href') || '';
        const opened = global.ChatWorkbench && typeof ChatWorkbench.openLink === 'function'
          ? ChatWorkbench.openLink(href, { source: link }) : false;
        if (!opened && /^https?:\/\//i.test(href) && global.soduWorkAPI &&
            typeof global.soduWorkAPI.openExternal === 'function') {
          global.soduWorkAPI.openExternal(href);
        } else if (!opened && global.ChatOutputLinks?.markdownPath(href)) {
          const previous = link.closest('.nmsg.ai[data-delivery-current="false"]') || ctx._snap?.localReplica;
          global.petSay?.(previous ? '找不到可核验的历史原件，无法还原当时的版本' : '这条会话中没有可打开的对应文件');
        }
        return true;
      }
      return false;
    }
    function handleLibraryAction(target) {
      const save = target.closest('[data-library-output]');
      const bundle = target.closest('[data-library-bundle]');
      if (bundle) { void global.LibraryTransfer?.downloadBundle(bundle); return true; }
      if (!save) return false;
      if (!save.disabled) void global.LibraryTransfer?.saveDecorated(save);
      return true;
    }
    function handleDeliveryAction(target) {
      const action = target.closest('[data-delivery-export-version],[data-delivery-reveal],[data-delivery-archive],[data-delivery-retry],[data-delivery-local],[data-cloud-artifact-url]');
      if (!action) return false;
      void global.ChatDeliveries?.handle(action, ctx._api(), ctx._ref);
      return true;
    }
    // Archived pages expose reading actions. Live task and session commands
    // stay delegated to the active message list.
    el.querySelector('#nchatScroll').addEventListener('click', event => {
      const page = global.LocalChatFork?.pageFor?.(event.target);
      if (page) {
        if (handleMessageContent(event, page)) return;
        if (handleLibraryAction(event.target)) return;
        if (global.ChatTools.toggleGroup(event.target, page.groups)) return;
        const link = event.target.closest('.nmd a[href],.nmd a[data-output-href]');
        if (link) {
          event.preventDefault();
          const href = link.getAttribute('data-output-href') || link.getAttribute('href');
          if (/^https?:\/\//i.test(href)) {
            if (!global.ChatWorkbench?.openLink(href)) global.soduWorkAPI?.openExternal?.(href);
          } else global.petSay?.('找不到可核验的历史原件，无法还原当时的版本');
          return;
        }
        const preview = outputPreviewButton(event.target);
        if (preview) return global.ChatWorkbench?.openOutput(preview.dataset.openApp, { source: preview });
        const thinking = event.target.closest('[data-think]');
        if (thinking) return thinking.setAttribute('aria-expanded', String(thinking.closest('.nthink').classList.toggle('open')));
        const tool = event.target.closest('[data-tool]');
        if (tool) {
          const item = page.snapshot.tools.find(t => String(t.id) === tool.dataset.tool);
          const box = tool.closest('.ntool');
          if (item?.name === 'write' && typeof item.args?.content === 'string' && global.LocalChatFork.openWrite(item)) return;
          const kind = item && global.ChatTools?.render(item);
          if (kind?.readSnapshot && global.ChatTools.openSide(item)) return;
          const body = box?.querySelector('.ntool-body');
          if (body && !body.hasChildNodes()) {
            if (kind?.body) body.append(global.ChatDomPatch.htmlFragment(kind.body));
            else body.textContent = item?.result || '这一步没有可显示的详细内容。';
          }
          box?.classList.toggle('open');
        }
        const action = event.target.closest('[data-delivery-export-version],[data-delivery-reveal],[data-delivery-archive],[data-delivery-retry]');
        if (action) void global.ChatDeliveries?.handle(action, ctx._api(), page.ref);
        return;
      }
      if (!event.target.closest('.nchat-archive') || handleMessageContent(event) || openMarkdownLink(event)) return;
      if (handleLibraryAction(event.target)) return;
      if (handleDeliveryAction(event.target)) return;
      const preview = outputPreviewButton(event.target);
      if (preview) global.ChatWorkbench?.openOutput(preview.dataset.openApp, { source: preview });
    });
    el.querySelector('#nchatList').addEventListener('click', (e) => {
      const olderTools = e.target.closest('[data-earlier-tools]');
      if (olderTools) {
        const before = ctx._snap;
        void global.ChatToolDetails?.loadEarlier(ctx, before, olderTools, () => ctx._snap === before, updated => {
          ctx._snap = updated;
          ctx._rememberExpandedPage?.(updated);
          ctx._render();
        });
        return;
      }
      const crewAnchor = e.target.closest('[data-crew-run]');
      if (crewAnchor) {
        const taskId = crewAnchor.getAttribute('data-crew-task');
        if (taskId) {
          const entry = ctx._collabEntries().find((row) => row.taskId === taskId);
          global.ChatCrew?.open({ taskId, runId: crewAnchor.getAttribute('data-crew-run'),
            taskTitle: (entry && entry.title) || crewAnchor.getAttribute('data-crew-title') || '',
            anchor: crewAnchor,
            loadTrace: (id) => {
              const live = ctx._collabEntries().find((row) => row.taskId === id);
              if (live && live.trace) return live.trace;
              return SoduWorkAPI.taskTrace(id);
            } });
        }
        return;
      }
      const localBranch = e.target.closest('[data-local-fork]');
      if (localBranch) { global.LocalChatFork?.reply(ctx, localBranch); return; }
      const branchButton = e.target.closest('[data-branch-conversation]');
      if (branchButton) {
        if (ctx._ref) void global.ChatCloudHandoff?.branch?.(ctx._ref);
        return;
      }
      const rework = e.target.closest('[data-task-rework]');
      if (rework) { void ctx._collabAction('rework-task', { taskId: rework.getAttribute('data-task-rework') }); return; }
      const receipt = e.target.closest('[data-task-receipt]');
      if (receipt) { ctx._collabAction('open-task', { taskId: receipt.getAttribute('data-task-receipt') }); return; }
      const detailRetry = e.target.closest('[data-tool-detail-retry]');
      if (detailRetry) { global.ChatToolDetails?.activate(ctx, detailRetry.dataset.toolDetailRetry, true); return; }
      const read = e.target.closest('[data-dks-read]');
      if (read) { global.TaskExecutionStream?.openRead(read, ctx._collabEntries()); return; }
      const taskTool = e.target.closest('[data-dks-tool]');
      if (taskTool) {
        const card = taskTool.closest('.ntool,.nthink');
        const open = taskTool.getAttribute('aria-expanded') !== 'true';
        taskTool.setAttribute('aria-expanded', String(open));
        if (card) {
          card.classList.toggle('open', open);
          if (card.classList.contains('nthink')) card.dataset.dksUserOpen = String(open);
          if (open) global.TaskExecutionStream?.hydrateTool(taskTool, ctx._collabEntries());
        }
        return;
      }
      if (handleMessageContent(e)) return;
      const appCard = e.target.closest('[data-chat-app]');
      if (appCard && e.target.closest('.appsx-set')) {
        void global.SoduWorkApps.settingsById(appCard.dataset.chatApp)
          .catch(error => global.petSay?.(String(error.message || error)));
        return;
      }
      if (appCard && e.target.closest('.appsx-fav')) {
        const active = global.SoduWorkApps.toggleFavoriteApp(appCard.dataset.chatApp);
        el.querySelectorAll('[data-chat-app]').forEach(card => {
          if (card.dataset.chatApp !== appCard.dataset.chatApp) return;
          const button = card.querySelector('.appsx-fav');
          button.classList.toggle('is-fav', active); button.setAttribute('aria-pressed', String(active));
          button.title = active ? '取消常用' : '收藏为常用'; button.setAttribute('aria-label', button.title);
        });
        global.SoduWorkApps.render(false);
        return;
      }
      const openApp = e.target.closest('[data-chat-open-app]') || appCard;
      if (openApp) {
        if (openApp.disabled || appCard?.getAttribute('aria-busy') === 'true') return;
        const button = appCard?.querySelector('[data-chat-open-app]') || openApp;
        button.disabled = true; appCard?.setAttribute('aria-busy', 'true');
        void Promise.resolve().then(() => {
          if (!global.SoduWorkApps?.openById) throw Error('应用打开入口暂不可用，请从应用列表打开');
          return global.SoduWorkApps.openById(appCard?.dataset.chatApp || openApp.dataset.chatOpenApp);
        }).catch(error => { global.petSay?.(String(error.message || error)); })
          .finally(() => { if (button.isConnected) button.disabled = false; appCard?.removeAttribute('aria-busy'); });
        return;
      }
      const newChat = e.target.closest('[data-new-chat-from-history]');
      if (newChat) { void ctx._openHistoryDraft?.({ button: newChat }); return; }
      const pluginRetry = e.target.closest('[data-plugin-retry]');
      const pluginNewSession = e.target.closest('[data-plugin-new-session]');
      const sessionRetry = e.target.closest('[data-session-retry]');
      const modelRetry = e.target.closest('[data-model-retry]');
      const modelCatalogRetry = e.target.closest('[data-model-catalog-retry]');
      if (sessionRetry) { sessionRetry.disabled = true; void Promise.resolve(ctx._retryOpenChat?.()).finally(() => {
        if (sessionRetry.isConnected) sessionRetry.disabled = false;
      }); return; }
      if (modelRetry) { void ctx._queueAction('retry-model', modelRetry.dataset.modelRetry); return; }
      if (modelCatalogRetry) {
        modelCatalogRetry.disabled = true;
        void Promise.resolve(ctx._composerControls?.retryModelCatalog?.()).then(ok => {
          if (ok) ctx._restoreRetryDraft();
          else ctx._render();
        }).catch(error => {
          global.petSay?.(String(error?.message || error));
          ctx._render();
        }).finally(() => {
          if (modelCatalogRetry.isConnected) modelCatalogRetry.disabled = false;
        });
        return;
      }
      if (pluginNewSession) { void ctx._openPluginAuthRecovery(); return; }
      if (pluginRetry) {
        ctx._restoreRetryDraft();
        return;
      }
      const goalAction = e.target.closest('[data-goal-action]');
      if (goalAction) {
        ctx._goalAction(goalAction.getAttribute('data-goal-action'));
        return;
      }
      if (openMarkdownLink(e)) return;
      const inlineFile = e.target.closest('.nmd code');
      if (inlineFile && !inlineFile.closest('pre, [data-open-app]') &&
          global.ChatWorkbench?.openLink?.(inlineFile.textContent, { source: inlineFile, deferredOnly: true })) return;
      if (handleDeliveryAction(e.target)) return;
      if (handleLibraryAction(e.target)) return;
      if (global.SoduWorkCreationDialogue?.openTarget(ctx, e.target)) return;
      const preview = outputPreviewButton(e.target);
      const connectorDraft = e.target.closest('[data-open-connector-draft]');
      if (connectorDraft) {
        void global.openConversationConnectorDraft?.(connectorDraft.dataset.connectorDraftRef,
          connectorDraft.dataset.openConnectorDraft, connectorDraft);
        return;
      }
      const pluginDraft = e.target.closest('[data-install-plugin-draft]');
      if (pluginDraft) {
        if (typeof global.openConversationPluginDraft === 'function') {
          void global.openConversationPluginDraft(pluginDraft.dataset.pluginDraftRef,
            pluginDraft.dataset.installPluginDraft, pluginDraft);
        }
        return;
      }
      if (preview) {
        if (global.ChatWorkbench && typeof ChatWorkbench.openOutput === 'function') {
          ChatWorkbench.openOutput(preview.getAttribute('data-open-app'), { source: preview });
        }
        return;
      }
      const summary = e.target.closest('[data-chat-summary-open]');
      if (summary) {
        if (global.ChatChrome && typeof ChatChrome.openSummary === 'function') ChatChrome.openSummary();
        return;
      }
      const output = e.target.closest('[data-open-out]');
      if (output) {
        const api = ctx._api();
        if (api && typeof api.openOutput === 'function') api.openOutput(ctx._ref, output.getAttribute('data-open-out'));
        return;
      }
      const folder = e.target.closest('[data-open-output-folder]');
      if (folder) {
        const api = ctx._api();
        if (api && typeof api.openOutputFolder === 'function') api.openOutputFolder(ctx._ref);
        return;
      }
      const th = e.target.closest('[data-think]');
      if (th) {
        const k = th.getAttribute('data-think');
        const box = th.closest('.nthink');
        const on = box.classList.toggle('open');
        th.setAttribute('aria-expanded', on ? 'true' : 'false');
        if (on) { ctx._openThink.add(k); ctx._closedThink.delete(k); }
        else { ctx._openThink.delete(k); ctx._closedThink.add(k); }
        return;
      }
      if (ChatTools.toggleGroup(e.target, ctx._openToolGroup)) return;
      const tl = e.target.closest('[data-tool]');
      if (tl) {
        const k = tl.getAttribute('data-tool');
        if (global.ChatToolDetails?.activate(ctx, k)) return;
        const box = tl.closest('.ntool');
        /* Open write/edit details in the side pane instead of expanding them inline in the conversation. */
        if (box && box.hasAttribute('data-tool-side') && global.ChatTools && ChatTools.openSide) {
          const tool = (((ctx._snap || {}).tools) || []).find(x => x && String(x.id) === String(k));
          if (tool && (ChatTools.openSide(tool) || ChatTools.render(tool)?.readSnapshot)) return;
        }
        const on = box.classList.toggle('open');
        if (on) ctx._openTool.add(k); else ctx._openTool.delete(k);
        return;
      }
      const ans = e.target.closest('[data-ui-answer]');
      if (ans) ctx._answerUi(ans.getAttribute('data-ui-answer'), ans.getAttribute('data-ui-value') || '', ans);
    });
  }

  return { _bind, _bindWorkbenchReference, _mount, _loadChatSkills, _openPluginBuilder };
  }
  global.ChatComposerBindings = { create, createDraftControls, beginDeviceAccess, finishDeviceAccess, refreshDeviceLabels,
    outputPreviewButton, _nextMessageWindowSize: nextMessageWindowSize };
})(window);
