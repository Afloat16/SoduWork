/* Renderer behavior extracted without copying its owner's state. */
(function (global) {
  'use strict';
  // A history-only renderer can load this module without the brand artwork.
  const FALLBACK_HARNESS_NAMES = Object.freeze({
    pi:'Pi', codex:'Codex', 'codex-harness':'Codex Harness', opencode:'OpenCode',
    claude:'Claude Code', kimi:'Kimi Code', qwen:'Qwen Code', dsh:'DeepSeek Harness', harness2:'Google Harness²',
    amp:'Amp', antigravity:'Google Antigravity', 'claude-acp':'Claude Code ACP', codearts:'CodeArts Agent',
    codebuddy:'CodeBuddy Code', copilot:'GitHub Copilot CLI', cursor:'Cursor Agent', deveco:'DevEco Code',
    devin:'Devin CLI', dim:'DimCode', droid:'Factory Droid', grok:'Grok Build', hermes:'Hermes Agent',
    kiro:'Kiro CLI', mcode:'MiniMax Code', muse:'Muse Code', museapp:'MuseApp', omp:'Oh My Pi',
    openclaw:'OpenClaw', qoder:'Qoder CLI', qoderclicn:'Qoder CLI CN', qwenpaw:'QwenPaw',
    freehand:'FreeHand',
    reasonix:'Reasonix', traecli:'TRAE CLI', zcode:'ZCode', zeroclaw:'ZeroClaw',
  });
  const historicalNames = new Map(Object.entries(FALLBACK_HARNESS_NAMES).map(([id, name]) => [name.toLowerCase(), id]));
  function harnessName(id) {
    if (id === 'custom') return '';
    const labels = global.AgentBrand?.LABELS;
    if (labels && Object.hasOwn(labels, id)) return labels[id];
    return Object.hasOwn(FALLBACK_HARNESS_NAMES, id) ? FALLBACK_HARNESS_NAMES[id] : '';
  }
  function historicalHarnessId(value) {
    if (typeof value !== 'string') return '';
    const raw = value.trim().toLowerCase();
    // Retired runtime names remain provenance, never selectable capabilities.
    const id = raw.startsWith('runner:') ? raw.split(':').at(-1) : raw;
    if (Object.hasOwn(FALLBACK_HARNESS_NAMES, id)) return id;
    return historicalNames.get(raw) || global.AgentBrand?.canonical(value) || raw;
  }
  function historyHarnesses(row) {
    if (Array.isArray(row.usedHarnesses)) {
      // The main process supplies whole-conversation execution provenance. An
      // explicit empty set must never fall back to an unsent composer choice.
      return [...new Set(row.usedHarnesses.map(historicalHarnessId).filter(harnessName))];
    }
    if (row.pending || row.workOnly || row.count === 0) return [];
    const legacy = String(row.adapterId || row.runtime || '').toLowerCase();
    return harnessName(legacy) ? [legacy] : [];
  }
  function displayedHarnesses(row) {
    const ids = historyHarnesses(row);
    const selected = historicalHarnessId(row.draftAdapterId);
    const draft = !ids.length && row.workOnly === true && !row.live && !(row.count > 0) &&
      Boolean(harnessName(selected));
    return { ids: draft ? [selected] : ids, draft };
  }
  // Fill gaps in the preferred timeline using the nearest shared runtime as an anchor.
  function mergeUsage(observed, incoming, preferObserved = false) {
    // With no shared anchor, retain the first observation of each runtime.
    if (!incoming.some(id => observed.includes(id))) return [...new Set([...observed, ...incoming])];
    const preferred = preferObserved ? observed : incoming;
    const other = preferObserved ? incoming : observed;
    const result = [...new Set(preferred)];
    let before = result.length;
    for (const id of [...new Set(other)].reverse()) {
      const index = result.indexOf(id);
      if (index >= 0) before = index;
      else result.splice(before, 0, id);
    }
    return result;
  }
  function create(ctx) {
  function accountOwner() {
    const api = global.SoduWorkAPI;
    if (global.WorkspaceSidebarState?.accountOptions) {
      const options = global.WorkspaceSidebarState.accountOptions({ api });
      return options.writable === false ? '' : options.key;
    }
    return String(api?.taskStorageKey?.('tasks') || '');
  }
  let historyOwner = accountOwner(), historyEpoch = 0;
  let historyViewReady = false, initialHistoryPending = new Set();
  let authState = global.SoduWorkAPI?.clientAuthSnapshot?.()?.state;
  let recoveringSelection = null;
  const historyViewer = () => global.WorkspaceSidebarState?.accountOptions?.({ api: global.SoduWorkAPI }).viewer;
  let presenceSequence = 0, presenceFloor = 0;
  const presenceVersions = new Map();
  const executionFields = ['state', 'status', 'live', 'runtimeUnavailable', 'runtimeFailure', 'executionOutcome',
    'workOnly', 'draftAdapterId', 'usedHarnesses'];
  function executionState(row) {
    return Object.fromEntries(executionFields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
  }
  function preserveNewerPresence(rows, startedAt) {
    const currentRows = new Map(ctx.chatItems.map(row => [canonicalLocalId(row.id) || row.id, row]));
    return (rows || []).map(row => {
      const id = canonicalLocalId(row.id) || row.id;
      const aliases = [id, row.id, ...(row.historyAliasIds || [])];
      const current = currentRows.get(id);
      if (!current) return row;
      const newer = startedAt < presenceFloor || aliases.some(alias => (presenceVersions.get(alias)?.sequence || 0) > startedAt);
      // A page requested after completion can still read the preceding SQLite
      // snapshot. Compare activity from the same native run, not the page time.
      const terminal = presenceVersions.get(id);
      const matchesRun = item => item.ref ? item.ref === terminal.ref
        : item.historyRunTag && item.historyRunTag === terminal.historyRunTag;
      const sameRun = row.localReplica && terminal?.settledAt > 0 && matchesRun(row);
      const staleActive = sameRun &&
        Number(row.at) <= terminal.settledAt && ['running', 'starting', 'waiting'].includes(ctx.chatState(row)) &&
        ['completed', 'failed', 'stopped'].includes(ctx.chatState(current));
      // An internal retry keeps the original submission time. A shorter
      // transcript can still describe the failure before the recovered answer.
      const staleFailure = sameRun && matchesRun(current) && ctx.chatState(current) === 'completed' &&
        ctx.chatState(row) === 'failed' && Number(row.at) > 0 &&
        (Number(row.at) < terminal.settledAt || (Number(row.at) === terminal.settledAt &&
          Number.isInteger(row.count) && row.count < terminal.count));
      // A still-unused draft cannot gain usage from a trailing draft index.
      // Real execution clears workOnly and may introduce its first runtime.
      const staleDraftUsage = Array.isArray(current.usedHarnesses) && !current.usedHarnesses.length &&
        current.workOnly === true && row.workOnly === true && !row.live && !(row.count > 0) &&
        Array.isArray(row.usedHarnesses) && row.usedHarnesses.length > 0;
      const preserve = newer || staleDraftUsage || staleActive || staleFailure;
      // Durable indexing trails live presence. Execution provenance grows for
      // this identity even when a read starts after the event but before its write.
      // Never infer usage from an unexecuted runtime selection or another row.
      const incoming = Array.isArray(row.usedHarnesses) ? row.usedHarnesses : [];
      const observed = current.usedHarnesses;
      const provenance = Array.isArray(observed) ? { usedHarnesses: preserve && !observed.length ? [] :
        mergeUsage(observed, incoming, newer) } : {};
      return { ...row, ...(preserve ? executionState(current) : {}), ...provenance };
    });
  }
  let mutationGeneration = 0, accountMutationGeneration = 0, lifecycleOverflow = false;
  const lifecycle = new Map(), MAX_LIFECYCLE_IDS = 1024;
  let localRows = [], localLoad = null, localReady = false, localNext = null, localRestart = false;
  let accountRows = [], accountLoadAppend = false, accountReady = false, accountNext = null;
  let localCatalog = null, localRecords = new Map(), localAliases = new Set();
  let accountDisplayLinks = new Map(), displayed = new Map();
  const cloudCacheKeys = new Map();
  let localError = '', accountError = '', localSlow = false, accountSlow = false;
  let localLoadAppend = false;
  let localRetryAppend = false, accountRetryAppend = false;
  let localSlowTimer = null, accountSlowTimer = null;
  let localRequestId = 0, accountRequestId = 0;
  let historyObserver = null, historyObserverRoot = null, historyObserverSentinel = null;
  let historyScrollRoot = null, historyScrollHandler = null, historyAutoScheduled = false;
  const HISTORY_SLOW_MS = 8000;
  let nativeRefreshStarted = false;
  let localRefreshTimer = null, localRefreshPending = false, closed = false;
  let issueHistoryTimer = null, discoveryTimer = null, prefetchTicket = 0;
  const historyApi = () => global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
  function sidebarProjectContext(id, pendingProjectId) {
    const project = ctx.sidebarProjects?.projectForChat(id, pendingProjectId);
    return project ? { sidebarProjectId: project.id, sidebarProjectName: project.name, projectId: project.businessProjectId || '' } : {};
  }
  function firstSendHidden(id) {
    const currentId = canonicalLocalId(id) || id;
    const record = localRecords.get(currentId);
    return record?.archived || record?.deleted || hiddenRow({ id: currentId });
  }
  const firstSends = global.WorkspaceFirstSends?.create({ api: historyApi, owner: accountOwner,
    repaint() { if (!closed && ctx.root) ctx.renderChats(); },
    associationState(id) {
      if (supportsLocalHistory() && !localReady) return 'pending';
      return firstSendHidden(id) ? 'hidden' : 'active';
    },
    fileProject: row => ctx.sidebarProjects?.recoverFirstSend(row),
    openRecord: id => global.WorkspaceHost?.open('create', { firstSendIntentId: id }),
    openDraft: row => global.WorkspaceHost?.open('create', { firstSendDraft: row }),
    hasHistory(id) {
      if (!id || historyOwner !== accountOwner() || firstSendHidden(id)) return false;
      const local = localRecords.get(canonicalLocalId(id) || id);
      if (local) return !local.archived && !local.deleted && !hiddenRow(local);
      return ctx.chatItems.some(row => !row.pending && !row.archived && !row.deleted && !hiddenRow(row) &&
        (row.id === id || row.historyAliasIds?.includes(id)));
    },
    openChat(row) {
      const id = canonicalLocalId(row.sessionId) || row.sessionId;
      return global.WorkspaceHost?.open('create', { tab: 'chat', chatId: id, chatTitle: row.title || '',
        ...sidebarProjectContext(id, row.sidebarProjectId) });
    } });
  const supportsLocalHistory = () => historyApi()?.localHistorySupported === true;
  function beginInitialHistory() {
    if (historyViewReady || !historyOwner || initialHistoryPending.size) return false;
    initialHistoryPending = new Set(['account']);
    if (supportsLocalHistory()) initialHistoryPending.add('local');
    ctx.chatsLoading = initialHistoryPending.size > 0;
    return true;
  }
  function settleInitialHistory(source, epoch) {
    if (epoch !== historyEpoch || historyViewReady || !initialHistoryPending.has(source)) return;
    initialHistoryPending.delete(source);
    if (initialHistoryPending.size) return;
    historyViewReady = true;
    ctx.chatsLoading = false;
    if (ctx.root) ctx.renderChats();
  }
  function initialHistoryLoading() {
    return !historyViewReady && Boolean(ctx.chatsLoading);
  }
  function clearSlowTimer(source) {
    const key = source === 'local' ? 'localSlowTimer' : 'accountSlowTimer';
    if (key === 'localSlowTimer' && localSlowTimer !== null) global.clearTimeout(localSlowTimer);
    if (key === 'accountSlowTimer' && accountSlowTimer !== null) global.clearTimeout(accountSlowTimer);
    if (key === 'localSlowTimer') localSlowTimer = null;
    else accountSlowTimer = null;
  }
  function armSlowTimer(source, epoch, requestId, current) {
    clearSlowTimer(source);
    const timer = global.setTimeout?.(() => {
      if (!current() || epoch !== historyEpoch) return;
      if (source === 'local') localSlow = true;
      else accountSlow = true;
      if (ctx.root) ctx.renderChats();
    }, HISTORY_SLOW_MS);
    if (source === 'local') localSlowTimer = timer ?? null;
    else accountSlowTimer = timer ?? null;
    void requestId;
  }
  function clearPagingStatus(source, preserveRefresh = false) {
    if (source === 'local') {
      localSlow = false;
      if (!preserveRefresh || localError !== 'refresh') localError = '';
      localRetryAppend = false;
    } else {
      accountSlow = false; accountError = ''; accountRetryAppend = false;
    }
    clearSlowTimer(source);
  }
  function nextAutoSource() {
    // The initial barrier suppresses premature empty states. It must not
    // block a verified local cursor while the account service is offline.
    if ((historyViewReady || (supportsDeviceHistory() && localReady)) && (localNext || localRestart) &&
        !['unavailable', 'pagination'].includes(localError) && !localSlow) return 'local';
    if (!historyViewReady) return '';
    if (accountNext && !accountError && !accountSlow) return 'account';
    return '';
  }
  function scheduleAutoHistoryPage() {
    if (historyAutoScheduled) return;
    historyAutoScheduled = true;
    const run = () => {
      historyAutoScheduled = false;
      const source = nextAutoSource();
      if (localLoad || (ctx.historyLoad && !(source === 'local' && supportsDeviceHistory()))) return;
      if (source === 'local') void refreshLocalHistory({ append: true });
      else if (source === 'account') void refreshAccountHistory({ append: true });
    };
    if (typeof global.requestAnimationFrame === 'function') global.requestAnimationFrame(run);
    else global.setTimeout?.(run, 0);
  }
  function syncHistoryPaginationObserver() {
    const root = ctx.root?.querySelector?.('#wsSideScroll');
    const sentinel = ctx.root?.querySelector?.('#wsHistoryLoadSentinel');
    if (!root || !sentinel) return;
    if (historyObserver && (historyObserverRoot !== root || historyObserverSentinel !== sentinel)) {
      historyObserver.disconnect(); historyObserver = null;
    }
    if (typeof global.IntersectionObserver === 'function' && !historyObserver) {
      historyObserverRoot = root; historyObserverSentinel = sentinel;
      historyObserver = new global.IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) scheduleAutoHistoryPage();
      }, { root, rootMargin: '0px 0px 360px 0px', threshold: 0.01 });
      historyObserver.observe(sentinel);
    }
    if (historyScrollRoot !== root) {
      if (historyScrollRoot && historyScrollHandler) historyScrollRoot.removeEventListener('scroll', historyScrollHandler);
      historyScrollRoot = root;
      historyScrollHandler = () => {
        if (root.scrollHeight - root.scrollTop - root.clientHeight <= 420) scheduleAutoHistoryPage();
      };
      root.addEventListener('scroll', historyScrollHandler, { passive: true });
    }
  }
  const supportsDeviceHistory = () => typeof historyApi()?.readLocalHistory === 'function';
  function isDeviceHistory(id) {
    if (!supportsDeviceHistory() || !id) return false;
    // Pins and project members can be visible before their page arrives.
    // Trust only the current catalog, never persisted sidebar metadata.
    const record = localRecords.get(id);
    if (!record || record.archived || record.deleted || hiddenRow(record)) return false;
    return record.deviceHistory === true ||
      ((record.deviceHistory === undefined || record.deviceHistory === null) && localRows.some(row => row.deviceHistory === true && row.id === id && !hiddenRow(row)));
  }
  function prefetchLocalHistory(id) {
    const api = historyApi(), ticket = ++prefetchTicket;
    if (!api?.prefetchLocalHistory || !isDeviceHistory(id)) return;
    const idle = () => {
      if (closed || ticket !== prefetchTicket || ctx.active !== 'create' || ctx.activeChatId !== id ||
          global.document?.hidden || !isDeviceHistory(id)) return;
      const rows = ctx.chatItems.filter(row => row.deviceHistory === true && !row.pending && !hiddenRow(row));
      const at = rows.findIndex(row => row.id === id);
      if (at < 0) return;
      const ids = [rows[at - 1]?.id, rows[at + 1]?.id].filter(Boolean);
      if (ids.length) Promise.resolve().then(() => api.prefetchLocalHistory(ids)).catch(() => {});
    };
    if (global.requestIdleCallback) global.requestIdleCallback(idle);
    else global.setTimeout?.(idle, 100);
  }
  const isLocalId = id => localAliases.has(String(id || ''));
  const canonicalLocalId = id => global.WorkspaceSidebarState?.localHistoryId(id) || '';
  const noCloudSelection = () => false;
  function cloudSelection(active = ctx.activeChatId) {
    if (!active || ctx.active !== 'create') return noCloudSelection;
    // Scope the lookup to this paint/selection. History, aliases and visibility
    // can all change before the next one. The first visible local copy wins,
    // even when a cloud row lists its aliases in a different order.
    const sources = new Map(), matches = new Map();
    for (let index = 0; index < localRows.length; index++) {
      const row = localRows[index];
      const source = row.displayCloudSourceId;
      if (!source || !localVisible(row)) continue;
      if (!sources.has(source)) sources.set(source, index);
      if (!matches.has(row.id)) matches.set(row.id, index);
      if (!matches.has(source)) matches.set(source, index);
    }
    if (!sources.size) return noCloudSelection;
    for (const item of ctx.chatItems) {
      if (!item.cloud || !Array.isArray(item.historyAliasIds) || hiddenRow(item)) continue;
      const id = item.id;
      for (const alias of item.historyAliasIds) {
        const rank = sources.get(alias);
        if (rank !== undefined && rank < (matches.get(id) ?? Infinity)) matches.set(id, rank);
      }
    }
    const sourceOf = id => localRows[matches.get(id)]?.displayCloudSourceId;
    const selected = sourceOf(active);
    return selected ? id => sourceOf(id) === selected : noCloudSelection;
  }
  function selectedChat(id, active = ctx.activeChatId) {
    if (!id || !active) return false;
    if (id === active) return true;
    const source = accountDisplayLinks.get(String(id));
    const native = source && canonicalLocalId(source);
    return Boolean(native && native === canonicalLocalId(active));
  }
  const localVisible = row => {
    const record = localRecords.get(canonicalLocalId(row?.id));
    return record && !record.archived && !record.deleted;
  };
  function hiddenDisplaySource(row) {
    const source = accountDisplayLinks.get(String(row?.id || ''));
    if (!source) return false;
    const id = canonicalLocalId(source);
    const pending = lifecycle.get(source) || lifecycle.get(id);
    if (pending) return pending.hidden;
    const record = localRecords.get(id);
    return Boolean(record && (record.archived || record.deleted));
  }
  const historyText = (key, fallback) => global.SoduWorkI18n?.t(key, fallback) || fallback;
  function rowIds(row, fallback) {
    return [...new Set([fallback, row?.id, row?.localId,
      ...(Array.isArray(row?.historyAliasIds) ? row.historyAliasIds : []),
      ...(Array.isArray(row?.aliasIds) ? row.aliasIds : [])].filter(Boolean).map(String))];
  }
  function hiddenRow(row) {
    return lifecycle.size > 0 && rowIds(row).some(id => lifecycle.get(id)?.hidden);
  }
  function activeConversationIds() {
    const ids = new Set(rowIds({ id: ctx.activeChatId }));
    try {
      const info = global.NativeChat?.sessionInfo?.();
      for (const key of ['sessionId', 'ref', 'runtimeConversationId']) {
        if (info?.[key]) ids.add(String(info[key]));
      }
    } catch (_) { /* The native bridge may be unavailable during teardown. */ }
    return ids;
  }
  function activeLifecycleTarget(applied, selection) {
    if (ctx.active !== selection.panel) return false;
    // A previous native panel may outlive navigation while its IPC settles.
    // Read runtime aliases only if the sidebar still has the same selection.
    const ids = ctx.activeChatId === selection.id ? activeConversationIds() : rowIds({ id: ctx.activeChatId });
    return [...ids].some(activeId => applied.ids.some(id => id === activeId || selectedChat(activeId, id))) ||
      hiddenRow({ id: ctx.activeChatId });
  }
  async function openNewConversation() {
    const payload = { newSession: true, tab: 'chat' };
    try {
      if (typeof global.WorkspaceHost?.open === 'function') {
        const opened = await Promise.resolve(global.WorkspaceHost.open('create', payload));
        if (opened !== false) return true;
      }
      if (typeof global.openComposePanel === 'function')
        return (await Promise.resolve(global.openComposePanel(payload))) !== false;
    } catch (_) {
      try {
        if (typeof global.openComposePanel === 'function')
          return (await Promise.resolve(global.openComposePanel(payload))) !== false;
      } catch (_) { /* Keep the list usable even when the shell is closing. */ }
    }
    return false;
  }
  function needsHistoryConfirmation(row) {
    return lifecycleOverflow && !row.pending && !rowIds(row).some(id =>
      lifecycle.get(id)?.hidden === false || ctx.chatItems.some(item => rowIds(item).includes(id)));
  }
  function applyLifecycle(row, fallback, startedAt = Infinity) {
    const hidden = row.archived === true || row.deleted === true;
    const ids = new Set(rowIds(row, fallback));
    // Canonical IDs, authenticated aliases and an existing record form one lifecycle.
    // Do not join by title/task/sourceSessionId: foreign copies can be independent.
    for (const id of ids) {
      for (const alias of lifecycle.get(id)?.ids || []) ids.add(alias);
      for (const item of ctx.chatItems) {
        const aliases = rowIds(item);
        if (aliases.includes(id)) for (const alias of aliases) ids.add(alias);
      }
    }
    if (!ids.size) return false;
    const previous = [...new Set([...ids].map(id => lifecycle.get(id)).filter(Boolean))];
    const suppliedRevision = Number(row.lifecycleRevision ?? row.revision);
    const revision = Number.isFinite(suppliedRevision) && suppliedRevision > 0 ? suppliedRevision : 0;
    if (previous.some(record => revision && record.revision > revision ||
        record.generation > startedAt && record.hidden !== hidden)) return false;
    const retainedRevision = Math.max(revision, ...previous.map(record => record.revision), 0);
    const changed = [...ids].some(id => {
      const record = lifecycle.get(id);
      return !record || record.hidden !== hidden || record.revision !== retainedRevision;
    });
    if (changed) {
      mutationGeneration++;
      // A device tombstone cannot invalidate an unrelated account directory
      // reply that is loading concurrently with the local catalog.
      if (!supportsLocalHistory() || [...ids].some(id => !isLocalId(id))) {
        accountMutationGeneration++; ctx.historyLoad = null;
      }
    }
    const record = { hidden, revision: retainedRevision, generation: mutationGeneration, ids: new Set(ids) };
    for (const id of ids) {
      lifecycle.get(id)?.ids.delete(id);
      lifecycle.delete(id); lifecycle.set(id, record);
    }
    while (lifecycle.size > MAX_LIFECYCLE_IDS) {
      const oldest = lifecycle.keys().next().value;
      lifecycle.get(oldest).ids.delete(oldest); lifecycle.delete(oldest);
      // After eviction, unknown presence is only an invalidation hint. The
      // authoritative history read confirms it instead of reviving an old row.
      lifecycleOverflow = true;
    }
    if (hidden) ctx.chatItems = ctx.chatItems.filter(item => !hiddenRow(item));
    return { changed, hidden, ids: [...ids] };
  }
  function syncHistoryOwner() {
    const next = accountOwner();
    if (next === historyOwner) return false;
    historyOwner = next;
    resetHistoryView(supportsDeviceHistory());
    return true;
  }
  function resetHistoryView(keepDevice = false) {
    const retained = keepDevice ? localRows.filter(row => row.deviceHistory === true && !hiddenRow(row)) : [];
    const keepSelection = keepDevice && ctx.activeChatId &&
      (isDeviceHistory(ctx.activeChatId) || global.WorkspaceNavigation?.deviceHistoryId === ctx.activeChatId);
    recoveringSelection = null;
    if (discoveryTimer !== null) global.clearTimeout(discoveryTimer);
    discoveryTimer = null;
    prefetchTicket++;
    if (issueHistoryTimer !== null) {
      global.clearTimeout(issueHistoryTimer);
      issueHistoryTimer = null;
    }
    firstSends?.clear();
    global.LocalChatFork?.clear();
    accountDisplayLinks.clear();
    cloudCacheKeys.clear();
    historyEpoch++;
    historyViewReady = false; initialHistoryPending = new Set();
    accountRows = []; localLoadAppend = false; accountLoadAppend = false; accountReady = false; accountNext = null;
    localSlow = false; accountSlow = false; localRetryAppend = false; accountRetryAppend = false;
    if (localSlowTimer !== null) global.clearTimeout(localSlowTimer);
    if (accountSlowTimer !== null) global.clearTimeout(accountSlowTimer);
    localSlowTimer = null; accountSlowTimer = null;
    localRequestId++; accountRequestId++;
    presenceSequence++; presenceFloor = 0; presenceVersions.clear();
    mutationGeneration++;
    lifecycle.clear(); lifecycleOverflow = false;
    ctx.historyLoad = null;
    localRows = retained; localLoad = null; localReady = retained.length > 0;
    localNext = null; localRestart = false;
    // Account-specific downloads can be present in a local page. Keep only
    // device rows and their aliases until the next complete catalog arrives.
    const records = retained.map(row => localRecords.get(row.id)).filter(Boolean);
    localRecords = new Map(records.map(row => [row.id, row]));
    localAliases = new Set(records.flatMap(row => [row.id, ...(row.historyAliasIds || [])]));
    global.WorkspaceSidebarState?.clearLocalHistory?.();
    if (records.length && localCatalog) global.WorkspaceSidebarState.setLocalHistory({ ...localCatalog, items: records }, retained);
    localCatalog = null;
    nativeRefreshStarted = false; localRefreshPending = false; localError = '';
    ctx.chatNames?.clear();
    ctx.chatItems = retained.map(rememberChatName);
    displayed.clear();
    if (!keepSelection) ctx.activeChatId = '';
    ctx.chatsLoading = !localReady && Boolean(historyOwner); accountError = '';
    closeChatMenu();
    try { ctx.sessionOff?.(); } finally { ctx.sessionOff = null; }
    if (ctx.root) ctx.renderChats();
  }
  function refreshAccount() {
    const previous = authState;
    authState = global.SoduWorkAPI?.clientAuthSnapshot?.()?.state;
    if (!syncHistoryOwner()) {
      if (ctx.root && historyOwner && authState === 'active' && previous !== authState && supportsLocalHistory()) {
        localRefreshPending = true;
        flushLocalHistoryRefresh();
        if (supportsDeviceHistory()) void refreshAccountHistory();
      }
      return;
    }
    if (!ctx.root) return;
    subscribeConversationPresence();
    void refreshConversationHistory();
  }
  global.addEventListener?.('soduwork-device-auth', refreshAccount);
  global.addEventListener?.('soduwork-client-auth-required', refreshAccount);
  global.addEventListener?.('soduwork-data-scope-changed', refreshAccount);
  global.addEventListener?.('soduwork-work-task-change', event => {
    if (closed || !ctx.root || !historyOwner || issueHistoryTimer !== null || !global.setTimeout) return;
    const { taskId, task: eventTask } = event.detail || {};
    if (!taskId) return;
    const task = (typeof Store !== 'undefined' && Store.tasks?.find(item => String(item.id) === String(taskId))) || eventTask;
    const delivery = task?.workRouting?.issueDelivery;
    if (task?.canViewExecution === false || delivery?.state !== 'started' || !delivery.runId) return;
    const epoch = historyEpoch;
    // Allow the Runner session to be indexed and the account directory cache to expire.
    issueHistoryTimer = global.setTimeout(() => {
      issueHistoryTimer = null;
      if (!closed && epoch === historyEpoch) void refreshAccountHistory();
    }, 5500);
  });
  global.addEventListener?.('soduwork-history-workspace-changed', event => {
    if (closed) return;
    const selection = { id: ctx.activeChatId, panel: ctx.active };
    resetHistoryView();
    recoveringSelection = selection;
    if (ctx.root) {
      if (event.detail?.retry === false) {
        localError = 'unavailable'; ctx.chatsLoading = false; ctx.renderChats(); return;
      }
      nativeRefreshStarted = true;
      const initial = beginInitialHistory();
      void refreshLocalHistory({ refresh: true, initial });
      void refreshAccountHistory({ initial });
    }
  });
  global.addEventListener?.('beforeunload', () => {
    closed = true; localRefreshPending = false;
    firstSends?.clear();
    historyObserver?.disconnect(); historyObserver = null;
    if (historyScrollRoot && historyScrollHandler) historyScrollRoot.removeEventListener('scroll', historyScrollHandler);
    historyScrollRoot = null; historyScrollHandler = null;
    clearSlowTimer('local'); clearSlowTimer('account');
    if (localRefreshTimer !== null) global.clearTimeout(localRefreshTimer);
    if (issueHistoryTimer !== null) global.clearTimeout(issueHistoryTimer);
    if (discoveryTimer !== null) global.clearTimeout(discoveryTimer);
    discoveryTimer = null;
    localRefreshTimer = null;
    issueHistoryTimer = null;
  });
  function scheduleLocalHistoryRefresh() {
    if (!supportsLocalHistory() || closed || typeof global.setTimeout !== 'function') return;
    if (localRefreshTimer !== null) global.clearTimeout(localRefreshTimer);
    // Native persistence trails presence. This coalesced read is best effort;
    // only the resulting durable catalog can promote a row to shared history.
    localRefreshTimer = global.setTimeout(() => {
      localRefreshTimer = null; localRefreshPending = true;
      flushLocalHistoryRefresh();
    }, 1200);
  }
  function flushLocalHistoryRefresh() {
    if (closed || !localRefreshPending || localLoad) return;
    localRefreshPending = false;
    void refreshLocalHistory();
  }

function pinStorageKey() {
    let scope = 'default';
    try {
      if (global.SoduWorkAPI && typeof SoduWorkAPI.hubBase === 'function') scope = SoduWorkAPI.hubBase() || scope;
    } catch (e) { /* Use the default isolation scope until Hub is ready. */ }
    return 'soduwork_work_chat_pins_v1:' + encodeURIComponent(scope);
  }

function legacyPinnedIds() {
    try {
      const value = JSON.parse(localStorage.getItem(pinStorageKey()) || '[]');
      return new Set(Array.isArray(value) ? value.map(String) : []);
    } catch (e) { return new Set(); }
  }

function pinnedIds() {
    return ctx.sidebarProjects ? ctx.sidebarProjects.pins() : legacyPinnedIds();
  }

function togglePinned(id) {
    if (!id) return;
    if (ctx.sidebarProjects) { ctx.sidebarProjects.togglePin(String(id)); renderChats(); return; }
    const ids = pinnedIds();
    if (ids.has(String(id))) ids.delete(String(id)); else ids.add(String(id));
    try { localStorage.setItem(pinStorageKey(), JSON.stringify([...ids])); } catch (e) {}
    renderChats();
  }

function forgetPinned(id, failureMessage = '会话已删除，但侧栏记录未能保存，请重新点击删除清理', archived = false) {
    const removed = [...new Set((Array.isArray(id) ? id : [id]).filter(Boolean).map(String))];
    if (!removed.length) return true;
    try {
      if (archived && ctx.sidebarProjects?.forgetArchived) return ctx.sidebarProjects.forgetArchived(removed) === true;
      if (ctx.sidebarProjects?.forgetMany) return ctx.sidebarProjects.forgetMany(removed) === true;
      if (ctx.sidebarProjects) {
        for (const key of removed) if (ctx.sidebarProjects.forget(key) === null) return false;
        return true;
      }
      const ids = pinnedIds(); let changed = false;
      for (const key of removed) if (ids.delete(key)) changed = true;
      if (changed) localStorage.setItem(pinStorageKey(), JSON.stringify([...ids]));
      return true;
    } catch (error) {
      global.petSay?.(failureMessage);
      return false;
    }
  }

/*
 * Ask the main process for deletion-specific confirmation text, then use the shared
 * application dialog. Send a second IPC with confirmed only after acceptance; cancellation
 * never executes deletion.
 */
async function requestDelete(api, key, current) {
    let got = null;
    try { got = await api.deleteHistory(key); }
    catch (error) { return { ok: false, reason: String(error && error.message || error) }; }
    if (!current()) return { ok: false, cancelled: true };
    if (!got || !got.needsConfirm) return got;
    const dialog = global.SoduWorkConfirmDialog;
    if (!dialog || typeof dialog.open !== 'function') return { ok: false, reason: '确认弹窗没有加载出来，这次先不删' };
    const approved = await dialog.open({ ...(got.confirm || {}), danger: true });
    if (!approved || !current()) return { ok: false, cancelled: true };
    // A missing-content confirmation must never authorize deleting files that
    // become available while the confirmation dialog is open.
    const options = got.missingContent === true ? { confirmed: true, missingOnly: true } : { confirmed: true };
    try { return await api.deleteHistory(key, options); }
    catch (error) { return { ok: false, reason: String(error && error.message || error) }; }
}

async function deleteHistoryChat(id) {
    const key = String(id || '');
    const api = global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
    if (!key || !api || typeof api.deleteHistory !== 'function') return false;
    const selection = { id: ctx.activeChatId, panel: ctx.active };
    syncHistoryOwner();
    const epoch = historyEpoch, startedAt = mutationGeneration;
    const current = () => { syncHistoryOwner(); return epoch === historyEpoch; };
    const got = await requestDelete(api, key, current);
    syncHistoryOwner();
    if (epoch !== historyEpoch) return false;
    if (!got || !got.ok) {
      if (!(got && got.cancelled) && typeof global.petSay === 'function') {
        global.petSay(String(got && got.reason || '这条会话暂时删不掉'));
      }
      return false;
    }
    const applied = applyLifecycle({ ...got, deleted: true }, key, startedAt);
    if (!applied) return true;
    if (!forgetPinned(applied.ids)) return false;
    for (const id of applied.ids) {
      ctx.chatNames?.delete(id);
      global.ChatAcceptanceResults?.forget?.(id);
    }
    if (global.ChatCollaborationStore && typeof ChatCollaborationStore.remove === 'function') {
      // The conversation is gone; its requirement bindings must not survive it,
      // or the next "open conversation" would try to resume a missing archive.
      for (const id of applied.ids) ChatCollaborationStore.remove(id);
    }
    const replaceActive = activeLifecycleTarget(applied, selection);
    if (replaceActive) ctx.activeChatId = '';
    renderChats();
    if (replaceActive) await openNewConversation();
    return true;
  }

async function archiveHistoryChat(id) {
    const key = String(id || '');
    const api = global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
    if (!key || !api || typeof api.archiveHistory !== 'function') return false;
    const selection = { id: ctx.activeChatId, panel: ctx.active };
    syncHistoryOwner();
    const epoch = historyEpoch, startedAt = mutationGeneration;
    let got = null;
    try { got = await api.archiveHistory(key); }
    catch (error) { got = { ok: false, reason: String(error && error.message || error) }; }
    syncHistoryOwner();
    if (epoch !== historyEpoch) return false;
    if (!got || !got.ok) {
      if (typeof global.petSay === 'function') global.petSay(String(got && got.reason || '这条会话暂时无法归档'));
      return false;
    }
    const applied = applyLifecycle({ ...got, archived: true }, key, startedAt);
    if (!applied) return true;
    if (!forgetPinned(applied.ids, '这条会话暂时无法归档', true)) return false;
    const replaceActive = activeLifecycleTarget(applied, selection);
    if (replaceActive) ctx.activeChatId = '';
    renderChats();
    if (replaceActive) await openNewConversation();
    return true;
  }

function rememberChatName(row) {
    if (!row || !row.id) return row;
    const id = String(row.id), previous = ctx.chatNames.get(id);
    if (row.customTitle && (!previous || Number(row.titleUpdatedAt) >= previous.titleUpdatedAt)) {
      ctx.chatNames.set(id, { title: row.customTitle, customTitle: row.customTitle, titleUpdatedAt: Number(row.titleUpdatedAt) || 0 });
    }
    const saved = ctx.chatNames.get(id);
    return saved ? { ...row, ...saved } : row;
  }

function updateChatState(event) {
    if (Array.isArray(event?.events)) {
      for (const item of event.events) {
        try { updateChatState({ ...event, ...item, events: undefined }); } catch (_) {}
      }
      return;
    }
    const presence = rememberChatName(event && event.presence);
    let row = presence?.live ? { ...presence, workOnly: false, draftAdapterId: '' } : presence;
    const id = String(event && event.sessionId || row && row.id || '');
    if (!id) return;
    if (!row) {
      if (event.kind === 'renamed' && event.draftTitle) {
        const saved = rememberChatName(event.draftTitle);
        global.ChatChrome?.rename?.(id, saved.title);
      }
      return;
    }
    const previous = ctx.chatItems.find(item => String(item.id || '') === id);
    const newlySavedWork = event.kind === 'work-card-saved' && row.workOnly && !isLocalId(id);
    // A gap observed before the save cannot expire the row while the catalog reloads.
    if (newlySavedWork && previous) delete previous._missingAt;
    if (!row.workOnly && Array.isArray(row.usedHarnesses) && Array.isArray(previous?.usedHarnesses))
      row = { ...row, usedHarnesses: mergeUsage(previous.usedHarnesses, row.usedHarnesses) };
    if (Object.hasOwn(row, 'state') || Object.hasOwn(row, 'status') || Object.hasOwn(row, 'draftAdapterId') ||
        Array.isArray(row.usedHarnesses)) {
      const canonical = canonicalLocalId(id) || id;
      const settled = row.live && row.ref && !row.cloud && !row.accountConversation &&
        ['completed', 'failed', 'stopped'].includes(ctx.chatState(row));
      presenceVersions.delete(canonical);
      presenceVersions.set(canonical, { sequence: ++presenceSequence, ref: row.ref,
        historyRunTag: row.historyRunTag, settledAt: settled ? Number(row.at) : 0, count: row.count });
      if (presenceVersions.size > 1024) {
        const oldest = presenceVersions.keys().next().value;
        presenceFloor = Math.max(presenceFloor, presenceVersions.get(oldest).sequence);
        presenceVersions.delete(oldest);
      }
      // Account directory refreshes also reuse these cached local rows.
      localRows = localRows.map(item => (canonicalLocalId(item.id) || item.id) === canonical
        ? { ...item, ...executionState(row) } : item);
    }
    if (!row.emptyPlaceholder && !row.accountConversation && !row.remoteProjection &&
        (event.kind === 'renamed' || event.kind === 'history-lifecycle' ||
        newlySavedWork ||
        !previous || ctx.chatState(previous) !== ctx.chatState(row) &&
        ['completed', 'failed', 'stopped'].includes(ctx.chatState(row)))) scheduleLocalHistoryRefresh();
    if (row.emptyPlaceholder) { ctx.upsertChat({ ...row, id }); return; }
    if (row.archived || row.deleted) {
      // A legacy snapshot has no lifecycle ordering. After an explicit restore,
      // only another explicit lifecycle action may hide this conversation again.
      if (event.kind !== 'history-lifecycle' &&
          rowIds(row, id).some(key => lifecycle.get(key)?.hidden === false)) return;
      const applied = applyLifecycle(row, id);
      if (applied) {
        if (event.kind === 'history-lifecycle') {
          forgetPinned(applied.ids, row.deleted ? undefined : '这条会话暂时无法归档', !row.deleted);
        }
        renderChats();
      }
      return;
    }
    if (event.kind === 'history-lifecycle' && row.archived === false && row.deleted === false) {
      const restored = applyLifecycle(row, id);
      if (!restored) return;
      if (restored.changed && !row.title) void refreshConversationHistory();
    }
    if (hiddenRow({ ...row, id })) return;
    if (event.kind === 'renamed' && global.ChatChrome?.rename) global.ChatChrome.rename(id, row.title);
    const index = ctx.chatItems.findIndex((item) => String(item.id || '') === id);
    if (index < 0) {
      if (row.title) ctx.upsertChat({ ...row, id, pending: false });
      return;
    }
    const before = ctx.chatItems[index];
    const nextState = ctx.chatState(row);
    const merged = { ...before, ...row };
    if (ctx.chatState(before) === nextState && before.title === row.title && before.live === row.live &&
      JSON.stringify(displayedHarnesses(before)) === JSON.stringify(displayedHarnesses(merged)) &&
      before.workOnly === merged.workOnly && before.draftAdapterId === merged.draftAdapterId) return;
    if (row.accountConversation || row.cloud) {
      ctx.upsertChat({ ...row, id, pending: false });
      return;
    }
    ctx.chatItems[index] = { ...before, ...row, id, pending: false };
    renderChats();
  }

async function renameChat(id, value) {
    id = String(id || '');
    const name = String(value || '').replace(/\s+/g, ' ').trim();
    if (!id) throw Error('请先打开一个会话');
    if (!name || Array.from(name).length > 120) throw Error(name ? '最多 120 个字符' : '请输入会话名称');
    const api = global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
    if (!api?.renameHistory) throw Error('请更新客户端后使用会话改名');
    syncHistoryOwner();
    const epoch = historyEpoch;
    const got = await api.renameHistory(id, name);
    if (!got?.ok) throw Error(got?.reason || '改名未保存，请重试');
    syncHistoryOwner();
    if (epoch !== historyEpoch) return got;
    // An open archived chat need not be among the bounded recent rows. Retain
    // its revision before a pre-rename history request can arrive.
    const renamed = rememberChatName({ ...got, id });
    const index = ctx.chatItems.findIndex(item => String(item.id) === id);
    if (index >= 0) ctx.chatItems[index] = { ...ctx.chatItems[index], ...renamed };
    ctx.sidebarProjects?.remember([renamed]);
    global.ChatChrome?.rename?.(id, renamed.title || name);
    renderChats();
    return got;
  }

function closeChatMenu(restoreFocus = false) {
    const current = ctx.openChatMenu;
    if (!current) return;
    ctx.openChatMenu = null;
    current.dispose?.();
    if (current.menu?.isConnected) {
      current.menu.hidePopover?.();
      current.menu.hidden = true;
    }
    current.row?.classList.remove('has-chat-menu');
    current.more?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && current.more?.isConnected) current.more.focus({ preventScroll: true });
  }

function openChatRename(id, value, restoreFocus) {
    const targetId = String(id || '');
    if (!targetId) return;
    // Reuse the header dialog when the conversation page is mounted so both
    // entry points share validation and persistence.
    if (typeof global.ChatChrome?.openRename === 'function') {
      try {
        global.ChatChrome.openRename(targetId, value, restoreFocus);
        if (document.querySelector('.nchat-rename-dialog')) return;
      } catch (_) { /* Use the sidebar dialog when no chat header is mounted. */ }
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'ws-chat-rename-dialog';
    dialog.setAttribute('aria-labelledby', 'wsChatRenameTitle');
    dialog.innerHTML = '<form class="ws-chat-rename-form" novalidate>' +
      '<header><h2 id="wsChatRenameTitle">重命名会话</h2>' +
      '<button type="button" class="ws-chat-rename-close" aria-label="关闭">×</button></header>' +
      '<input class="ws-chat-rename-input" type="text" maxlength="120" autocomplete="off" aria-label="会话名称">' +
      '<p class="ws-chat-rename-error" role="alert" hidden></p>' +
      '<footer><button type="button" class="sw-btn" data-chat-rename-cancel>取消</button>' +
      '<button type="submit" class="ws-chat-rename-save sw-btn sw-btn-primary">保存</button></footer></form>';
    const form = dialog.querySelector('form');
    const input = dialog.querySelector('input');
    const error = dialog.querySelector('[role="alert"]');
    const finish = () => { if (dialog.open) dialog.close(); dialog.remove(); };
    dialog.querySelector('.ws-chat-rename-close').onclick = finish;
    dialog.querySelector('[data-chat-rename-cancel]').onclick = finish;
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(); });
    input.value = String(value || '');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const name = input.value.replace(/\s+/g, ' ').trim();
      if (!name || Array.from(name).length > 120) {
        error.textContent = name ? '最多 120 个字符' : '请输入会话名称';
        error.hidden = false; input.focus(); return;
      }
      const save = form.querySelector('.ws-chat-rename-save');
      save.disabled = true; form.setAttribute('aria-busy', 'true');
      try { await renameChat(targetId, name); finish(); }
      catch (problem) { error.textContent = problem.message || '改名未保存，请重试'; error.hidden = false; }
      finally { save.disabled = false; form.removeAttribute('aria-busy'); }
    });
    document.body.appendChild(dialog);
    dialog.showModal(); input.focus(); input.select();
  }

function chatMenuItem(label, iconMarkup, className = '') {
    const item = document.createElement('button');
    item.type = 'button'; item.className = 'ws-chat-menu-item' + (className ? ' ' + className : '');
    item.setAttribute('role', 'menuitem');
    item.innerHTML = iconMarkup + '<span>' + label + '</span>';
    return item;
  }

function bindTitleScroll(row, title, text) {
    let animation = null, frame = 0, active = false, hovered = false, distance = -1;
    let motion, observer;
    const position = () => {
      const transform = global.getComputedStyle(text).transform;
      return transform === 'none' ? 0 : new global.DOMMatrixReadOnly(transform).m41;
    };
    const move = (from, to, returning = false) => {
      animation?.cancel();
      animation = text.animate([
        { transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` },
      ], { duration: returning ? 240 : Math.max(160, Math.abs(to - from) / 0.032),
        delay: !returning && Math.abs(from) < 0.1 ? 500 : 0,
        easing: returning ? 'cubic-bezier(.2,0,0,1)' : 'linear', fill: 'both' });
      // Hold the tail while hovered; never jump back in a repeating cycle.
      if (returning) {
        const returningAnimation = animation;
        animation.onfinish = () => {
          if (animation === returningAnimation) { animation.cancel(); animation = null; }
        };
      }
    };
    function measure() {
      frame = 0;
      if (!active || !row.isConnected || motion?.matches) { stop(true); return; }
      const bounds = title.getBoundingClientRect();
      const controls = row.querySelector('.ws-chat-actions')?.getBoundingClientRect();
      const overlap = controls ? Math.max(0, bounds.right - controls.left + 8) : 0;
      const visible = Math.max(0, bounds.width - overlap);
      title.style.clipPath = overlap ? `inset(0 ${overlap}px 0 0)` : '';
      const next = visible > 0 ? Math.max(0, text.getBoundingClientRect().width - visible) : 0;
      if (Math.abs(next - distance) < 0.1) return;
      distance = next;
      const from = position();
      if (next || from) move(from, -next, !next);
    }
    function schedule() { if (active && !frame) frame = global.requestAnimationFrame(measure); }
    function stop(immediate = false) {
      active = false; distance = -1;
      if (frame) global.cancelAnimationFrame(frame);
      frame = 0; observer?.disconnect(); motion?.removeEventListener('change', reduced);
      title.style.clipPath = '';
      const from = animation && !immediate ? position() : 0;
      animation?.cancel(); animation = null;
      if (from && !motion?.matches && row.isConnected) move(from, 0, true);
    }
    function reduced() { if (motion.matches) stop(true); }
    function update() {
      const focused = row.contains(document.activeElement) && document.activeElement?.matches(':focus-visible');
      if (!hovered && !focused) { stop(); return; }
      motion ??= global.matchMedia?.('(prefers-reduced-motion: reduce)');
      if (active || motion?.matches) return;
      if (!observer && global.ResizeObserver) observer = new global.ResizeObserver(schedule);
      active = true; observer?.observe(title); observer?.observe(text);
      motion?.addEventListener('change', reduced); schedule();
    }
    row.addEventListener('mouseenter', () => { hovered = true; update(); });
    row.addEventListener('mouseleave', () => { hovered = false; update(); });
    row.addEventListener('focusin', update);
    row.addEventListener('focusout', event => { if (!row.contains(event.relatedTarget) && !hovered) stop(); });
    row.addEventListener('dragstart', () => { hovered = false; stop(true); });
    row._stopTitleScroll = () => { hovered = false; stop(true); };
  }

function _newChatRow() {
    const row = document.createElement('div');
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ws-task ws-chat';
    const dot = document.createElement('i'); dot.className = 'st-chat';
    const title = document.createElement('span'); title.className = 'ws-chat-title';
    const titleText = document.createElement('span'); titleText.className = 'ws-chat-title-text';
    title.appendChild(titleText);
    b.append(dot, title);
    bindTitleScroll(row, title, titleText);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (document.documentElement?.classList?.contains('soduwork-auth-pending')) return;
      if (b.dataset.forkId) { void global.LocalChatFork.resume(b.dataset.forkId); return; }
      if (b.dataset.firstSend) { firstSends?.show(b.dataset.firstSend); return; }
      const id = b.dataset.chatId || '';
      if (id && global.WorkspaceHost) {
        // Pooled buttons can outlive the account or represent a cloud alias.
        // Recheck the exact local row rather than retaining its payload in DOM.
        const local = historyOwner && historyOwner === accountOwner() && localRows.find(item => item.id === id);
        const badge = local?.deviceHistory && local.historyBadge;
        global.WorkspaceHost.open('create', {
          tab: 'chat', chatId: id, chatTitle: title.textContent || '', taskSession: b.dataset.taskSession === '1',
          ...(badge && badge.adapterId === local.adapterId ? { historyBadge: badge } : {}),
          ...sidebarProjectContext(b.dataset.sidebarChatId || id, b.closest?.('[data-project-id]')?.dataset.projectId),
        });
        return;
      }
      if (id) ctx.setActiveChat(id);
    });
    b.addEventListener('keydown', event => {
      if (event.key === 'F2' && b.dataset.chatId && !document.documentElement.classList.contains('soduwork-auth-pending')) { event.preventDefault(); global.ChatChrome?.openRename?.(b.dataset.chatId, title.textContent); }
    });
    const pin = document.createElement('button');
    pin.type = 'button'; pin.className = 'ws-chat-pin';
    pin.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 4h8l-1 6 3 3H6l3-3zM12 13v7"/></svg>';
    pin.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = b.dataset.sidebarChatId || b.dataset.chatId || '';
      if (id) togglePinned(id);
    });
    const more = document.createElement('button');
    more.type = 'button'; more.className = 'ws-chat-more';
    more.setAttribute('aria-label', '会话操作'); more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false'); more.title = '会话操作';
    more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>';
    const actions = document.createElement('div'); actions.className = 'ws-chat-actions';
    const discard = document.createElement('button');
    discard.type = 'button'; discard.className = 'ws-chat-more ws-first-send-discard'; discard.hidden = true;
    discard.textContent = '×';
    discard.addEventListener('click', e => {
      e.stopPropagation();
      void firstSends?.discard(b.dataset.firstSend, discard.dataset.attemptId);
    });
    actions.append(pin, more, discard);
    row.append(b, actions);
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      if (ctx.openChatMenu?.row === row) { closeChatMenu(true); return; }
      closeChatMenu();
      const menu = row.querySelector('.ws-chat-menu') || createChatMenu(row, b, more);
      showChatMenu(row, menu, more);
    });
    return row;
  }

  // Create the actions only for rows whose menu is actually used. Keep that
  // row's controls across reopens so in-flight archive/delete guards survive.
  function createChatMenu(row, b, more) {
    const menu = document.createElement('div');
    menu.className = 'ws-chat-menu'; menu.setAttribute('role', 'menu'); menu.hidden = true;
    // Keep the row's styles and ownership, but escape sidebar overflow clipping.
    menu.setAttribute('popover', 'manual');
    // The desktop's capture-phase Escape handler also dismisses native popovers.
    // Reconcile that path (and browser dismissal) with the row/menu state.
    menu.addEventListener('toggle', event => {
      if (event.newState === 'closed' && ctx.openChatMenu?.menu === menu) closeChatMenu(true);
    });
    const rename = chatMenuItem('重命名', ctx.icon('rename'), 'ws-chat-rename');
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = b.dataset.chatId || '';
      const label = b.querySelector('.ws-chat-title')?.textContent || '';
      const restoreFocus = more;
      closeChatMenu(); openChatRename(id, label, restoreFocus);
    });
    const move = chatMenuItem('移动到…', ctx.icon('move'), 'ws-chat-move');
    move.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = b.dataset.sidebarChatId || b.dataset.chatId || '';
      closeChatMenu();
      if (id && typeof ctx.sidebarProjects?.openMoveMenu === 'function') ctx.sidebarProjects.openMoveMenu(id);
    });
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'ws-chat-delete ws-chat-menu-item';
    remove.setAttribute('role', 'menuitem');
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path d="M4.5 6.5h15M9 6.5v-2A1 1 0 0 1 10 3.5h4a1 1 0 0 1 1 1v2"/>' +
      '<path d="m6.5 6.5.7 12.1a2 2 0 0 0 2 1.9h5.6a2 2 0 0 0 2-1.9l.7-12.1M10 10.5v6M14 10.5v6"/></svg><span>删除</span>';
    remove.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = b.dataset.chatId || '';
      if (!id || remove.dataset.busy === '1') return;
      // The main-process delete handler owns the native confirmation dialog and
      // recycle-bin policy; close this lightweight menu before awaiting it.
      closeChatMenu();
      remove.dataset.busy = '1'; remove.disabled = true;
      try { await deleteHistoryChat(id); }
      finally { remove.dataset.busy = ''; remove.disabled = false; }
    });
    const archive = document.createElement('button');
    archive.type = 'button'; archive.className = 'ws-chat-archive ws-chat-menu-item';
    archive.setAttribute('role', 'menuitem');
    archive.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 8h16v12H4zM3 4h18v4H3z"/><path d="M9 13h6"/></svg><span>归档会话</span>';
    archive.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = b.dataset.chatId || '';
      if (!id || archive.dataset.busy === '1') return;
      archive.dataset.busy = '1'; archive.disabled = true;
      try { await archiveHistoryChat(id); }
      finally { archive.dataset.busy = ''; archive.disabled = false; }
    });
    menu.append(rename, move);
    global.LocalChatFork?.attach(menu, b, chatMenuItem, closeChatMenu);
    menu.append(archive, remove);
    row.append(menu);
    paintChatMenu(row, b._localeChat);
    return menu;
  }

  function showChatMenu(row, menu, more) {
      row.classList.add('has-chat-menu'); menu.hidden = false; more.setAttribute('aria-expanded', 'true');
      menu.showPopover?.();
      const anchor = more.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const gap = 6, edge = 8;
      const below = anchor.bottom + gap;
      const top = below + menuRect.height <= window.innerHeight - edge
        ? below : anchor.top - gap - menuRect.height;
      menu.style.left = Math.max(edge, Math.min(anchor.right - menuRect.width,
        window.innerWidth - menuRect.width - edge)) + 'px';
      menu.style.top = Math.max(edge, Math.min(top,
        window.innerHeight - menuRect.height - edge)) + 'px';
      // A scroll/resize invalidates the anchor; do not leave a detached menu over
      // another conversation. Scrolling inside a short viewport's menu is safe.
      const dismiss = event => {
        if (event.type === 'resize' || !menu.contains(event.target)) closeChatMenu();
      };
      window.addEventListener('scroll', dismiss, true);
      window.addEventListener('resize', dismiss);
      ctx.openChatMenu = { row, menu, more, dispose() {
        window.removeEventListener('scroll', dismiss, true);
        window.removeEventListener('resize', dismiss);
      } };
      menu.querySelector('[role="menuitem"]:not([hidden]):not(:disabled)')?.focus({ preventScroll: true });
  }

  function runtimeLabel(names, draft) {
    return (draft ? ctx.wsT('chat.harness.selected', '已选底座') + ' · ' : '') + names;
  }

  // Resolve the selected history entry even when its project is collapsed.
  // An unexecuted composer selection must not change this conversation's marks.
  function chatRuntimes() {
    const id = ctx.activeChatId;
    if (!id) return null;
    const row = displayed.get(id) || ctx.chatItems.find(item => item.id === id) ||
      ctx.chatItems.find(item => selectedChat(item.id, id) || item.historyAliasIds?.includes(id));
    if (!row || hiddenRow(row) || hiddenDisplaySource(row)) return null;
    const { ids, draft } = displayedHarnesses(row);
    return { ids, label: runtimeLabel(ids.map(harnessName).join('、'), draft) };
  }

function _paintChatLocale(button) {
    const copy = button._localeChat;
    if (!copy) return;
    const label = copy.title || ctx.wsT('chat.untitled', '未命名对话');
    const missing = copy.historyContentState === 'missing';
    const firstStatus = copy.firstSend && global.WorkspaceFirstSends.status(copy.firstSend);
    button.dataset.historyContent = firstStatus ? 'first-send' : missing ? 'missing' : '';
    button.dataset.historyLabel = firstStatus || (missing ? historyText('workspace.history.bodyMissing', '正文缺失') : '');
    const status = firstStatus || (missing ? historyText('workspace.history.metadataOnly', '仅剩标题，正文缺失')
      : copy.offlineCloudCache ? historyText('workspace.history.cloudCache', '本地缓存（只读）')
      : ctx.wsT('chat.state.' + copy.state, ctx.CHAT_STATE[copy.state]));
    // The title is user data. Translate only the surrounding status, and keep
    // the generic DOM adapter from interpreting the combined attribute text.
    button.setAttribute('data-user-attributes', 'title aria-label');
    const separator = global.SoduWorkI18n?.getLocale() === 'en-US' ? ', ' : '，';
    const harnesses = runtimeLabel(copy.harnesses, copy.draftHarness);
    button.setAttribute('aria-label', label + separator + status + (harnesses ? separator + harnesses : ''));
    // Long titles scroll within the row; retain details for screen readers
    // without a browser tooltip obscuring neighboring conversations.
    button.title = '';
    const title = button.querySelector('.ws-chat-title-text') || button.querySelector('.ws-chat-title');
    if (title.textContent !== label) title.textContent = label;
  }

  function sameRow(previous, next) {
    if (!previous || next.firstSend || next.pending) return false;
    for (const key in next) if (previous[key] !== next[key]) return false;
    return true;
  }

function _paintChatRow(row, c, isPinned, selectedCloudCache = cloudSelection()) {
    const id = String(c.id || '');
    const selected = ctx.active === 'create' && (c.forkId ? global.LocalChatFork.selected(c.forkId) :
      c.firstSend ? firstSends?.activeId === c.firstSend.intentId || selectedChat(c.firstSend.sessionId) :
      selectedChat(id) || selectedCloudCache(id));
    const state = ctx.chatState(c);
    const label = c.title || '未命名对话';
    const b = row.querySelector('.ws-chat');
    const linked = Boolean(c.taskId || (Array.isArray(c.taskIds) && c.taskIds.length) ||
      c.collaboration || c.mode === 'goal');
    const canDelete = Boolean(id) && !c.pending &&
      state !== 'starting' && state !== 'running' && state !== 'waiting';
    const canFork = canDelete && !linked && !c.cached && !c.cloud && !c.offlineCloudCache &&
      !c.workOnly && !c.importedHistory && !c.deviceTransferId && !c.accountProjection && !c.remoteProjection;
    const { ids: harnesses, draft } = displayedHarnesses(c);
    // Compare only rendered values. History rows can be updated in place, and
    // retaining them here would keep their full payloads alive.
    const view = { id, key: ctx._chatUiKey(c), slot: c.displaySlotId || id, isPinned, linked,
      canDelete, canFork, pending: !!c.pending, forkId: c.forkId, title: c.title, state,
      harnesses: harnesses.map(harnessName).join('、'), draftHarness: draft, firstSend: c.firstSend,
      offlineCloudCache: c.offlineCloudCache, historyContentState: c.historyContentState };
    if (sameRow(b._localeChat, view) && b.classList?.contains('is-active') === selected) return;
    const dot = b.querySelector('.st-chat');
    const pin = row.querySelector('.ws-chat-pin');
    const more = row.querySelector('.ws-chat-more');
    const menuOpen = ctx.openChatMenu?.row === row;
    row.className = 'ws-chat-row' + (isPinned ? ' is-pinned' : '') + (menuOpen ? ' has-chat-menu' : '');
    row.dataset.chatKey = view.key;
    b.className = 'ws-task ws-chat is-' + state + (c.pending ? ' is-pending' : '') +
      (selected ? ' is-active' : '');
    if (c.forkId) b.dataset.forkId = c.forkId;
    else delete b.dataset.forkId;
    b.dataset.chatId = id; b.dataset.firstSend = c.firstSend?.intentId || ''; b.disabled = !id && !c.firstSend && !c.forkId;
    b.dataset.firstSendSession = c.firstSend?.sessionId || '';
    b.dataset.sidebarChatId = view.slot;
    b.setAttribute('aria-current', selected ? 'page' : 'false');
    b._localeChat = view;
    _paintChatLocale(b);
    dot.className = 'st-chat st-chat-' + state;
    /* A local collaboration cache is presentation state, not proof that this
       history entry is a task session. It can outlive a task or be keyed by a
       temporary id, so ordinary chats must not be routed through openTask. */
    b.dataset.taskSession = linked ? '1' : '0';
    pin.title = isPinned ? '取消置顶' : '置顶聊天';
    pin.hidden = Boolean(c.firstSend || c.forkId);
    pin.setAttribute('aria-label', pin.title);
    pin.setAttribute('aria-pressed', String(isPinned));
    const discard = row.querySelector('.ws-first-send-discard');
    if (discard) {
      discard.hidden = !global.WorkspaceFirstSends?.canDiscard?.(c.firstSend);
      discard.dataset.attemptId = c.firstSend?.attemptId || '';
      discard.title = ctx.wsT('workspace.firstSend.discard', '丢弃未发送的请求');
      discard.setAttribute('aria-label', discard.title);
    }
    if (more) {
      more.hidden = Boolean(c.firstSend || c.forkId);
      more.title = '会话操作';
      more.setAttribute('aria-label', '会话操作：' + label);
      more.setAttribute('aria-expanded', String(menuOpen));
    }
    paintChatMenu(row, view);
    ctx.sidebarProjects?.enhanceRow(row, c);
  }

  function paintChatMenu(row, { id, pending, title, canDelete, canFork }) {
    const archive = row.querySelector('.ws-chat-archive');
    if (!archive) return;
    const label = title || '未命名对话';
    const remove = row.querySelector('.ws-chat-delete');
    const move = row.querySelector('.ws-chat-move');
    if (move) move.disabled = !id || pending;
    const fork = row.querySelector('.ws-fork-trigger');
    if (fork) fork.hidden = !canFork;
    archive.hidden = !canDelete;
    archive.title = '归档此会话';
    archive.setAttribute('aria-label', '归档“' + label + '”');
    /*
     * Recent conversations support archive only; permanent deletion belongs to archived
     * conversations. Retain hidden nodes for compatibility with older callers.
     */
    remove.hidden = !canDelete;
    remove.disabled = !canDelete;
    remove.title = '删除聊天';
    remove.setAttribute('aria-label', '删除“' + label + '”');
  }

function _syncChatList(target, items, isPinned, pool, emptyText) {
    // Index only automatic lists with ordinary rows. Pending and fork entries
    // have their own insertion rules and need a full render after a send.
    const indexSends = pool.sendRows && !items.some(item => item.pending || item.firstSend || item.forkId);
    // Replacing an empty drop target during history refresh cancels native drops.
    if (items.length || !emptyText) target.querySelectorAll('.ws-list-empty').forEach((node) => node.remove());
    const wanted = new Set();
    items.forEach((item, index) => {
      const key = ctx._chatUiKey(item);
      if (!key) return;
      wanted.add(key);
      /* A conversation may appear in pinned and project sections. Reuse each pooled node once and create additional rows for other placements. */
      const row = pool.rows.get(key)?.shift() || _newChatRow();
      _paintChatRow(row, item, isPinned, pool.selectedCloudCache);
      if (indexSends) pool.sendRows.set(item.displaySlotId || item.id, row);
      const current = target.children[index];
      if (current !== row) target.insertBefore(row, current || null);
    });
    /* Keep at most one row per key within each container after moves or duplicate-display refreshes. */
    const seen = new Set();
    Array.from(target.children).forEach((node) => {
      if (!node.classList.contains('ws-chat-row')) return;
      const key = String(node.dataset.chatKey || '');
      if (!key || !wanted.has(key) || seen.has(key)) { node._stopTitleScroll?.(); node.remove(); }
      else seen.add(key);
    });
    if (!items.length && emptyText && !target.querySelector('.ws-list-empty')) ctx._empty(target, emptyText);
  }

  function displayRows(items, available = items, placed = new Set()) {
    // These associations come from the authenticated main-process index. They
    // affect painting only: account actions and device lifecycle IDs stay separate.
    // Index the repeated identity lookups once per paint. The sidebar can contain
    // thousands of local copies and each one may point at a cloud alias. Keeping
    // the first match preserves Array.find semantics while avoiding a full scan
    // of the available rows and chat history for every copy.
    const availableById = new Map(), availableVisibleById = new Map();
    for (const row of available) {
      if (!availableById.has(row.id)) availableById.set(row.id, row);
      if (!hiddenRow(row) && !availableVisibleById.has(row.id)) availableVisibleById.set(row.id, row);
    }
    const remoteByIdOrAlias = new Map();
    for (const row of ctx.chatItems) {
      if (!row.cloud || row.archived || row.deleted || hiddenRow(row)) continue;
      if (!remoteByIdOrAlias.has(row.id)) remoteByIdOrAlias.set(row.id, row);
      for (const alias of Array.isArray(row.historyAliasIds) ? row.historyAliasIds : []) {
        if (!remoteByIdOrAlias.has(alias)) remoteByIdOrAlias.set(alias, row);
      }
    }
    const native = new Map(available.filter(row => !hiddenRow(row) && localVisible(row))
      .map(row => [canonicalLocalId(row.id), row]));
    const representatives = new Map(native), replacedNative = new Set();
    for (const row of available) {
      if (hiddenRow(row)) continue;
      const source = accountDisplayLinks.get(String(row.id || ''));
      const id = source && canonicalLocalId(source), local = native.get(id);
      // An account entry can be organized before its native page arrives.
      // Preserve that explicit position without moving preferences or joining
      // lifecycle identities. An already organized native entry keeps priority.
      if (local && placed.has(row.id) && !placed.has(local.id) && representatives.get(id) === local) {
        representatives.set(id, row);
        replacedNative.add(id);
      }
    }
    const visible = items.filter(row => {
      // A verified account display counterpart must not resurrect a locally
      // hidden source. This is presentation only, never a Hub lifecycle write.
      if (hiddenDisplaySource(row)) return false;
      const source = accountDisplayLinks.get(String(row.id || ''));
      const representative = source && representatives.get(canonicalLocalId(source));
      if (representative) return representative.id === row.id;
      return !replacedNative.has(canonicalLocalId(row.id));
    });
    const replacements = new Map(), hiddenCopies = new Set();
    for (const copy of localRows) {
      const source = copy.displayCloudSourceId;
      if (!source || !localVisible(copy) || hiddenRow(copy)) continue;
      const cached = availableById.get(copy.id);
      if (!cached) continue;
      const remote = remoteByIdOrAlias.get(source);
      const original = availableVisibleById.get(remote?.id || source);
      const slot = original && (!placed.has(copy.id) || placed.has(original.id)) ? original : cached;
      if (!cloudCacheKeys.has(source)) cloudCacheKeys.set(source, remote ? ctx._chatUiKey(remote) : 'chat:' + source);
      // Keep storage, selection targets and lifecycle IDs intact. Only the
      // displayed slot is shared; an unavailable original falls back to its cache.
      const useCachedTitle = remote?.titleFromContent === true && !remote.customTitle && !remote.conversationReview &&
        copy.title && !copy.titleFromContent && !['云端会话', '电脑会话', '会话', 'Cloud conversation'].includes(copy.title);
      replacements.set(slot.id, { ...(remote || copy), ...(useCachedTitle ? { title: copy.title } : {}), displaySlotId: slot.id,
        _uiKey: cloudCacheKeys.get(source), ...(!remote ? { state: 'completed', offlineCloudCache: true } : {}) });
      hiddenCopies.add(copy.id);
      if (original) hiddenCopies.add(original.id);
    }
    return visible.flatMap(row => replacements.has(row.id) ? [replacements.get(row.id)] : hiddenCopies.has(row.id) ? [] : [row]);
  }

function renderChats() {
    ctx.mount();
    ctx._clearHistoryLoading?.(ctx.chats);
    // Source-specific read limits do not create separate presentation groups.
    // Existing project state owns chronological and manual placement.
    const list = localReady || accountReady ? ctx.chatItems.slice() : ctx.chatItems.slice(0, ctx.MAX_CHAT_ITEMS);
    ctx.sidebarProjects?.remember(list);
    const pins = pinnedIds();
    const scroller = ctx.root.querySelector('#wsSideScroll');
    const scrollTop = scroller.scrollTop;
    const pool = { rows: new Map(), selectedCloudCache: cloudSelection() };
    for (const row of ctx.root.querySelectorAll('.ws-chat-row')) {
      const key = String(row.dataset.chatKey || '');
      if (!key) continue;
      const rows = pool.rows.get(key);
      if (rows) rows.push(row); else pool.rows.set(key, [row]);
    }
    const groups = ctx.sidebarProjects?.partition(list);
    const available = groups ? [...groups.pinned, ...groups.recent, ...(groups.projects || []).flatMap(project => project.items)] : list;
    const placed = new Set(groups ? [...groups.pinned, ...(groups.projects || []).flatMap(project => project.items)]
      .map(item => item.id) : pins);
    // This also includes saved pins and project entries outside the current history page.
    displayed = new Map(displayRows(available, available, placed).map(item => [item.displaySlotId || item.id, item]));
    const visible = items => items.filter(item => !hiddenRow(item)).flatMap(item => displayed.has(item.id) ? [displayed.get(item.id)] : []);
    const pinned = visible(groups ? groups.pinned : list.filter((item) => pins.has(String(item.id || ''))));
    const recent = visible(groups ? groups.recent : list.filter((item) => !pins.has(String(item.id || ''))));
    const projects = new Map((groups?.projects || []).map(project => [project.id, visible(project.items)]));
    const pending = firstSends?.pending(list, firstSendHidden) || [];
    global.WorkspaceFirstSends?.place(pending, { pinned, recent, projects, hasPlacement: groups?.hasPlacement }, global.WorkspaceChatHistory._chatAt);
    for (const item of global.LocalChatFork?.recent || []) {
      const index = recent.findIndex(row => global.WorkspaceChatHistory._chatAt(row) < item.updatedAt);
      recent.splice(index < 0 ? recent.length : index, 0, item);
    }
    const pinnedBox = ctx.root.querySelector('#wsPinnedBox');
    pinnedBox.hidden = !pinned.length;
    pinnedBox.classList.toggle('is-empty', !pinned.length);
    ctx.root.querySelector('#wsChatsBox').classList.toggle('is-empty', !recent.length);
    _syncChatList(ctx.pinnedChats, pinned, true, pool);
    const automaticPool = { ...pool, sendRows: groups?.sendRows };
    _syncChatList(ctx.chats, recent, false, groups?.manualOrder?.recent ? pool : automaticPool);
    if (supportsLocalHistory() || localError || accountError || localSlow || accountSlow || accountNext) {
      let accountStatus = ctx.root.querySelector('#wsAccountHistoryStatus');
      if (!accountStatus) {
        accountStatus = document.createElement('div'); accountStatus.id = 'wsAccountHistoryStatus';
        accountStatus.className = 'ws-history-status'; accountStatus.setAttribute('role', 'status');
        ctx.root.querySelector('#wsChatsBox').appendChild(accountStatus);
      }
      accountStatus.hidden = !accountError;
      accountStatus.textContent = accountError ? historyText('workspace.history.accountError', '部分会话暂时无法读取') : '';
      let actions = ctx.root.querySelector('#wsLocalHistoryActions');
      if (!actions) {
        actions = document.createElement('div'); actions.id = 'wsLocalHistoryActions'; actions.className = 'ws-history-actions';
        const status = document.createElement('span'); status.setAttribute('role', 'status');
        const retry = document.createElement('button'); retry.type = 'button';
        retry.onclick = () => {
          if (localError || localSlow) {
            const append = localRetryAppend || localLoadAppend;
            void refreshLocalHistory({ append, refresh: !append && localError === 'refresh', force: localSlow });
          } else if (accountError || accountSlow) {
            void refreshAccountHistory({ append: accountRetryAppend || accountLoadAppend, force: accountSlow });
          }
        };
        actions.append(status, retry); ctx.root.querySelector('#wsChatsBox').appendChild(actions);
      }
      const [status, retry] = actions.children;
      let message = '';
      if (localSlow || accountSlow) message = historyText('workspace.history.slow', '加载会话较慢，请重试');
      else if (localError === 'pagination' || accountError === 'pagination') message = historyText('workspace.history.paginationError', '会话加载未完成，请重试');
      else if (localError === 'refresh') message = historyText('workspace.history.accountError', '部分会话暂时无法读取');
      else if (localError) message = historyText('workspace.history.localError', '本机历史暂时无法读取');
      else if (accountError) message = historyText('workspace.history.accountError', '部分会话暂时无法读取');
      status.textContent = message;
      const hasIssue = Boolean(localError || accountError || localSlow || accountSlow);
      actions.hidden = !hasIssue;
      retry.hidden = !hasIssue;
      const busy = localError && supportsDeviceHistory() ? localLoad : localLoad || ctx.historyLoad;
      retry.disabled = Boolean(busy && !localSlow && !accountSlow);
      retry.textContent = historyText('workspace.history.retry', '重新加载');
      let sentinel = ctx.root.querySelector('#wsHistoryLoadSentinel');
      if (!sentinel) {
        sentinel = document.createElement('div'); sentinel.id = 'wsHistoryLoadSentinel';
        sentinel.className = 'ws-history-load-sentinel'; sentinel.setAttribute('aria-hidden', 'true');
        ctx.root.querySelector('#wsChatsBox').appendChild(sentinel);
      }
      sentinel.hidden = !nextAutoSource();
      syncHistoryPaginationObserver();
    }
    for (const project of groups?.projects || []) {
      const items = projects.get(project.id);
      const rows = groups.manualOrder?.projects?.[project.id] ? pool : automaticPool;
      _syncChatList(project.target, ctx.sidebarProjects.previewItems(project, items), false, rows, '拖入会话，开始整理');
    }
    if (!recent.length && initialHistoryLoading()) ctx._historyLoading?.(ctx.chats, historyText('workspace.history.loading', '正在加载聊天…'));
    else if (!recent.length && !localError && !accountError) ctx._empty(ctx.chats, list.length ? '没有更多聊天' : '还没有聊天');
    if (ctx.openChatMenu && !ctx.openChatMenu.row?.isConnected) closeChatMenu();
    scroller.scrollTop = scrollTop;
    global.ChatChrome?.refreshRuntimes?.();
  }
function subscribeConversationPresence() {
    syncHistoryOwner();
    if (!historyOwner || recoveringSelection) return;
    if (ctx.sessionOff) return;
    const api = global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
    const epoch = historyEpoch;
    const receive = event => { syncHistoryOwner(); if (epoch === historyEpoch) ctx.updateChatState(event); };
    if (api && typeof api.onEvent === 'function') ctx.sessionOff = api.onEventBatch
      ? api.onEventBatch(receive, { presenceOnly: true }) : api.onEvent(receive);
  }

function refreshAccountHistory({ initial = false, append = false, force = false } = {}) {
    syncHistoryOwner();
    // Main-process history captures an authenticated actor before reading.
    // A pre-login request cannot be reused when the first account arrives.
    if (!historyOwner || (supportsDeviceHistory() && authState && authState !== 'active')) {
      // A deferred account read must not keep the initial paging barrier open.
      if (initial) settleInitialHistory('account', historyEpoch);
      return Promise.resolve(false);
    }
    if (ctx.historyLoad && !force) return ctx.historyLoad;
    const api = global.soduWorkAPI && (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession);
    if (!api || typeof api.history !== 'function') {
      if (initial) settleInitialHistory('account', historyEpoch);
      ctx.renderChats();
      return Promise.resolve(false);
    }
    const requestId = ++accountRequestId;
    accountLoadAppend = append;
    clearPagingStatus('account');
    const epoch = historyEpoch, generation = accountMutationGeneration, localRevision = localCatalog?.revision;
    const presenceAtStart = presenceSequence;
    const after = append ? accountNext : null;
    const current = () => { syncHistoryOwner(); return epoch === historyEpoch && generation === accountMutationGeneration && requestId === accountRequestId; };
    const job = Promise.resolve().then(() => {
      if (!current()) return null;
      return supportsLocalHistory() ? api.history({ source: 'account', viewer: historyViewer(), limit: 50,
        ...(after ? { after } : {}) }) : api.history();
    }).then((got) => {
      if (!current()) return false;
      if (got && got.ok) {
        const rowsBefore = ctx.chatItems.length;
        accountError = '';
        const incoming = preserveNewerPresence(got.chats, presenceAtStart);
        const remoteIncoming = incoming.filter(row => !isLocalId(row.id));
        const ids = new Set(remoteIncoming.map(row => row.id));
        accountRows = append ? [...accountRows.filter(row => !ids.has(row.id)), ...remoteIncoming] : remoteIncoming;
        accountNext = got.next || null;
        accountReady = true;
        accountRetryAppend = false;
        accountDisplayLinks = append ? new Map(accountDisplayLinks) : new Map();
        for (const row of incoming.filter(row => row.accountProjection === true &&
          typeof row.displayNativeId === 'string' && row.displayNativeId)) accountDisplayLinks.set(String(row.id), row.displayNativeId);
        // Native history supplies authenticated lifecycle records, including
        // cold-start tombstones that have not produced a presence event.
        const archived = new Set(), deleted = new Set();
        for (const row of Array.isArray(got.lifecycle) ? got.lifecycle : []) {
          if (supportsLocalHistory() && isLocalId(row?.id)) continue;
          if (!row?.id || !(row.archived === true || row.deleted === true ||
              row.archived === false && row.deleted === false && Number(row.lifecycleRevision) > 0)) continue;
          const applied = applyLifecycle(row);
          if (applied) for (const id of applied.ids) {
            archived.delete(id); deleted.delete(id);
            if (applied.hidden) (row.deleted ? deleted : archived).add(id);
          }
        }
        // The directory may exceed the bounded live-event ledger. Retain this
        // response's accepted cleanup IDs even when old ledger entries expire.
        forgetPinned([...archived], '这条会话暂时无法归档', true);
        forgetPinned([...deleted]);
        const merged = supportsLocalHistory() ? [...localRows, ...accountRows] : (append ? [...accountRows] : incoming);
        ctx.setChats(merged);
        global.RequirementDiagnostics?.historyMerge?.('account', got.chats?.length || 0, rowsBefore, ctx.chatItems.length);
        if (append && after && accountNext && after.at === accountNext.at && after.id === accountNext.id) {
          accountError = 'pagination'; accountRetryAppend = true;
        }
      }
      else { accountError = append ? 'pagination' : 'unavailable'; accountRetryAppend = append; ctx.renderChats(); }
      return Boolean(got && got.ok);
    }).catch(() => {
      if (!current()) return false;
      accountError = append ? 'pagination' : 'unavailable'; accountRetryAppend = append;
      ctx.renderChats();
      return false;
    }).finally(() => {
      // A lifecycle row can invalidate the load slot while applying this very
      // response. Only a newer request or owner should skip its completion.
      if (requestId !== accountRequestId || epoch !== historyEpoch) return;
      ctx.historyLoad = null;
      clearSlowTimer('account'); accountSlow = false; accountLoadAppend = false;
      settleInitialHistory('account', epoch);
      ctx.renderChats();
      // Local indexing can finish after the account snapshot was prepared.
      // Recheck its display associations once, without racing a newer account.
      if (!closed && epoch === historyEpoch && localCatalog?.revision !== localRevision) void refreshAccountHistory();
    });
    ctx.historyLoad = job;
    if (append) armSlowTimer('account', epoch, requestId, current);
    return job;
  }
  function refreshLocalHistory({ append = false, refresh = false, initial = false, force = false } = {}) {
    syncHistoryOwner();
    if (!supportsLocalHistory()) return Promise.resolve(false);
    if (localLoad && !force) return localLoad;
    if (append && !localNext && !localRestart) return Promise.resolve(true);
    const requestId = ++localRequestId;
    localLoadAppend = append;
    clearPagingStatus('local', append);
    const workspace = localCatalog?.workspace, epoch = historyEpoch, startedAt = mutationGeneration;
    const presenceAtStart = presenceSequence;
    const current = () => { syncHistoryOwner(); return !closed && epoch === historyEpoch && requestId === localRequestId; };
    const options = { source: 'local', viewer: historyViewer(), limit: 50,
      ...(historyApi()?.readLocalHistory ? { deviceHistory: true } : {}), ...(refresh ? { refresh: true } : {}),
      ...(append && localNext && !localRestart ? { after: localNext } : {}),
      ...(localCatalog ? { workspace, catalogRevision: localCatalog.revision } : {}) };
    const job = Promise.resolve().then(() => historyApi().history(options)).then(got => {
      if (!current()) return false;
      if (workspace && got?.ok === false && got.code === 'LOCAL_HISTORY_WORKSPACE_CHANGED') {
        // Drop every old projection before starting a first page without its cursor.
        global.dispatchEvent(new Event('soduwork-history-workspace-changed'));
        return localLoad || false;
      }
      if (got?.ok && got.localCatalog && (!workspace || got.localCatalog.workspace === workspace) &&
          got.localCatalog.revision < global.WorkspaceSidebarState.localHistoryRevision(got.localCatalog.workspace)) return false;
      if (!got?.ok || !got.localCatalog || workspace && got.localCatalog.workspace !== workspace ||
          !global.WorkspaceSidebarState?.setLocalHistory(got.localCatalog, got.chats || [])) throw Error('Local history unavailable');
      const catalog = got.localCatalog;
      const rowsBefore = ctx.chatItems.length;
      let addedLocalIds = [];
      if (Array.isArray(catalog.items)) {
        const previousAliases = localAliases;
        addedLocalIds = catalog.items.filter(row => {
          const previous = localRecords.get(String(row.id));
          return !row.archived && !row.deleted && (!previous || previous.archived || previous.deleted);
        }).map(row => String(row.id));
        localRecords = new Map(catalog.items.map(row => [String(row.id), row]));
        localAliases = new Set(catalog.items.flatMap(row => [String(row.id), ...(row.historyAliasIds || [])]));
        ctx.chatItems = ctx.chatItems.filter(row => !previousAliases.has(String(row.id)) || localVisible(row));
        const archived = [], deleted = [];
        for (const row of catalog.items) {
          if (global.WorkspaceSidebarState.localHistoryId(row.id) !== row.id) continue;
          if (row.archived || row.deleted || hiddenRow(row)) {
            // A page captured before a confirmed lifecycle change can still arrive afterward.
            if (!applyLifecycle({ ...row, lifecycleRevision: catalog.revision }, undefined, startedAt)) continue;
            if (row.deleted) deleted.push(row.id); else if (row.archived) archived.push(row.id);
          }
        }
        forgetPinned(archived, '这条会话暂时无法归档', true); forgetPinned(deleted);
      }
      const previousRevision = localCatalog?.revision;
      localCatalog = { workspace: catalog.workspace, revision: catalog.revision };
      const oldRows = localRows.filter(localVisible), incoming = preserveNewerPresence(got.chats, presenceAtStart).filter(localVisible);
      const oldIds = new Set(oldRows.map(row => row.id));
      const addedRows = incoming.filter(row => !oldIds.has(row.id));
      const ids = new Set(incoming.map(row => row.id));
      localRows = append ? [...oldRows.filter(row => !ids.has(row.id)), ...incoming]
        : [...incoming, ...oldRows.filter(row => !ids.has(row.id))];
      const loadedIds = new Set(localRows.map(row => canonicalLocalId(row.id)));
      const addedUnloaded = addedLocalIds.some(id => !loadedIds.has(id));
      const next = got.next || null;
      const stalled = append && options.after && next && options.after.at === next.at && options.after.id === next.id && !addedRows.length;
      // A newly imported older record can precede an existing cursor or follow
      // an exhausted one. Restart traversal without discarding loaded rows.
      if (append || !localReady || localRestart || addedUnloaded) localNext = next;
      else if (oldRows.length <= 50) localNext = next;
      localRestart = append && addedUnloaded;
      localReady = true;
      if (got.refreshError) localError = 'refresh';
      else if (stalled) { localError = 'pagination'; localRetryAppend = true; }
      else if (refresh || localError !== 'refresh') localError = '';
      ctx.setChats([...localRows, ...accountRows]);
      global.RequirementDiagnostics?.historyMerge?.('local', got.chats?.length || 0, rowsBefore, ctx.chatItems.length);
      if (recoveringSelection) {
        const selection = recoveringSelection;
        recoveringSelection = null;
        subscribeConversationPresence();
        const id = canonicalLocalId(selection.id);
        if (id && !ctx.activeChatId && ctx.active === 'create' && selection.panel === ctx.active && localVisible({ id }) &&
            [...activeConversationIds()].some(active => canonicalLocalId(active) === id)) setActiveChat(id);
      }
      if (catalog.revision !== previousRevision) void firstSends?.refresh();
      if (catalog.revision !== previousRevision && !ctx.historyLoad) void refreshAccountHistory();
      return true;
    }).catch(() => {
      if (!current()) return false;
      recoveringSelection = null;
      subscribeConversationPresence();
      localError = append ? 'pagination' : 'unavailable'; localRetryAppend = append;
      ctx.renderChats(); return false;
    })
      .finally(() => {
        if (localLoad !== job) return;
        localLoad = null;
        clearSlowTimer('local'); localSlow = false; localLoadAppend = false;
        if (initial) settleInitialHistory('local', epoch);
        ctx.renderChats(); flushLocalHistoryRefresh();
      });
    localLoad = job;
    if (append) armSlowTimer('local', epoch, requestId, current);
    return job;
  }
  function refreshConversationHistory() {
    syncHistoryOwner();
    const epoch = historyEpoch;
    const initial = beginInitialHistory();
    void global.LocalChatFork?.refresh(() => {
      if (!closed && ctx.root && epoch === historyEpoch && historyOwner === accountOwner()) ctx.renderChats();
    });
    void firstSends?.refresh();
    const local = supportsLocalHistory() ? refreshLocalHistory({ initial }) : null;
    if (local && !nativeRefreshStarted) {
      nativeRefreshStarted = true;
      const epoch = historyEpoch;
      void local.then(() => {
        if (closed || epoch !== historyEpoch) return;
        const refresh = () => {
          discoveryTimer = null;
          if (closed || epoch !== historyEpoch) return;
          if (localLoad) return void localLoad.then(refresh);
          void refreshLocalHistory({ refresh: true });
        };
        // Keep native discovery off the first click. An empty index needs
        // discovery immediately, including upgrades from pre-index clients.
        if (supportsDeviceHistory() && localRows.length && global.setTimeout)
          discoveryTimer = global.setTimeout(refresh, 1000);
        else refresh();
      });
    }
    const remote = refreshAccountHistory({ initial });
    return local ? Promise.all([local, remote]).then(values => values.some(Boolean)) : remote;
  }
  function accountHistoryLimit(current, item) {
    // Reserve the fetched window while drafts are pending. On a first-page
    // refresh let reconciliation expire missing rows using its usual grace period.
    const drafts = current.filter(row => row.pending).length + (item?.pending ? 1 : 0);
    return Math.max(ctx.MAX_CHAT_ITEMS, current.length, accountRows.length + drafts);
  }

  /* Insert an optimistic row on the first message, then replace it by title and time once Pi's archive index is available. */
  function setChats(items) {
    if (historyViewReady) ctx.chatsLoading = false;
    // Apply lifecycle visibility before the existing optimistic-row reconciliation.
    ctx.chatItems = ctx.chatItems.filter(item => !hiddenRow(item));
    items = (items || []).filter(item => !hiddenRow(item));
    items = (items || []).map(rememberChatName);
    if (localReady) {
      const currentLocal = ctx.chatItems.filter(row => isLocalId(row.id)), incomingLocal = items.filter(row => isLocalId(row.id));
      const currentAccount = ctx.chatItems.filter(row => !isLocalId(row.id));
      const limit = Math.max(1, new Set([...currentLocal, ...incomingLocal].map(row => row.id)).size);
      ctx.chatItems = [...ctx._reconcileChats(currentLocal, incomingLocal, Date.now(), { limit, canonicalId: canonicalLocalId }),
        ...ctx._reconcileChats(currentAccount, items.filter(row => !isLocalId(row.id)), Date.now(),
          { limit: accountHistoryLimit(currentAccount) })];
    } else ctx.chatItems = ctx._reconcileChats(ctx.chatItems, items, Date.now(), { limit: accountHistoryLimit(ctx.chatItems) });
    renderChats();
  }

  function upsertChat(item) {
    if (!item || hiddenRow(item)) return;
    if (needsHistoryConfirmation(item)) { void refreshConversationHistory(); return; }
    const local = localReady && isLocalId(item.id);
    const current = localReady ? ctx.chatItems.filter(row => isLocalId(row.id) === local) : ctx.chatItems;
    const options = { deferUnconfirmedCloudTasks: true, ...(local
      ? { limit: Math.max(1, current.length + 1), canonicalId: canonicalLocalId }
      : { limit: accountHistoryLimit(current, item) }) };
    const next = ctx._upsertChatItems(current, rememberChatName(item), options);
    if (next === null) {
      void refreshConversationHistory();
      return;
    }
    if (!local && accountReady) {
      // Later pages reuse the first page. Do not replay its stale live state.
      const index = accountRows.findIndex(row => row.id === item.id);
      if (index >= 0) accountRows[index] = { ...accountRows[index], ...item };
    }
    if (!localReady) ctx.chatItems = next;
    else if (local) ctx.chatItems = [...next, ...ctx.chatItems.filter(row => !isLocalId(row.id))];
    else ctx.chatItems = [...ctx.chatItems.filter(row => isLocalId(row.id)), ...next];
    renderChats();
  }

  function removeChat(localId) {
    const target = String(localId || '');
    ctx.chatItems = ctx.chatItems.filter((row) =>
      String(row && row.localId || '') !== target &&
      String(row && row.id || '') !== target &&
      row._uiKey !== 'draft:' + target);
    renderChats();
  }

  function setActiveChat(id) {
    const next = String(id || '');
    if (ctx.activeChatId === next) return;
    ctx.activeChatId = next;
    global.ChatChrome?.refreshRuntimes?.();
    global.WorkspaceNavigation?.chatChanged(next);
    const selectedCloudCache = cloudSelection(next);
    for (const button of ctx.root?.querySelectorAll('.ws-chat') || []) {
      const selected = ctx.active === 'create' && (button.dataset.forkId ? global.LocalChatFork.selected(button.dataset.forkId) :
        button.dataset.firstSend ? firstSends?.activeId === button.dataset.firstSend || selectedChat(button.dataset.firstSendSession, next) :
        selectedChat(button.dataset.chatId, next) || selectedCloudCache(button.dataset.chatId));
      if (button.classList.contains('is-active') === selected) continue;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-current', selected ? 'page' : 'false');
    }
  }

  return { isDeviceHistory, prefetchLocalHistory, mountFirstSend: (id, host) => firstSends?.mount(id, host), setChats, upsertChat, removeChat, setActiveChat, chatRuntimes, pinStorageKey, legacyPinnedIds, pinnedIds, togglePinned, forgetPinned, deleteHistoryChat, archiveHistoryChat, rememberChatName, updateChatState, renameChat, closeChatMenu, openChatRename, chatMenuItem, _newChatRow, _paintChatLocale, _paintChatRow, _syncChatList, renderChats, subscribeConversationPresence, refreshConversationHistory, refreshLocalHistory };
  }
  global.WorkspaceChatList = { create };
})(window);
