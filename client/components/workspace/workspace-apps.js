/* Administrator-managed rail placements. Catalog authorization and app opening
   share the existing marketplace/installer and native app runtime. */
(function (global) {
  'use strict';
  let picks = [], activeId = '', tabId = '', generation = 0, request = 0, loaded = false, panel, observer, retryTimer;
  let returnView = 'apps';
  const handles = new Map();
  const preview = () => global.soduWorkAPI?.workPreview;
  const scope = () => global.SoduWorkAPI?.taskStorageKey?.('ops');
  const authenticated = () => {
    const state = global.SoduWorkAPI?.clientAuthSnapshot?.();
    return !state || state.requestsAllowed === true || state.state === 'active';
  };
  let flight = null, pollTimer = null, authScope = '';
  const tr = value => global.SoduWorkI18n?.translateText?.(value) || value;
  // A native thumb follows the content ratio. Hover alone never reveals it.
  const scrollStates = new WeakMap();
  function bindRecommendationScroll(list, restoredTop = list.scrollTop) {
    let state = scrollStates.get(list);
    if (!state) {
      state = {};
      scrollStates.set(list, state);
      list.addEventListener('scroll', () => {
        if (list.scrollTop === state.top) return;
        state.top = list.scrollTop;
        if (list.scrollHeight <= list.clientHeight) return;
        list.classList.add('is-scrolling');
        clearTimeout(state.timer);
        state.timer = setTimeout(() => list.classList.remove('is-scrolling'), 650);
      }, { passive: true });
    }
    if (list.scrollTop !== restoredTop) list.scrollTop = restoredTop;
    state.top = list.scrollTop;
  }
  let railObserver, expanded = false;
  function sizeRecommendations(slot) {
    const rail = slot.closest('.ws-rail');
    if (!rail) return;
    railObserver?.disconnect();
    let more = rail.querySelector('.ws-rec-more');
    if (!more) {
      more = document.createElement('button');
      more.type = 'button';
      more.className = 'ws-rec-more';
      more.setAttribute('aria-controls', slot.id);
      slot.after(more);
    }
    const bottom = rail.querySelector('.ws-rail-bottom');
    const top = slot.closest('.ws-rail-top');
    const update = () => {
      const count = slot.children.length;
      const gap = parseFloat(getComputedStyle(slot).rowGap) || 6;
      const unit = (slot.firstElementChild?.offsetHeight || 36) + gap;
      const space = rail.getBoundingClientRect().bottom - bottom.offsetHeight - 12 -
        slot.getBoundingClientRect().top + top.scrollTop;
      // Keep account controls fixed when even one row and the toggle cannot fit.
      top.classList.toggle('short-rail', space + gap < Math.min(count, 2) * unit);
      const capacity = Math.max(1, Math.floor((space + gap) / unit));
      more.hidden = count <= Math.min(5, capacity);
      if (more.hidden) expanded = false;
      const limit = Math.max(1, capacity - (more.hidden ? 0 : 1));
      const rows = expanded ? limit : Math.min(5, limit);
      slot.style.maxHeight = (unit * rows - gap) + 'px';
      slot.classList.toggle('can-scroll', expanded && rows < count);
      Array.from(slot.children).forEach((item, i) => { item.inert = !expanded && i >= rows; });
      if (!expanded) slot.scrollTop = 0;
      more.setAttribute('aria-expanded', String(expanded));
      more.title = tr(expanded ? '收起' : '查看更多');
      more.setAttribute('aria-label', more.title);
      more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/>' +
        (expanded ? '<path d="m8 14 4-4 4 4"/>' : '<path d="M8 12h.2m3.7 0h.2m3.7 0h.2"/>') + '</svg>';
    };
    more.onclick = () => { expanded = !expanded; update(); };
    update();
    railObserver = new ResizeObserver(update);
    railObserver.observe(rail);
    railObserver.observe(bottom);
  }
  function renderRail() {
    const slot = document.getElementById('wsSidebarApps');
    if (!slot) return;
    const top = slot.scrollTop;
    const buttons = document.createDocumentFragment();
    for (const item of picks) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'ws-rail-button ws-sidebar-app';
      button.setAttribute('data-user-content', '');
      button.dataset.sidebarApp = item.pluginId;
      button.title = item.name; button.setAttribute('aria-label', item.name);
      button.classList.toggle('active', activeId === item.pluginId);
      if (activeId === item.pluginId) button.setAttribute('aria-current', 'page');
      const source = global.SoduWorkPluginIcon?.source(item);
      if (source) {
        const img = document.createElement('img'); img.src = source; img.alt = ''; img.draggable = false;
        img.onerror = () => { img.remove(); button.textContent = String(item.name || 'A').slice(0, 1); };
        button.append(img);
      } else button.textContent = String(item.name || 'A').slice(0, 1);
      button.onclick = () => global.WorkspaceHost?.open('sidebarapp', { pluginId: item.pluginId });
      buttons.append(button);
    }
    slot.replaceChildren(buttons);
    sizeRecommendations(slot);
    bindRecommendationScroll(slot, expanded ? top : 0);
  }
  function refresh() {
    if (!authenticated()) return Promise.resolve();
    if (flight) return flight;
    const work = refreshCurrent().finally(() => { if (flight === work) flight = null; });
    flight = work; return work;
  }
  async function refreshCurrent() {
    const api = global.SoduWorkAPI;
    if (!api?.sidebarRecommendations || !api.pluginCatalog) return;
    const ticket = ++request, owner = scope();
    try {
      const placements = await api.sidebarRecommendations();
      if (ticket !== request || owner !== scope() || !authenticated()) return;
      const targets = (placements?.items || []).filter(row => row.surface === 'sidebar' && row.kind === 'app' && row.targetId);
      // Keep reconciling empty placements so a removed app also loses its live view.
      const catalog = targets.length ? await api.pluginCatalog() : null;
      if (ticket !== request || owner !== scope() || !authenticated()) return;
      const byId = new Map((catalog?.items || []).filter(item => !item.personal && item.enabled !== false &&
        item.listed !== false && item.permissions?.canUse !== false &&
        item.ui?.contributions?.some(row => row.slot === 'workspace.navigation' &&
          ['external', 'package'].includes(row.source?.type || row.source?.kind) && row.source?.openMode !== 'external'))
        .map(item => [item.pluginId, item]));
      const seen = new Set();
      picks = targets.flatMap(row => {
        const item = byId.get(row.targetId);
        if (!item || seen.has(item.pluginId)) return [];
        seen.add(item.pluginId); return [item];
      });
      loaded = true;
      for (const [id, tab] of handles) if (!picks.some(item => item.pluginId === id)) {
        void preview()?.destroy(tab); handles.delete(id);
      }
      if (activeId && !picks.some(item => item.pluginId === activeId)) {
        close();
        if (global.WorkspaceHost?.view === 'sidebarapp') global.WorkspaceHost.open('apps');
      }
      renderRail();
    } catch (_) {
      if (ticket !== request || owner !== scope()) return;
      picks = []; renderRail();
    }
  }
  function mount() {
    renderRail();
    syncPolling();
    if (!loaded && authenticated()) { loaded = true; void refresh(); }
  }
  function bounds() {
    const b = panel.getBoundingClientRect();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }
  function close() {
    generation++; activeId = ''; tabId = '';
    clearTimeout(retryTimer);
    observer?.disconnect(); observer = null;
    panel?.classList.remove('show');
    void preview()?.hide(); renderRail();
  }
  // A final tab close and an explicit settings request share one host event.
  // Only return to the workspace if the matching native surface is gone.
  async function returnAfterClose(pluginId) {
    if (!tabId || global.WorkspaceHost?.view !== 'sidebarapp' || (pluginId && pluginId !== activeId)) return false;
    const ticket = generation, owner = scope();
    const result = await preview().updateBounds(tabId, bounds());
    if (ticket !== generation || owner !== scope() || global.WorkspaceHost.view !== 'sidebarapp') return true;
    if (result?.ok !== false) return false;
    handles.delete(activeId);
    await global.WorkspaceHost.open(returnView, returnView === 'create' ? { resumeComposer: true } : {});
    return true;
  }
  async function open(payload) {
    const previous = global.WorkspaceHost?.view;
    if (previous !== 'sidebarapp') returnView = previous && previous !== 'add' ? previous : 'apps';
    close();
    const ticket = generation, owner = scope();
    const current = () => ticket === generation && owner === scope();
    if (!panel) {
      panel = document.createElement('section'); panel.id = 'workspaceAppPanel';
      panel.className = 'workspace-app-panel'; document.body.append(panel);
    }
    panel.classList.add('show'); panel.replaceChildren();
    const startup = document.createElement('div'); startup.className = 'workspace-app-status';
    const candidate = picks.find(item => item.pluginId === payload?.pluginId);
    const mark = document.createElement('div'); mark.className = 'workspace-app-mark';
    const source = global.SoduWorkPluginIcon?.source(candidate);
    if (source) { const image = document.createElement('img'); image.src = source; image.alt = ''; mark.append(image); }
    else mark.textContent = String(candidate?.name || 'A').slice(0, 1);
    const name = document.createElement('b'); name.textContent = candidate?.name || ''; name.setAttribute('data-user-content', '');
    const label = document.createElement('p'); label.textContent = tr('正在打开…');
    startup.append(mark, name, label); panel.append(startup);
    retryTimer = setTimeout(() => {
      if (!current()) return;
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'btn-mini'; retry.textContent = tr('重新加载');
      retry.onclick = () => global.WorkspaceHost.open('sidebarapp', payload); startup.append(retry);
    }, 120000);
    await refresh();
    if (!current()) return false;
    const item = picks.find(row => row.pluginId === payload?.pluginId);
    if (!item) return false;
    activeId = item.pluginId; renderRail();
    try {
      const result = await global.SoduWorkApps.openAppFromItem(item, { embedded: true, bounds: bounds(), isCurrent: current });
      if (!current() || !result) return false;
      clearTimeout(retryTimer);
      tabId = result.tabId;
      handles.set(item.pluginId, tabId);
      observer = new ResizeObserver(() => { if (tabId) void preview().updateBounds(tabId, bounds()); });
      observer.observe(panel);
      return true;
    } catch (error) {
      if (current()) console.warn('[workspace-app] open failed', error);
      return false;
    }
  }
  function invalidate(event) {
    ++request; flight = null; picks = []; loaded = false; renderRail();
    if (event.type === 'soduwork-data-scope-changed') { handles.clear(); close(); }
    else void refresh();
  }
  global.WorkspaceSidebarApps = { bindRecommendationScroll, mount, refresh, renderRail, open, close, returnAfterClose };
  for (const event of ['soduwork-data-scope-changed', 'soduwork:plugins-changed', 'soduwork-plugin-policy']) global.addEventListener(event, invalidate);
  global.addEventListener('soduwork-recommendations-changed', () => {
    ++request;
    flight = null;
    void refresh();
  });
  function syncPolling() {
    if (authenticated() && !pollTimer) pollTimer = setInterval(() => { if (loaded && !document.hidden) void refresh(); }, 60000);
    if (!authenticated()) { clearInterval(pollTimer); pollTimer = null; }
  }
  function authChanged(event) {
    const next = authenticated() ? scope() : '';
    syncPolling();
    // A token renewal or quota refresh does not change sidebar ownership.
    if (next === authScope) return;
    authScope = next; invalidate(event);
    if (!next) { handles.clear(); close(); }
  }
  global.addEventListener('soduwork-device-auth', authChanged);
  global.addEventListener('soduwork-client-auth-required', authChanged);
  global.addEventListener('focus', () => { if (loaded) void refresh(); });
  global.addEventListener('soduwork-locale-change', renderRail);
  global.addEventListener('beforeunload', () => clearInterval(pollTimer));
})(window);
