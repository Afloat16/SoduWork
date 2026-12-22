/* Per-process workspace restoration. Messages and execution stay in NativeChat;
   only the selected destination and reading position cross this IPC boundary. */
(function (global) {
  'use strict';
  let context = null, contextRequest = null, epoch = 0, reportSequence = 0;
  let view = '', selected = '', restoring = 0, scrollTimer = null;
  let applicationRoute = null, unrestoredReading = null, deviceSelection = '';
  let deviceBookmark = null;
  let ready = !global.__deskArgs, markReady;
  const workspaceReady = ready ? Promise.resolve() : new Promise(resolve => { markReady = resolve; });
  global.addEventListener?.('soduwork-workspace-ready', () => { ready = true; markReady?.(); });
  const api = () => global.soduWorkAPI;
  const scope = () => String(global.SoduWorkAPI?.taskStorageKey?.('ops') || '');
  const info = () => global.NativeChat?.sessionInfo?.() || {};
  const chatScroll = () => global.document?.getElementById('nchatScroll');
  function scrollState() {
    const scroll = chatScroll(), state = scroll?.__soduworkScrollFollow;
    return { scroll, interaction: state?.interaction || 0, intentUntil: state?.intentUntil || 0,
      top: scroll?.scrollTop, follow: state?.follow === true };
  }

  function readContext(fresh = false) {
    if (!fresh && context) return Promise.resolve(context);
    if (!fresh && contextRequest) return contextRequest;
    const requestEpoch = epoch;
    const request = Promise.resolve().then(() => api()?.workspaceContext?.()).then(value => {
      if (requestEpoch !== epoch) return null;
      context = value && typeof value.owner === 'string' && Number.isSafeInteger(value.generation) ? value : null;
      return context;
    }).catch(() => null).finally(() => { if (contextRequest === request) contextRequest = null; });
    contextRequest = request;
    return request;
  }

  function capture(key) {
    const row = { view: String(key || view || global.WorkspaceShell?.active || '') };
    const panel = global.document?.getElementById('composePanel');
    if (row.view !== 'create' || panel?.dataset.stage !== 'chat') return row;
    const current = info();
    const chatId = selected || current.sessionId || global.WorkspaceShell?.activeChatId || '';
    if (!chatId) return row;
    row.chatId = String(chatId);
    if (row.chatId === deviceSelection || global.WorkspaceShell?.isDeviceHistory?.(row.chatId)) row.deviceHistory = true;
    else if (current.sessionId === row.chatId && current.ref) row.restoreRef = current.ref;
    const scroll = chatScroll();
    if (scroll && String(current.sessionId || '') === row.chatId) {
      row.reading = global.NativeChat?.readingPosition?.() || { top: Math.max(0, Number(scroll.scrollTop) || 0),
        follow: scroll.__soduworkScrollFollow ? scroll.__soduworkScrollFollow.follow === true :
          scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 48 };
    }
    return row;
  }

  function record(key) {
    view = String(key || view || global.WorkspaceShell?.active || '');
    if (restoring || !view) return Promise.resolve(false);
    const row = capture(view);
    if (row.chatId && unrestoredReading?.chatId === row.chatId) {
      const current = scrollState();
      const followLatest = current.follow && !unrestoredReading.follow;
      if (current.scroll !== unrestoredReading.scroll || current.interaction === unrestoredReading.interaction ||
          (current.intentUntil === unrestoredReading.intentUntil && !followLatest)) {
        unrestoredReading = { chatId: row.chatId, ...current };
        return Promise.resolve(false);
      }
      if (current.top === unrestoredReading.top && !followLatest) return Promise.resolve(false);
    }
    unrestoredReading = null;
    const sequence = ++reportSequence, capturedEpoch = epoch, capturedScope = scope();
    deviceBookmark = row.deviceHistory ? row : null;
    if (row.deviceHistory) {
      // Do not wait for account context to record a read-only, local bookmark.
      try { api()?.reportWorkspaceView?.(row); return Promise.resolve(true); }
      catch (_) { return Promise.resolve(false); }
    }
    const publish = current => {
      if (!current || sequence !== reportSequence || capturedEpoch !== epoch || capturedScope !== scope() || restoring) return false;
      try { api()?.reportWorkspaceView?.({ ...row, ...current }); return true; }
      catch (_) { return false; }
    };
    // A close/unload must publish synchronously once identity has been resolved.
    return context ? Promise.resolve(publish(context)) : readContext().then(publish);
  }

  function chatChanged(id) {
    selected = String(id || '');
    if (selected !== deviceSelection) {
      deviceSelection = global.WorkspaceShell?.isDeviceHistory?.(selected) ? selected : '';
    }
    return record(view || global.WorkspaceShell?.active);
  }

  function parseRestore(value) {
    if (!value) return null;
    try {
      const row = typeof value === 'string' ? JSON.parse(value) : value;
      if (row?.deviceHistory === true && row.view === 'create' && row.chatId) return row;
      return row && typeof row.owner === 'string' && Number.isSafeInteger(row.generation) ? row : null;
    } catch (_) { return null; }
  }

  function active(ticket) {
    if (ticket === epoch) return true;
    if (restoring === ticket) restoring = 0;
    return false;
  }

  async function restore(viewKey, payload, saved, opener, ticket) {
    const device = payload.applicationRoute?.deviceHistory === true;
    if (!device && saved.chatId && !ready) await workspaceReady;
    if (!active(ticket)) return false;
    const current = device ? null : await readContext(true);
    if (!active(ticket)) return false;
    if (!device && (!current || current.owner !== saved.owner || current.generation !== saved.generation ||
        (saved.chatId && !current.owner))) {
      restoring = 0;
      return open('create', { newSession: true }, opener);
    }
    // A restored window has its own saved destination, including following
    // the latest message. A second per-chat seek could fetch the wrong page.
    const opened = await opener(viewKey, saved.chatId ? { ...payload, restoreReadingPosition: false,
      ...(!device && saved.restoreRef ? { restoreRef: saved.restoreRef } : {}) } : payload);
    if (!active(ticket)) return false;
    const verified = device ? null : await readContext(true);
    if (!active(ticket)) return false;
    if (opened === false || (!device && (!verified || verified.owner !== saved.owner || verified.generation !== saved.generation))) {
      restoring = 0;
      return open('create', { newSession: true }, opener);
    }
    if (saved.chatId && String(info().sessionId || '') === saved.chatId && saved.reading?.follow === false &&
        global.NativeChat?.restoreReadingPosition) {
      let restored = false;
      try { restored = await global.NativeChat.restoreReadingPosition(saved.reading, () => active(ticket)); }
      catch (_) { /* A history read error leaves the opened conversation usable. */ }
      if (!active(ticket)) return false;
      // Layout and close events also record the view. Preserve the saved
      // bookmark until an interaction changes the fallback reading position.
      if (!restored) unrestoredReading = { chatId: saved.chatId, ...scrollState() };
      restoring = 0; record(viewKey); return opened;
    }
    restoring = 0;
    const apply = () => {
      if (!active(ticket)) return;
      if (saved.chatId && String(info().sessionId || '') === saved.chatId && saved.reading?.follow === false) {
        const scroll = chatScroll();
        if (scroll && Number.isFinite(saved.reading.top)) {
          if (scroll.__soduworkScrollFollow?.pause) scroll.__soduworkScrollFollow.pause();
          else if (scroll.__soduworkScrollFollow) scroll.__soduworkScrollFollow.follow = false;
          scroll.scrollTop = Math.max(0, saved.reading.top);
        }
      }
      record(viewKey);
    };
    if (global.requestAnimationFrame) global.requestAnimationFrame(apply);
    else global.setTimeout(apply, 0);
    return opened;
  }

  function open(viewKey, raw, opener) {
    const payload = { ...(raw || {}) }, saved = parseRestore(payload.workspaceRestore);
    delete payload.workspaceRestore;
    const id = String(payload.chatId || '');
    const history = viewKey === 'create' && id && !payload.taskRef && !payload.taskId;
    const device = history && api()?.conversationSession?.readLocalHistory &&
      (payload.deviceHistory === true || global.WorkspaceShell?.isDeviceHistory?.(id) ||
        saved?.deviceHistory === true && saved.chatId === id);
    // Startup can restore its destination behind the full login gate. Ignore
    // user navigation and shortcuts until the workspace is actually visible.
    if (global.document?.documentElement?.classList?.contains('soduwork-auth-pending') &&
        !saved && raw !== global.__deskArgs && (viewKey !== 'create' || id || payload.taskId || payload.taskRef)) return false;
    const ticket = ++epoch;
    applicationRoute = null;
    const begin = () => {
      reportSequence++; view = viewKey; selected = id;
      deviceSelection = device ? id : '';
      deviceBookmark = device && saved?.chatId === id
        ? { view: viewKey, chatId: id, deviceHistory: true, reading: saved.reading } : null;
      unrestoredReading = null;
      restoring = saved ? ticket : 0;
      if (device) global.WorkspaceShell?.setActiveChat?.(id);
      if (saved) return restore(viewKey, payload, saved, opener, ticket).catch(() => {
        if (!active(ticket)) return false;
        restoring = 0;
        return open('create', { newSession: true }, opener);
      });
      const opened = opener(viewKey, payload);
      record(viewKey);
      return opened;
    };
    const openApplication = api()?.conversationSession?.openApplication;
    if (device) {
      applicationRoute = { ticket, chatId: id, deviceHistory: true };
      payload.applicationRoute = applicationRoute;
      const opened = begin();
      Promise.resolve(opened).then(ok => {
        if (ok === false || !active(ticket)) return;
        global.WorkspaceShell?.prefetchLocalHistory?.(id);
      }).catch(() => {});
      return opened;
    }
    if (!history || !openApplication) return begin();
    const capturedScope = scope();
    return Promise.resolve(openApplication(String(payload.chatId))).then(result => {
      if (!active(ticket) || scope() !== capturedScope) return false;
      if (!result?.ok) throw Error(result?.reason || '应用会话暂时无法打开');
      // Keep the current main page, draft and attachment intact when another
      // native application window owns this conversation.
      if (result.handled) return true;
      applicationRoute = { ticket, chatId: String(payload.chatId), scope: capturedScope };
      payload.applicationRoute = applicationRoute;
      return begin();
    }).catch(error => {
      if (active(ticket) && scope() === capturedScope) global.petSay?.(String(error.message || error));
      return false;
    });
  }

  function consumeApplicationRoute(receipt, chatId) {
    if (!receipt || receipt !== applicationRoute || receipt.ticket !== epoch ||
        receipt.chatId !== String(chatId) || (!receipt.deviceHistory && receipt.scope !== scope())) return false;
    applicationRoute = null;
    return true;
  }

  function scopeChanged() {
    if (view === 'create' && deviceSelection) {
      // A login transition invalidates account operations, not the local page
      // or its in-flight reading-position restoration.
      context = null; contextRequest = null;
      reportSequence++;
      record(view);
      return;
    }
    applicationRoute = null;
    unrestoredReading = null;
    epoch++; reportSequence++; restoring = 0; selected = ''; context = null; contextRequest = null;
    const ticket = epoch;
    Promise.resolve(api()?.resetWorkspaceState?.()).then(value => {
      if (ticket !== epoch) return;
      context = value || null;
      record(view);
    }).catch(() => {});
    global.WorkspaceHost?.open('create', { newSession: true });
  }

  // Account sign-out and sign-in reload the renderer. Keep a bookmark only
  // in this window's current history entry, never in durable web storage.
  function reloadDestination() {
    if (!api()?.conversationSession?.readLocalHistory ||
        global.performance?.getEntriesByType?.('navigation')?.[0]?.type !== 'reload') return null;
    const row = global.history?.state?.localReading;
    if (!row?.deviceHistory || !row.chatId || row.view !== 'create') return null;
    return { view: 'create', chatId: row.chatId, workspaceRestore: row };
  }
  global.WorkspaceNavigation = { record, chatChanged, open, scopeChanged, consumeApplicationRoute, reloadDestination,
    get deviceHistoryId() { return deviceSelection; }, get generation() { return epoch; } };
  if (global.__deskPanel !== 'workspace') return;
  global.addEventListener?.('soduwork-data-scope-changed', scopeChanged);
  global.addEventListener?.('soduwork-device-auth', () => {
    context = null; contextRequest = null;
    record(view);
  });
  const flush = () => { if (scrollTimer) global.clearTimeout(scrollTimer); scrollTimer = null; record(view); };
  global.addEventListener?.('beforeunload', () => {
    flush();
    const history = global.history;
    if (!history?.replaceState || !api()?.conversationSession?.readLocalHistory) return;
    // The last accepted bookmark survives a pending or failed seek. Capturing
    // the fallback scroll position here would undo record's interaction guard.
    try { history.replaceState({ ...history.state, localReading: deviceBookmark }, ''); }
    catch (_) { /* The main process still has its window bookmark. */ }
  });
  global.addEventListener?.('pagehide', flush);
  global.document?.addEventListener('scroll', event => {
    if (event.target?.id !== 'nchatScroll' || scrollTimer) return;
    scrollTimer = global.setTimeout(flush, 100);
  }, true);
})(window);
