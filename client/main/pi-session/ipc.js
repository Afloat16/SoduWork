/*
 * Main-process conversation bridge keeps runtime and credentials out of renderers. Batch
 * text deltas and publish structural or status changes promptly to bound repeated snapshot
 * serialization.
 */
const path = require('path');
const dshPlugins = require('../desktop-plugins/dsh-plugins.cjs');
const runtimeSession = require('../agent-runtime/pi-session-bridge');
const pluginDraft = require('./plugin-draft');
const pluginGrant = require('./plugin-grant');
const attachments = require('./attachments');
const taskInput = require('./task-input');
const capabilities = require('../conversation/capabilities');
const skillRoots = require('../conversation/skill-roots');
const skillTurn = require('./skill-turn');
const sessionSpec = require('../conversation/session-spec');
const updateWorkloads = require('../update-workloads');
const usageReporter = require('../agent-runtime/usage-reporter');
const artifactRuntime = require('../conversation/artifact-runtime');
const { shell, dialog } = require('electron');
const conversationTitles = require('../conversation/titles');
const eventPublication = require('./event-publication');
const _uiWindow = require('./ui-window').create();
const _publicationQueue = eventPublication.create(({ BrowserWindow, handle, uiSnapshot }, events, snapshot) =>
  _publishNow(BrowserWindow, handle, events.length === 1 ? events[0] : { ...events.at(-1), batch: events }, snapshot, uiSnapshot), {
  // Capture the first event's visible state before the handle can advance to
  // another snapshot in the same JS turn. Only delivery is deferred.
  capture: (context, snapshot) => ({ ...context, uiSnapshot:
    !context.handle.detached && context.handle.attachedWindow && typeof context.handle.uiSnapshot === 'function'
      ? _uiWindow.snapshot(context.handle) : snapshot }),
});
const OPEN_TIMEOUT_MS = 45000;
// Native snapshots already have 50 ms batching. Share the one-frame transport
// scheduler with the real Electron stream benchmark, including cancellation.
const _streamTransport = eventPublication.createStreamScheduler((context, touched, snapshot) =>
  _publish(context.BrowserWindow, context.handle, touched, snapshot));
const _releaseTimers = new Map();
const _releasedPreviewRefs = new WeakMap();
const RECENT_HISTORY_PREVIEWS = 2;
const _wired = new WeakMap();
const RELEASE_GRACE_MS = 5 * 60 * 1000;
const { entryContextPrompts: _entryContextPrompts, awaitOpen: _awaitBounded,
  createConfiguration } = require('./environment-ipc');
let _app = null;
let _usage = null;
let _localUsage = null;
let _cloudHandoff = null;
let _accountSync = null;
let _sharedHistory = null;
let _deliverySync = null;
let _sessionOwners = null;
let _companionActivity = null;
const { _conf, _saveConf, workDir, _defaultCwd, _newSessionCwd } = createConfiguration(() => _app);
/*
 * Rescan local skill directories on capability probes so newly installed skills do not
 * require a client restart.
 */
function _skillDirs(app) {
  return skillRoots.discoverAsync(app);
}

/*
 * Load only policy-approved skills selected for this device. Fail closed when skill policy
 * is unavailable instead of enabling bundled capabilities implicitly.
 */
function _contextSnapshot(handle, snapshot) {
  const { usageReceipts, ...display } = require('../conversation/connector-checkpoint.cjs').project(handle, snapshot || {});
  const canBranch = !handle.localReplica && typeof _accountSync !== 'undefined' &&
    _accountSync?.canBranch?.(handle.sessionId, () => require('../conversation/requirement-context').cachedIdentity(_app));
  const skillFailure = require('./skill-failure-context.cjs').summary(handle, display);
  return { ...display, ...(canBranch ? { execution: { ...display.execution, canBranch: true } } : {}), ...(skillFailure ? { skillFailure } : {}), ...(handle.requirementContext ? { requirementContext: handle.requirementContext } : {}),
    ...(handle.deliverySync ? { deliverySync: handle.deliverySync } : {}) };
}
function _send(win, handle, touched, snapshot, includeSnapshot, presenceSnapshot) {
  if (!win || win.isDestroyed()) return;
  // Passive history has no runtime stream. Only its attached window can receive
  // an artifact refresh, using the already-authorized, bounded history page.
  if (handle.historyPreview && (!includeSnapshot || touched?.kind !== 'delivery-sync' ||
      handle.detached || handle.attachedWindow !== win)) return;
  if (typeof _sessionOwners !== 'undefined' && _sessionOwners && !_sessionOwners.canAccess(handle)) return;
  const safePluginAuthorization = includeSnapshot && typeof eventPublication.pluginAuthorization === 'function'
    ? eventPublication.pluginAuthorization(touched?.pluginAuthorization) : undefined;
  try {
    const presenceRow = typeof handle.historyRow === 'function' ? handle.historyRow(presenceSnapshot || snapshot) : null;
    const renamed = touched?.kind === 'renamed' ||
      (Array.isArray(touched?.batch) && touched.batch.some(event => event?.kind === 'renamed'));
    const draftTitle = !presenceRow && renamed
      ? conversationTitles.decorate(_app, { id: handle.sessionId }) : null;
    win.webContents.send('pi-session-event', {
      ref: handle.ref, sessionId: handle.sessionId,
      kind: touched && touched.kind,
      reason: touched && touched.reason,
      failureKind: includeSnapshot && touched && touched.failureKind || '',
      retrySafe: Boolean(includeSnapshot && touched && touched.retrySafe),
      submissionId: includeSnapshot && touched && touched.submissionId || '',
      ...(includeSnapshot ? require('../../core/token-quota').fields(touched) : {}),
      ...(safePluginAuthorization ? { pluginAuthorization: safePluginAuthorization } : {}),
      snapshot: includeSnapshot ? _contextSnapshot(handle, snapshot) : null,
      presence: conversationTitles.decorate(_app, presenceRow
        ? { ...presenceRow, ...(presenceRow.live && presenceRow.ref && !presenceRow.cloud && !presenceRow.accountConversation
          ? { historyRunTag: eventPublication.historyRunTag(presenceRow.ref) } : {}),
          ...(handle.requirementContext ? { requirementContext: handle.requirementContext } : {}) } : null),
      ...(draftTitle?.customTitle ? { draftTitle } : {}),
      ...(handle.requirementContext ? { requirementContext: handle.requirementContext } : {}),
      taskId: String(touched && touched.taskId || snapshot && snapshot.execution && snapshot.execution.turnQueue && snapshot.execution.turnQueue.activeTaskId || ''),
      taskTitle: String(handle.taskTitle || ''),
      taskIds: Array.isArray(handle.taskIds) ? handle.taskIds.slice() : (handle.taskRef ? [String(handle.taskRef)] : []),
      taskBindings: Array.isArray(handle.taskBindings) ? handle.taskBindings.slice() : [],
      activeTaskId: String(handle.activeTaskId || handle.taskRef || ''),
      collaboration: Boolean((handle.taskIds || []).length || handle.taskRef),
      ...(Array.isArray(touched?.batch) ? { events: touched.batch.map(event => eventPublication.fields(event, includeSnapshot, snapshot)) } : {}),
    });
    if (typeof _companionActivity !== 'undefined') _companionActivity?.observe(win, handle, presenceRow, snapshot);
  }
  catch (e) { /* Drop the frame if its destination window is closing. */ }
}

/*
 * Send content only to the window hosting the conversation; other windows receive
 * lightweight presence to avoid multiplying history serialization by window count.
 */
function _publish(BrowserWindow, handle, touched, snapshot) {
  _publicationQueue.push(handle.ref, touched, snapshot, { BrowserWindow, handle });
}
function _publishNow(BrowserWindow, handle, touched, snapshot, uiSnapshot) {
  if (typeof _sessionOwners !== 'undefined' && _sessionOwners && !_sessionOwners.canAccess(handle)) {
    _discardRenderer(handle);
    return;
  }
  const owner = handle.attachedWindow;
  require('../conversation/app-surfaces.cjs').all(BrowserWindow.getAllWindows()).forEach((win) => {
    const full = !handle.detached && owner === win;
    const raw = full ? uiSnapshot : snapshot;
    const visible = _cloudHandoff ? _cloudHandoff.view(handle, raw) : raw;
    // Legacy contract marker: _send(win, handle, touched, snapshot, full)
    _send(win, handle, touched, visible, full, snapshot);
  });
}
function _isActive(handle) {
  const status = handle && handle.status();
  return Boolean(handle && typeof handle.inFlight === 'function' && handle.inFlight()) ||
    status === 'streaming' || status === 'compacting' || status === 'waiting-user';
}

function _clearRelease(ref) {
  const pending = _releaseTimers.get(ref);
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.previews?.delete(ref);
  _releaseTimers.delete(ref);
}

function _scheduleRelease(handle, owner) {
  if (!handle || !handle.detached || _isActive(handle) || _releaseTimers.has(handle.ref)) return;
  const timer = setTimeout(() => {
    _clearRelease(handle.ref);
    if (handle.detached && !_isActive(handle) && runtimeSession.get(handle.ref) === handle) {
      artifactRuntime.closeRef(handle.ref);
      handle.close();
    }
  }, RELEASE_GRACE_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  const pending = { timer };
  _releaseTimers.set(handle.ref, pending);
  // A sidebar preview has a fresh ref on every open, even for the same chat.
  // Keep a short handoff window without pinning every page and its watchers
  // for the full reconnect grace period used by executable sessions.
  if (!owner || !_canTrimPreview(handle)) return;
  let previews = _releasedPreviewRefs.get(owner);
  if (!previews) _releasedPreviewRefs.set(owner, previews = new Set());
  pending.previews = previews;
  previews.add(handle.ref);
  while (previews.size > RECENT_HISTORY_PREVIEWS) {
    const ref = previews.values().next().value;
    previews.delete(ref);
    const old = runtimeSession.get(ref);
    // A tab may have started an HTML or media server after navigation.
    if (!_canTrimPreview(old) || _isActive(old)) continue;
    _discardRenderer(old);
    void old.close();
  }
}

function _canTrimPreview(handle) {
  return handle?.historyPreview === true && handle.localReplica === true && handle.readOnly === true &&
    handle.detached && !handle.attachedWindow && !artifactRuntime.hasPreview(handle.ref);
}

function _wire(BrowserWindow, handle) {
  if (!handle || _wired.has(handle)) return;
  _sharedHistory?.observe(handle, require('../conversation/requirement-context').cachedIdentity(_app), () => {
    if (_wired.has(handle) && !handle.detached)
      _push(BrowserWindow, handle, { kind: 'delivery-sync' }, handle.snapshot());
  });
  const timing = require('../conversation/send-timing.cjs');
  if (timing.enabled) handle.measureDispatch = (attempt, requestedAt) => timing.observeDispatch(handle, attempt, requestedAt);
  const dispose = handle.on((touched, snapshot) => {
    _push(BrowserWindow, handle, touched, snapshot);
    if (handle.detached) {
      // The worker can report a new question after the view has already left.
      if (touched?.kind === 'ui') _cancelPiQuestion(handle, snapshot?.pendingUi);
      _scheduleRelease(handle);
    }
  });
  _wired.set(handle, dispose);
}

function _discardRenderer(handle) {
  if (!handle) return;
  _publicationQueue.cancel(handle.ref);
  _streamTransport.cancel(handle.ref);
  const dispose = _wired.get(handle);
  _wired.delete(handle);
  try { if (typeof dispose === 'function') dispose(); } catch (_) { /* Continue closing renderer ownership. */ }
  _unwatchOwner(handle);
  _uiWindow.reset(handle);
  handle.detached = true;
  handle.attachedWindow = null;
  _clearRelease(handle.ref);
  require('./app-mcp-grant.cjs').unbind(handle);
  artifactRuntime.closeRef(handle.ref);
}

function _bindUsage(handle, identity, adapterId, automationContext) {
  if (!handle || !identity) return;
  require('./skill-failure-context.cjs').bind(_app, handle, identity);
  _deliverySync?.bind(handle, identity);
  handle.usageIdentity = {
    hub: String(identity.hub || ''),
    clientId: String(identity.clientId || ''),
    accountScope: (() => { try { return require('../conversation/runtime-segments').scope(identity); } catch (_) { return ''; } })(),
  };
  handle.usageAgentKey = String(adapterId || handle.adapterId || 'pi');
  if (automationContext) handle.usageSourceType = 'automation';
}

function _unwatchOwner(handle, nextWindow) {
  if (handle?.attachedWindow && handle.attachedWindow !== nextWindow) {
    require('../attachment-files').closeLocalPreview(handle);
    if (handle.adapterId === 'pi' && handle.status?.() === 'waiting-user')
      _cancelPiQuestion(handle, handle.snapshot().pendingUi);
  }
  if (handle && handle.attachedWindow && handle.ownerClosed) {
    try { handle.attachedWindow.removeListener('closed', handle.ownerClosed); } catch (e) { /* The destination is already closed. */ }
  }
  if (handle) handle.ownerClosed = null;
}

// Losing the answering window invalidates only its live Pi dialog. Multiple
// events can carry the same snapshot before the worker confirms cancellation.
const _cancelledQuestions = new WeakMap();
async function _cancelPiQuestion(handle, request) {
  if (handle.adapterId !== 'pi' || request?.method !== 'askUserQuestion' ||
      !request.requestId?.startsWith('ask-user:') || _cancelledQuestions.get(handle) === request.requestId) return;
  _cancelledQuestions.set(handle, request.requestId);
  try { await handle.answerUi({ method: request.method, requestId: request.requestId, cancelled: true }); }
  catch { /* The runtime may have already closed. */ }
}

function _detach(handle) {
  if (!handle) return;
  _publicationQueue.flush(handle.ref);
  const owner = handle.attachedWindow;
  _unwatchOwner(handle);
  _uiWindow.reset(handle);
  handle.detached = true;
  handle.attachedWindow = null;
  _scheduleRelease(handle, owner);
}

function _attach(handle, win) {
  if (!handle) return;
  _publicationQueue.flush(handle.ref);
  _unwatchOwner(handle, win);
  if (handle.detached || handle.attachedWindow !== win) _uiWindow.reset(handle);
  handle.detached = false;
  handle.attachedWindow = win || null;
  if (win && !win.isDestroyed()) {
    handle.ownerClosed = () => { if (handle.attachedWindow === win) _detach(handle); };
    win.once('closed', handle.ownerClosed);
  }
  _clearRelease(handle.ref);
}

function _openReply(handle, extra) {
  const reply = require('./open-reply').openReply(_app, handle, extra);
  if (extra?.sharedOnDevice || require('../conversation/device-local-continuation.cjs').tokenOf(handle)) {
    reply.sharedOnDevice = true;
    reply.snapshot = { ...(handle.localReplica ? reply.snapshot : _contextSnapshot(handle, reply.snapshot)), sharedOnDevice: true };
    return reply;
  }
  if (handle.localReplica === true) {
    const details = handle.requirementPreview;
    return details ? { ...reply, ...details, workspaceName: path.basename(details.cwd),
      snapshot: { ...reply.snapshot, ...(details.requirementContext ? { requirementContext: details.requirementContext } : {}) } } : reply;
  }
  reply.snapshot = _contextSnapshot(handle, reply.snapshot);
  const context = require('../conversation/requirement-context').publicContext(_app, handle.sessionId);
  if (context) {
    reply.requirementContext = context;
    reply.snapshot = { ...reply.snapshot, requirementContext: context };
  }
  if (!_cloudHandoff) return reply;
  const snapshot = _cloudHandoff.view(handle, reply.snapshot);
  return { ...reply, snapshot, ...(snapshot.cloudHandoff?.phase === 'committed' ? {
    cloud: true, intent: '', goal: null, model: snapshot.modelSelection.model,
    adapterId: snapshot.adapterId, displayName: snapshot.displayName, accessControl: snapshot.accessControl,
  } : {}) };
}

/* Batch text-only deltas and publish other changes immediately. */
function _push(BrowserWindow, handle, touched, snapshot) {
  const ref = handle.ref;
  const structural = !touched || touched.kind !== 'block';
  if (structural) {
    _deliverySync?.observe(handle, touched, snapshot);
    if (_usage) _usage.observe(handle, snapshot);
    _localUsage?.observe(handle, snapshot);
    _streamTransport.push(ref, touched, snapshot, { BrowserWindow, handle });
    return;
  }
  _streamTransport.push(ref, touched, snapshot, { BrowserWindow, handle });
}
function install({ app, ipcMain, BrowserWindow, identityOf, sendIdentityOf, capabilityGrantsOf, getOverlayWindow,
  onQuotaExceeded, authorizeAI, confirmFullAccess = require('../access-control/full-access-consent').confirm }) {
  /* Check runtime availability before presenting a usable composer. */
  _app = app;
  _sessionOwners = require('./session-owner.cjs').create({ app });
  const guestHistory = new WeakMap();
  const session = new Proxy({ ...runtimeSession }, {
    get(target, property) {
      if (property === 'get' || property === 'findBySessionId') return (...args) => {
        const handle = target[property](...args);
        // Guest views are paged and closed only by readableView. Other control
        // lookups must not detach the authorized reader as a side effect.
        if (handle && guestHistory.has(handle)) return null;
        if (!handle || _sessionOwners.canAccess(handle)) return handle;
        _discardRenderer(handle);
        return null;
      };
      if (property === 'list') return () => target.list().filter(handle => _sessionOwners.canAccess(handle));
      if (property === 'open') return async options => {
        const captured = _sessionOwners.assertOpen(options);
        const opened = await target.open(options);
        if (opened?.ok && opened.session) _sessionOwners.bind(opened.session, options.identity, { captured, hub: true });
        return opened;
      };
      return Reflect.get(target, property);
    },
  });
  // Signed-out history handles have no execution owner. Only the original
  // trusted window may page and close its passive view using these two IPCs.
  function readableView(event, ref, releasing = false) {
    const handle = runtimeSession.get(ref), owner = handle && guestHistory.get(handle);
    if (!owner) return session.get(ref);
    if (!require('../access-control/preferences').isTrusted(event) || event.sender !== owner.sender ||
        handle.attachedWindow?.webContents !== event.sender) return null;
    // Releasing an old passive view returns no history. Its original window
    // can dispose it even if a login or Hub change invalidated its read scope.
    if (!releasing) require('../conversation/history-access').assertLocalCurrent(app, owner.captured);
    return handle;
  }
  const firstTurnTitle = require('../conversation/first-turn-title').create({
    app, identityOf: sendIdentityOf || identityOf, authorizeAI,
    isCurrent: handle => session.get(handle.ref) === handle && !_cloudHandoff.guard(handle) &&
      !session.isArchived(app, handle.sessionId),
  });
  // Use the owner-filtered session registry, including for the first frame.
  _companionActivity = getOverlayWindow
    ? require('./companion-activity.cjs').install({ ipcMain, session, getOverlayWindow }) : null;
  _deliverySync = require('../conversation/local-delivery-sync').create({
    notify: handle => _push(BrowserWindow, handle, { kind: 'delivery-sync' }, handle.snapshot()) });
  _cloudHandoff = require('../conversation/cloud-handoff-ipc').install({ app, ipcMain, session,
    identityOf: sendIdentityOf || identityOf,
    onHistoryHidden: (ids, taskId, identity) => _sharedHistory.deleteCloudCaches(ids, { taskId, identity }),
    assertOwner: (identity, handle) => {
      if (localForks.marked(handle.sessionId)) throw Error('聊天分支仅可在本机继续。');
      memories.assertOwner(identity, handle.sessionId);
    },
    notify: (handle, touched) => _push(BrowserWindow, handle, touched, handle.snapshot()) });
  _cloudHandoff.onSynchronized(presence => {
    for (const win of BrowserWindow.getAllWindows()) {
      try { if (!win.isDestroyed()) win.webContents.send('pi-session-event', {
        kind: presence.deleted ? 'history-lifecycle' : 'settled', sessionId: presence.id, ref: '', presence, cloudSynchronized: true,
      }); } catch (_) { /* A closing renderer does not own cloud execution. */ }
    }
    _companionActivity?.cloud(presence);
  });
  if (app.isReady?.()) _cloudHandoff.synchronization.start();
  else app.on('ready', () => _cloudHandoff.synchronization.start());
  _sharedHistory = require('../conversation/shared-history.cjs').create({ app, session, workRoot: options => workDir(app, options),
    replayTaskCopy: _cloudHandoff.replayTaskCopy });
  session.setReplicaHistory?.(_sharedHistory);
  // Native conversations stay on this device, including their directory metadata.
  _accountSync = require('../conversation/account-sync').create({
    app, legacyOnly: true, identityOf: sendIdentityOf || identityOf,
  });
  const localRequirementParse = require('../local-requirement-parser.cjs').createLocalRequirementParser({
    app, identityOf: sendIdentityOf || identityOf,
  });
  ipcMain.handle('pi-session-local-requirement-parse', (event, raw) => {
    const frame = event?.senderFrame, sender = event?.sender;
    const url = frame?.url || sender?.getURL?.() || '';
    if ((frame && frame !== sender?.mainFrame) || (url && !String(url).startsWith('file:')))
      return { ok: false, code: 'APP_AI_UNAVAILABLE', reason: '本地需求解析只允许工作台调用' };
    return localRequirementParse(raw);
  });
  // Branching explicitly references a saved Hub copy. Never upload a local
  // transcript to make it eligible for a branch.
  ipcMain.handle('pi-session-conversation-branch', async (event, sessionId, input) => {
    const frame = event?.senderFrame, sender = event?.sender;
    const url = frame?.url || sender?.getURL?.() || '';
    if ((frame && frame !== sender?.mainFrame) || (url && !String(url).startsWith('file:')))
      return { ok: false, reason: '会话分支只允许工作台调用' };
    // The renderer may pass a runtime handle or an archived session ID.
    // Resolve active handles before looking up the original history entry.
    const handle = session.get(String(sessionId || ''));
    return _accountSync.branch(String(handle?.sessionId || sessionId || ''), {
      instruction: input?.instruction, agentId: input?.agentId,
    });
  });
  // Account-conversation WebSocket messages are invalidation hints, but they
  // still need to reach the renderer.  Without this bridge the sync service
  // refreshed its private cache while an already-open desktop projection and
  // the sidebar stayed stale until the user navigated away and back.
  _accountSync.onChange?.(async (conversationId, raw, projection) => {
    try {
      const id = String(conversationId || '');
      const runtime = require('../platform-connections/runtime.cjs');
      const currentOwner = async () => runtime.connectionScope(await (sendIdentityOf || identityOf)(app));
      if (!id || !projection?.owner || projection.owner !== await currentOwner()) return;
      const handle = session.findBySessionId(id);
      if (handle?.refresh) {
        const current = await handle.refresh();
        if (projection.owner !== await currentOwner()) return;
        if (current) _publish(BrowserWindow, handle, { kind: 'account-conversation-sync' }, handle.snapshot());
      }
      const presence = conversationTitles.decorate(_app, projection);
      require('../conversation/app-surfaces.cjs').all(BrowserWindow.getAllWindows()).forEach(win => {
        if (win.isDestroyed()) return;
        win.webContents.send('pi-session-event', {
          kind: Number(presence.lifecycleRevision || 0) > 0 ? 'history-lifecycle' : 'account-conversation-sync',
          ref: handle?.ref || '', sessionId: id, presence,
        });
      });
    } catch (_) {
      // The next normal history read remains authoritative if a window closes
      // while the best-effort realtime repaint is in flight.
    }
  });
  // Merge cloud history with existing copies visible on their source device.
  // Explicit selected-device history uses the guarded capability service below.
  session.setExternalHistory?.({
    historyEntry(id) { return _cloudHandoff.historyEntry?.(id) || null; },
    async history(options) {
      const [cloud, legacy] = await Promise.all([_cloudHandoff.history(options), _accountSync.history(options)]);
      const seen = new Set();
      return { ...cloud, chats: [...(cloud.chats || []), ...(legacy.chats || [])]
        .filter(row => row && row.id && !seen.has(row.id) && seen.add(row.id)),
        lifecycle: cloud.lifecycle || [] };
    },
    isRemote(id) { return typeof _cloudHandoff.isRemote === 'function' && _cloudHandoff.isRemote(id); },
    forget(id) {
      if (typeof _accountSync.isAccountConversation === 'function' && _accountSync.isAccountConversation(id)) {
        return Promise.resolve({ ok: false, reason: '跨设备会话请在来源设备归档' });
      }
      return _cloudHandoff.forget(id);
    },
  });
  require('../access-control/preferences').install({ app, ipcMain, BrowserWindow, confirmFullAccess });
  require('../workspace/recent-workspace').install({ app, ipcMain });
  const newChatAccess = require('../access-control/new-chat-consent').create({ BrowserWindow, confirmFullAccess });
  const localForks = require('../conversation/local-fork.cjs').install({ app, ipcMain, session,
    confirmForkAccess: event => confirmFullAccess(BrowserWindow.fromWebContents(event.sender), { scope: 'fork' }),
    newCwd: () => _newSessionCwd(app, 'chat-' + require('node:crypto').randomUUID(), {}),
    attachPreview(view, actor, event) {
      const handle = session.attachView(view, { historyPreview: true });
      try {
        _sessionOwners?.bind(handle, actor.identity, { connection: true });
        _attach(handle, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
        return handle.ref;
      } catch (error) {
        void handle.close();
        throw error;
      }
    },
    history: _sharedHistory, workRoot: () => workDir(app, { create: false }) });
  _sharedHistory.localForks = localForks;
  const retireFirstSends = require('../conversation/first-send-ipc.cjs').install({ app, session, ipcMain, BrowserWindow,
    identityOf: sendIdentityOf || identityOf, openConversation, sendConversation, releaseFork: localForks.release,
    attach(event, id) {
      const handle = session.findBySessionId(id);
      if (!handle || handle.localReplica || session.deviceTransfer?.()?.blocked(id))
        return { ok: false, reason: '会话执行位置已变化，请从历史打开' };
      _attach(handle, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
      return _openReply(handle, { attached: true });
    },
    detach: ref => { const handle = session.get(ref); if (handle) _detach(handle); } });
  newChatAccess.install(ipcMain);
  const memories = require('../conversation/session-memory').install({ app, ipcMain, dialog, BrowserWindow, identityOf,
    resetPersonal: localForks.resetPersonal });
  const startReceipts = require('./start-receipts.cjs').create({
    app, identityOf: sendIdentityOf || identityOf, request: taskInput.request,
  });
  _usage = usageReporter.createUsageReporter({ app, identityOf, onQuotaExceeded });
  _localUsage = require('../agent-runtime/local-usage.cjs').createDesktopUsage(app);
  ipcMain.handle('pi-session-local-usage', async (event, days) => {
    const { isTrusted } = require('../access-control/preferences');
    if (!isTrusted(event)) throw Error('仅工作台可以读取个人用量');
    const auth = require('../device-auth');
    const identity = auth.identity(app);
    const accountScope = auth.localOwner(app);
    if (!identity || !accountScope) throw Error('请先登录这台电脑');
    const { hub, clientId } = identity, epoch = auth.historyEpoch(identity);
    const report = await _localUsage.read({ hub, clientId, accountScope }, days);
    if (!isTrusted(event)) throw Error('仅工作台可以读取个人用量');
    const current = auth.identity(app);
    if (current?.hub !== hub || current.clientId !== clientId || auth.localOwner(app) !== accountScope ||
        auth.historyEpoch(current) !== epoch) throw Error('账号已切换，请在当前账号重新打开用量');
    // Resolve display labels only for the current desktop view. The usage
    // database and Hub reporter never need provider addresses or wire names.
    if (report.byAgent.some(row => row.modelRef)) {
      try {
        const models = require('../local-model-store.cjs').get().myModels;
        const { usageModelKey } = require('../agent-runtime/local-usage.cjs');
        const labels = new Map(models.map(model => [usageModelKey(model.id), model.label || model.name]));
        for (const row of [...report.byAgent, ...report.recent]) {
          row.model = labels.get(row.modelRef) || row.model;
        }
      } catch (_) { /* The ledger stays readable when the model vault is unavailable. */ }
    }
    return report;
  });
  _usage.flush().catch(() => {});
  const pluginDebug = require('../personal-plugin-debug-ipc').install({
    app, ipcMain, session, identityOf: sendIdentityOf || identityOf, skillDirs: () => skillRoots.discover(app),
    assertOwner: (identity, handle) => {
      require('../conversation/device-local-continuation.cjs').guard(handle, identity, { plugins: ['private-plugin'] });
      memories.assertOwner(identity, handle.sessionId);
    },
    deviceGrants: () => capabilityGrantsOf ? capabilityGrantsOf(app) : [],
    managedInputsRoot: () => path.join(workDir(app), 'temp'),
  });
  require('./environment-ipc').install({
    app, ipcMain, session, identityOf, capabilityGrantsOf, _skillDirs, workDir, _saveConf, _conf,
    sharedHistory: _sharedHistory,
    isRemote: handle => Boolean(_cloudHandoff.guard(handle)),
  });
  const historyActions = require('./history-ipc').install({ app, ipcMain, session, BrowserWindow, dialog, shell,
    cloudHistory: _cloudHandoff, accountHistory: _accountSync, sharedHistory: _sharedHistory,
    retireFirstSends(captured, id) {
      retireFirstSends(captured, id);
      try { localForks.erase(id); } catch { /* Deleted archives also fail the authoritative read check. */ }
    } });
  require('../conversation/work-conversation-cards').install({ app, ipcMain, session, BrowserWindow,
    identityOf: sendIdentityOf || identityOf, accountHistory: _accountSync, sharedHistory: _sharedHistory,
    cloudHistory: _cloudHandoff,
    newCwd: options => _newSessionCwd(app, 'chat-' + require('node:crypto').randomUUID(), options) });
  /*
   * Resolve installation actions against the registered conversation and its
   * verified outputs. The renderer supplies only a reference and an artifact ID.
   */
  pluginDraft.installIpc(ipcMain, session, app, identityOf);
  const applicationEntries = require('../conversation/app-entry.cjs').create({ app, session,
    identityOf: sendIdentityOf || identityOf, preview: require('../work-preview'),
    history: _sharedHistory, accountHistory: _accountSync,
    reattach: (handle, sender, origin) => {
      require('./app-mcp-grant.cjs').bind(handle, sender, origin.pluginId, app, { identityOf: sendIdentityOf || identityOf });
      _attach(handle, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, sender));
      _wire(BrowserWindow, handle);
      _push(BrowserWindow, handle, { kind: 'application-navigation' }, handle.snapshot());
    } });
  ipcMain.handle('pi-session-open-application', async (event, id) => {
    try { return await applicationEntries.navigate(event, id); }
    catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });

  const openFromRenderer = require('./archive-open-requests.cjs').create(app, openConversation);
  async function openConversation(event, raw, expectedIdentity, automationContext, firstIntent) {
    const trusted = raw?.chatId && event && !expectedIdentity && !automationContext &&
      require('../access-control/preferences').isTrusted(event) && !raw.nativeRelay && !raw.appRequestId &&
      !require('../work-preview').appContextFor(event.sender);
    if (raw?.previewOnly && (!trusted || raw.historyIntent !== 'view' ||
        Object.keys(raw).some(key => !['chatId', 'historyIntent', 'previewOnly'].includes(key)))) return { ok: false };
    if (typeof raw?.chatId === 'string' && raw.chatId.startsWith('rq-view-'))
      return { ok: false, reason: '请切回原账号打开需求会话' };
    if (trusted) {
      try {
        require('../conversation/requirement-partitions.cjs').assertVisible(app, raw.chatId,
          require('../conversation/history-access').actor(app));
      } catch (error) { return { ok: false, reason: String(error.message || error) }; }
    }
    return openPhysicalConversation(event, raw, expectedIdentity, automationContext, firstIntent);
  }
  async function openPhysicalConversation(event, raw, expectedIdentity, automationContext, firstIntent) {
    const preview = require('../work-preview');
    const appRequest = raw && Object.hasOwn(raw, 'appRequestId') ? preview.appRequestContext(event, raw.appRequestId) : null;
    if (appRequest) raw = require('../app-conversation-runtime.cjs').openOptions(appRequest);
    const appPluginId = appRequest?.pluginId || preview.appContextFor(event?.sender)?.pluginId || '';
    const preferences = require('../access-control/preferences');
    const automationAccess = require('../access-control/automation-access');
    if (event && !preferences.isTrusted(event)) return { ok: false, reason: '请在 SoduWork 工作区中打开对话' };
    const opts = automationAccess.apply(require('./task-access').withTaskAccessDefault(
      preferences.forNewChat(app, { ...(raw || {}) }, preferences.isTrusted(event))), automationContext);
    if (opts.chatId?.startsWith?.('rq-ordinary-') && require('../conversation/history-access').requestsAccountContext(opts))
      return {ok: false, reason: '请从需求入口打开账号的执行段'};
    // Automation model selection is explicit in the schedule envelope. An
    // empty value deliberately follows the selected runtime's normal model
    // resolution; never inherit the last model from the ordinary composer.
    delete opts.appRequestId;
    let accessConsent = null;
    try {
      const historyAccess = require('../conversation/history-access');
      const requestActor = historyAccess.actor(app);
      const connectionOf = value => {
        try { return require('../platform-connections/runtime.cjs').connectionScope(value); }
        catch (_) { return ''; }
      };
      const failedClosures = new WeakMap();
      const closeFailedOpen = async (handle) => {
        if (!handle) return true;
        if (failedClosures.has(handle)) return failedClosures.get(handle);
        try { _discardRenderer(handle); } catch (_) { /* Continue with authoritative runtime cleanup. */ }
        _sessionOwners?.quarantine(handle);
        const closing = Promise.resolve().then(async () => {
          let confirmed = false;
          try { confirmed = typeof handle.close === 'function' && await handle.close() !== false; }
          catch (_) { /* Keep unconfirmed runtimes quarantined. */ }
          _sessionOwners?.closed(handle, confirmed);
          return confirmed;
        });
        failedClosures.set(handle, closing);
        return closing;
      };
      if (!opts.chatId && (Object.hasOwn(opts, 'accessDraftId') || Object.hasOwn(opts, 'accessConsentId'))) {
        accessConsent = newChatAccess.reserve(event, opts, expectedIdentity);
        delete opts.accessDraftId;
        delete opts.accessConsentId;
      }
      if (!opts.chatId && String(opts.adapterId || 'pi') === 'pi' &&
          typeof session.loadSdk === 'function') {
        Promise.resolve(session.loadSdk(app)).catch(() => {});
      }
      appRequest?.assertActive();
      // Local history uses the current cached account identity without resuming
      // an execution process. Remote originals follow their usual path.
      // A downloaded source locator is not a native identity. Account and cloud
      // originals retain their authenticated opening and continuation paths.
      const resolvedLocal = opts.chatId && !_cloudHandoff.isRemote?.(opts.chatId) && _sharedHistory
        ? await _sharedHistory.resolve(opts.chatId) : null;
      const local = resolvedLocal && require('../conversation/shared-history.cjs').isLocalIdentity(resolvedLocal, opts.chatId)
        ? resolvedLocal : null;
      const desktopContinuation = Boolean(event && preferences.isTrusted(event) && !opts.nativeRelay &&
        !automationContext && !expectedIdentity && !appPluginId);
      // Automatic details must never navigate to an app, resume a live runtime
      // or fall through to a native/account open when no local view exists.
      if (opts.previewOnly && (!desktopContinuation || !local || local.cached || local.deleted ||
          require('../conversation/app-origin.cjs').exists(app, local.id))) return { ok: false };
      const fork = opts.localForkId || opts.chatId
        ? _sharedHistory?.localForks?.prepare(requestActor, event, opts, firstIntent, desktopContinuation) : null;
      if (opts.localForkId && !fork) throw Error('聊天分支暂不可用。');
      const savedCopy = Boolean(desktopContinuation && local?.cached && requestActor.authenticated &&
        !historyAccess.requestsAccountContext(opts) &&
        require('../conversation/shared-history.cjs').canFollowSavedExecution(local, requestActor.identity));
      // A second window can still hold the old preview after the first local turn.
      if (desktopContinuation && local?.continuedSavedCopy && opts.historyIntent === 'continue' &&
          !historyAccess.requestsAccountContext(opts)) delete opts.historyIntent;
      const deviceContinuation = desktopContinuation && local && (!local.cached || savedCopy)
        ? require('../conversation/device-local-continuation.cjs') : null;
      // An explicit local import is a passive copy, even for a signed-out reader.
      const sharedImport = Boolean(desktopContinuation && local?.cached && local.importedHistory &&
        historyAccess.assertDeviceReadable(app, local.id, requestActor, local)?.sharedOnDevice);
      const sharedOnDevice = sharedImport || Boolean(deviceContinuation && !local.cached &&
        deviceContinuation.sharedContext(app, local, requestActor));
      const ownerRequirementView = desktopContinuation && !sharedOnDevice && opts.historyIntent === 'view' &&
        !historyAccess.requestsAccountContext(opts) && require('../conversation/requirement-history-preview.cjs').eligible(local);
      if (opts.previewOnly && local.workOnly && !ownerRequirementView) return { ok: false };
      const ordinaryDeviceHistory = desktopContinuation && local && !local.cached && !ownerRequirementView &&
        historyAccess.usesDeviceChatContext(app, { chatId: local.id }, local);
      const deviceHistory = sharedOnDevice || ordinaryDeviceHistory;
      const deviceHistoryIntent = (savedCopy || deviceHistory) && !sharedImport && !historyAccess.requestsAccountContext(opts) &&
        ['view', 'continue'].includes(opts.historyIntent)
        ? opts.historyIntent : '';
      // Only a still-attached private preview can request a replacement for
      // a saved segment. Ordinary restores ignore stale composer options.
      const ownerModelReplacement = Object.hasOwn(raw || {}, 'ownerModelRef');
      const checkOwnerModel = () => {
        if (!ownerModelReplacement) return;
        const view = typeof raw.ownerModelRef === 'string' && session.get(raw.ownerModelRef);
        const execution = view?.localReplica && view.snapshot()?.execution;
        if (!desktopContinuation || !requestActor.authenticated || !local || local.id !== opts.chatId ||
            opts.historyIntent !== 'view' || deviceHistoryIntent || ownerRequirementView || local.deleted || local.cached ||
            view?.attachedWindow?.webContents !== event.sender || view.sessionId !== local.id ||
            !execution?.ownerHistoryPreview || !execution.canContinueOnDevice ||
            typeof opts.modelName !== 'string' || !opts.modelName.trim() || historyAccess.requestsAccountContext(opts))
          throw Error('会话或模型选择已变化，请重新打开历史');
        historyAccess.assertOwner(app, local.id, requestActor, local);
      };
      checkOwnerModel();
      // Native execution retains its authenticated scope. Only the explicit device
      // history actions may create a clean continuation under a different subject.
      if (sharedOnDevice && !sharedImport && !deviceHistoryIntent && local.creator?.hub &&
          new URL(local.creator.hub).origin !== new URL(requestActor.identity?.hub || local.creator.hub).origin)
        return { ok: false, reason: '这条会话属于另一个账号或服务，请从本机历史查看或继续' };
      const startDeviceSegment = deviceHistoryIntent === 'continue';
      const startSavedCopy = savedCopy && startDeviceSegment;
      if (startSavedCopy && !opts.accessMode) opts.accessMode = 'standard';
      if (opts.historyIntent === 'continue' && (!startDeviceSegment || !_sharedHistory?.prepareContinuation))
        return { ok: false, reason: '当前会话不支持从本机历史继续，请重新打开会话' };
      // resolve() and isLocalIdentity() validated this native alias. Subsequent
      // read and execution checks must all refer to the same logical archive.
      if (deviceHistoryIntent) opts.chatId = local.id;
      let continuationGrant = null;
      if (opts.chatId && !local && _sharedHistory) {
        // A filtered native identity must not fall through to the older
        // account-only execution check. Source locators for remote originals
        // remain independent and continue through their authenticated path.
        const indexed = await _sharedHistory.store.get(opts.chatId);
        historyAccess.assertCurrent(app, requestActor);
        if (require('../conversation/shared-history.cjs').isLocalIdentity(indexed, opts.chatId))
          return { ok: false, reason: '无法确认这条会话属于当前账号或服务，请切回原连接' };
      }
      const openLocalHistory = async (historyPreview = false, allowContinuation = false, { projection: existingProjection, ...details } = {}) => {
        const captured = requestActor;
        const checkViewIdentity = !captured.readScope && desktopContinuation && deviceHistory
          ? () => historyAccess.assertLocalCurrent(app, captured, local) : () => historyAccess.assertCurrent(app, captured);
        if (local) {
          if (local.deleted) return { ok: false, notFound: true, reason: '这条会话已经不存在了' };
          checkViewIdentity();
          if (!desktopContinuation) historyAccess.assertOwner(app, local.id, captured, local);
          const old = !historyPreview && session.findBySessionId(local.id);
          if (old?.inFlight?.()) return { ok: false, reason: '这条会话还在执行，完成或停止后再操作' };
          if (old && await old.close() === false) return { ok: false, reason: '会话仍在关闭，请稍后重试' };
          const projection = existingProjection || await _sharedHistory.open(local.id, { historyPreview, allowContinuation, ...details });
          if (projection) {
            let handle;
            try {
              checkViewIdentity();
              handle = session.attachView(projection, { historyPreview });
              if (!captured.readScope && desktopContinuation && historyPreview)
                guestHistory.set(handle, { sender: event.sender, captured });
              else if (captured.identity && captured.owner) _sessionOwners?.bind(handle, captured.identity,
                { connection: true });
              if (event) _attach(handle, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
              else _detach(handle);
              if (captured.readScope || !historyPreview) _wire(BrowserWindow, handle);
              return _openReply(handle, { resumed: true, attached: true, localReplica: true, ...(sharedOnDevice ? { sharedOnDevice } : {}) });
            } catch (error) {
              if (handle) await closeFailedOpen(handle);
              else await projection.close?.();
              throw error;
            }
          }
        }
        return { ok: false, notFound: true, reason: '这条会话已经不存在了' };
      };
      let nativeLocal = false;
      let knownAccountProjection = false;
      if (local) {
        const reattachView = live => {
          historyAccess.assertCurrent(app, requestActor);
          _attach(live, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
          _wire(BrowserWindow, live);
          return _openReply(live, { resumed: true, attached: true });
        };
        let executable = true;
        try { (desktopContinuation ? historyAccess.assertDeviceReadable : historyAccess.assertOwner)(
          app, opts.chatId, historyAccess.actor(app), local); }
        catch (_) { executable = false; }
        const blocked = session.deviceTransfer?.()?.blocked(local.id);
        if (opts.previewOnly && (!executable || blocked)) return { ok: false };
        if (startDeviceSegment && (blocked || local.deleted || !executable))
          return { ok: false, reason: '当前会话无法在此设备继续，请重新打开历史' };
        if (ownerRequirementView && executable && !blocked) {
          const live = session.findBySessionId(local.id);
          if (live && !live.localReplica && live.adapterId !== 'account-sync' && !_cloudHandoff.guard?.(live)) {
            if (opts.previewOnly) return { ok: false };
            historyAccess.assertOwner(app, local.id, requestActor, local, { readOnly: true });
            // This runtime is already authenticated and may still be streaming. Browsing
            // reattaches the renderer without starting a turn or refreshing the task.
            return reattachView(live);
          }
          // A Runner can still own a turn after the desktop process restarted.
          // Reconnect through its native path when no in-memory handle survived.
          if (!['starting', 'running', 'streaming', 'queued', 'waiting', 'waiting-user', 'compacting'].includes(local.state)) {
            // As in the device reader, saved messages can prove an old form
            // has a transcript even when its original marker was never cleared.
            if (opts.previewOnly && local.workOnly && !local.nativeSessionStarted && !(local.count > 0)) {
              const page = await _sharedHistory.store?.localHistoryWindow?.(local.id, { limit: 1 });
              historyAccess.assertCurrent(app, requestActor);
              if (!(page?.total > 0)) return { ok: false };
            }
            const projection = await _sharedHistory.openRequirementPreview?.(local);
            if (projection) return await openLocalHistory(true, false, { projection });
          }
        }
        if (sharedImport) return await openLocalHistory(true);
        if (savedCopy && !startSavedCopy) return await openLocalHistory(true, executable && !blocked);
        if (deviceHistoryIntent === 'view') {
          const live = session.findBySessionId(local.id);
          // Restoring the same desktop view between turns must preserve its execution handle.
          // A sidebar click or a stale reference keeps the normal archive behavior.
          const owner = live?.usageIdentity;
          if (opts.restoreRef && live?.ref === opts.restoreRef && !live.localReplica && !local.deleted &&
              executable && !blocked && requestActor.authenticated && owner?.accountScope === requestActor.owner &&
              owner.hub === requestActor.identity?.hub && owner.clientId === requestActor.identity?.clientId &&
              (!live.attachedWindow || live.attachedWindow.webContents === event.sender) &&
              !_cloudHandoff.guard?.(live)) {
            if (live.workspaceBinding) {
              try { require('./resume-cwd').check(live.workspaceBinding, live.cwd); }
              catch (error) {
                if (error.code === 'WORKSPACE_RELOCATION_REQUIRED') return await openLocalHistory(true, true, { previewReason: error.message });
                throw error;
              }
            }
            if (!deviceContinuation.guard(live, requestActor.identity, opts))
              historyAccess.assertOwner(app, local.id, requestActor, local);
            return reattachView(live);
          }
          const switching = require('../agent-runtime/switchable-conversation');
          if (!live || live.localReplica || blocked ||
              (!switching.busy(live) && !switching.goalSwitchBlocked(live.snapshot())))
            return await openLocalHistory(true, executable && !blocked);
        }
        if (opts.previewOnly) {
          // Viewing private local history must not start a runtime. A later
          // explicit action uses the normal account-owned native open below.
          const requirements = require('../conversation/requirement-history-preview.cjs');
          const classification = historyAccess.classifyLocal(app, local.id, local);
          if (!requestActor.authenticated || sharedOnDevice || ownerRequirementView || deviceHistoryIntent ||
              !requirements.localRow(local) || classification.kind !== 'protected' ||
              !historyAccess.isDeviceChat(local, classification)) return { ok: false };
          historyAccess.assertOwner(app, local.id, requestActor, local);
          return await openLocalHistory(true, false, { ownerHistoryPreview: true });
        }
        if (local.deleted || (local.cached && !startSavedCopy) || !executable || blocked ||
            (!startDeviceSegment && Object.hasOwn(require('../agent-runtime/retired-runtimes.cjs'), local.adapterId))) return await openLocalHistory();
        // Canonical local identity wins over stale renderer projection flags.
        nativeLocal = true;
        Object.assign(opts, { adapterId: startDeviceSegment ? raw.adapterId || local.adapterId || 'pi' : local.adapterId || 'pi',
          accountConversation: false, accountProjection: false });
      }
      let identity;
      try { identity = await identityOf(app); }
      catch (error) {
        if (local && !startDeviceSegment && !automationContext && !expectedIdentity) return await openLocalHistory();
        throw error;
      }
      if (!identity && local && !startDeviceSegment && !automationContext && !expectedIdentity) return await openLocalHistory();
      appRequest?.assertActive();
      if (!identity) return { ok: false, reason: '这台电脑还没连上 SoduWork 后台（先打开桌宠登录一次）' };
      historyAccess.assertCurrent(app, requestActor, identity);
      const historyActor = historyAccess.actor(app, identity);
      if (desktopContinuation && local && !local.cached)
        continuationGrant = deviceContinuation.grant(app, local, identity, opts);
      const assertContinuationOwner = (row = local) => continuationGrant
        ? deviceContinuation.assert(continuationGrant, app, identity, opts.chatId, row)
        : startSavedCopy ? historyAccess.assertReadable(app, local.id, historyActor, local)
        : historyAccess.assertOwner(app, opts.chatId, historyActor, row);
      const savedFullAccess = async cwd => {
        const policy = !continuationGrant && await deviceContinuation.nativeAccessPolicy(
          app, local, historyActor, session, opts.adapterId, cwd);
        if (policy?.mode !== 'full') throw Error('原会话的完全访问权限已变化，请重新打开会话');
        return policy;
      };
      const openingConnection = connectionOf(identity);
      const localBindings = new Map();
      const assertHistoryCurrent = async connectionError => {
        const current = await identityOf(app);
        if (expectedIdentity && (!openingConnection || connectionOf(current) !== openingConnection))
          throw Error('连接环境已切换，本次自动化未启动');
        if (connectionError && historyAccess.actor(app, current).owner === historyActor.owner &&
            (!openingConnection || connectionOf(current) !== openingConnection)) throw Error(connectionError);
        historyAccess.assertCurrent(app, historyActor, current);
        return current;
      };
      const bindArchive = (handle, recovery) => {
        if (!recovery?.artifactHistory?.archive) return;
        _sharedHistory.bindContinuationArtifacts(handle, recovery, () => {
          if (session.get(handle.ref) !== handle || _cloudHandoff.guard(handle))
            throw Error('账号或会话已变化，请重新打开成果');
        });
      };
      let verifiedArtifacts;
      const verifiedDeviceHistory = async idlePi => {
        const verified = await _sharedHistory.prepareContinuation(local.id, { refresh: true,
          ...(idlePi ? { idlePi } : {}),
          ...(startDeviceSegment ? { allowUndispatchedTail: !continuationGrant, allowRetiredTools: !continuationGrant,
            expectedPendingUserDigest: opts.expectedPendingUserDigest ?? null } : {}) });
        await assertHistoryCurrent();
        if (continuationGrant) assertContinuationOwner(verified.row);
        else if (!historyAccess.usesDeviceChatContext(app, { chatId: local.id }, local, verified.row))
          throw Error('这条历史的归属已变化，请重新打开会话');
        if (verified.artifactHistory?.archive) verifiedArtifacts = { row: verified.row, artifactHistory: verified.artifactHistory };
        return verified;
      };
      function bindRecoverySend(handle, verified) {
        const marker = verified?.historyRecovery?.transcriptTail;
        const tools = require('../conversation/retired-tool-continuation.cjs');
        let retired = tools.savedSources(verified?.historyRecovery);
        if ((!marker && !retired.length) || handle.verifyRecoverySend) return;
        const verify = async () => {
          const nativeId = handle.nativeSessionId;
          if (retired.length) await _sharedHistory.verifyRetiredToolSend(local.id, nativeId,
            handle.verifyRecoverySend.accepted ? retired.filter(source => source.id !== nativeId) : retired);
          else await _sharedHistory.verifyRecoverySend(local.id, nativeId, marker);
          await assertHistoryCurrent();
          if (session.get(handle.ref) !== handle || handle.nativeSessionId !== nativeId)
            throw Object.assign(Error('最后一条消息的发送状态已变化，请重新打开会话后确认。'), { code: 'HISTORY_PENDING_USER_TAIL_CHANGED' });
        };
        handle.verifyRecoverySend = verify;
        handle.verifyRecoverySend.keepBackgroundProof = retired.some(source => source.backgroundCommands);
        if (retired.length) handle.bindSwitchedBackgroundProof = historyRecovery => {
          const sources = tools.savedSources(historyRecovery);
          if (!sources.some(source => source.backgroundCommands)) return;
          // A switch freezes the outgoing journal at its latest revision. A
          // newly authenticated command can also outlive the one-time guard.
          retired = sources;
          if (!handle.verifyRecoverySend) handle.verifyRecoverySend = verify;
          handle.verifyRecoverySend.keepBackgroundProof = true;
        };
      }
      if (automationContext) automationAccess.assertCurrent(automationContext, identity);
      if (expectedIdentity && (!openingConnection || openingConnection !== connectionOf(expectedIdentity))) {
        return { ok: false, reason: '连接环境已切换，本次自动化未启动' };
      }
      const selectNativeSource = async native => {
        await assertHistoryCurrent();
        // An account alias may reattach a running FreeHand session, but only a
        // local open can start one. Keep the passive view intact on refusal.
        if (native.adapterId === 'freehand' && session.findBySessionId(native.id)?.adapterId !== 'freehand')
          throw Error('FreeHand 仅支持本机普通对话');
        // A previously attached account projection may have hidden an archive
        // while local history was unavailable. Retire only that passive view;
        // an existing execution runtime must be reattached below, never closed.
        const views = new Set([opts.chatId, native.id].map(id => session.findBySessionId(id)));
        for (const view of views) {
          if (view?.adapterId !== 'account-sync') continue;
          if (view.inFlight?.()) throw Error('这条会话还在执行，完成或停止后再操作');
          if (!await closeFailedOpen(view)) throw Error('会话仍在关闭，请稍后重试');
          await assertHistoryCurrent();
        }
        nativeLocal = true;
        Object.assign(opts, { chatId: native.id, adapterId: native.adapterId || 'pi',
          accountConversation: false, accountProjection: false });
      };
      const selectedLive = opts.chatId && session.findBySessionId(opts.chatId);
      if (opts.chatId && !deviceHistoryIntent && (!selectedLive || selectedLive.adapterId === 'account-sync') &&
          typeof _accountSync !== 'undefined' && _accountSync?.isAccountConversation?.(opts.chatId)) {
        knownAccountProjection = true;
        const item = await _accountSync.row(opts.chatId);
        await assertHistoryCurrent();
        if (item?.deleted) return { ok: false, notFound: true, reason: '这条会话已经不存在了' };
        const native = await require('../conversation/account-native-source.cjs').resolve({ app, session, item, identity });
        await assertHistoryCurrent();
        if (native) await selectNativeSource(native);
      }
      // Resolve account aliases before choosing a live handle or native archive.
      // A source alias may already equal the native ID after an earlier lookup;
      // equality is not evidence that this conversation must stay read-only.
      if (opts.chatId && !deviceHistoryIntent && !nativeLocal && (!selectedLive || selectedLive.adapterId === 'account-sync') &&
          typeof _accountSync !== 'undefined' && typeof _accountSync?.openProjection === 'function') {
        const projection = await _accountSync.openProjection(opts.chatId).catch(() => null);
        if (projection) {
          await assertHistoryCurrent();
          const item = projection.historyRow?.();
          if (item?.deleted) return { ok: false, notFound: true, reason: '这条会话已经不存在了' };
          const native = await require('../conversation/account-native-source.cjs').resolve({
            app, session, item, identity });
          await assertHistoryCurrent();
          if (native) await selectNativeSource(native);
          else if (!session.findBySessionId(opts.chatId)) {
            const handle = session.attachView(projection);
            _sessionOwners?.bind(handle, identity, { connection: true });
            if (event) _attach(handle, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
            else _detach(handle);
            _wire(BrowserWindow, handle);
            return _openReply(handle, { resumed: true, attached: true, accountConversation: true });
          }
        }
      }
      // Start the SDK/model work while local capability policy and Skill
      // discovery are being resolved. `prewarm` shares model-config's pending
      // request, so session.open will await the same result instead of
      // issuing a second request. A failure is intentionally left to
      // session.open, which can return the user-facing reason.
      if (!opts.chatId && String(opts.adapterId || 'pi') === 'pi' && typeof session.prewarm === 'function') {
        Promise.resolve(session.prewarm(app, identity, String(opts.modelName || ''), String(opts.modelProviderId || '')))
          .catch(() => {});
      }
      /* Reconnect to the existing in-memory session when opening active history; never start a duplicate runtime. */
      if (opts.chatId) {
        const previous = continuationGrant && typeof runtimeSession !== 'undefined'
          ? runtimeSession.findBySessionId(opts.chatId) : null;
        if (previous && !session.findBySessionId(opts.chatId)) {
          const switching = require('../agent-runtime/switchable-conversation');
          if (switching.busy(previous) || switching.goalSwitchBlocked(previous.snapshot()))
            return { ok: false, reason: '原账号的会话仍在执行或等待处理，请完成后再继续' };
          // A different account gets a fresh runtime only after an idle handle
          // has closed authoritatively. Never stop work or adopt its credentials.
          if (!await closeFailedOpen(previous)) throw Error('原会话尚未完成关闭，请稍后重试');
          await assertHistoryCurrent();
        }
        let live = session.findBySessionId(opts.chatId);
        if (live?.workspaceBinding) {
          try { require('./resume-cwd').check(live.workspaceBinding, live.cwd); }
          catch (error) {
            const switching = require('../agent-runtime/switchable-conversation');
            if (switching.busy(live) || switching.goalSwitchBlocked(live.snapshot()))
              throw Object.assign(Error('工作目录已变化，请先停止当前执行，再重新定位工作目录'), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
            assertContinuationOwner(local || live.historyRow?.());
            if (!await closeFailedOpen(live)) throw error;
            await assertHistoryCurrent();
            live = null;
          }
        }
        if (live?.verifyRecoverySend && (!desktopContinuation || historyAccess.requestsAccountContext(opts)))
          return { ok: false, code: 'HISTORY_RECOVERY_DESKTOP_ONLY', reason: '请在打开这条历史的桌面普通会话中发送。' };
        if (startDeviceSegment && live) {
          const switching = require('../agent-runtime/switchable-conversation');
          if (switching.busy(live) || switching.goalSwitchBlocked(live.snapshot()))
            return { ok: false, reason: '会话仍在执行或等待处理，请完成后再继续' };
          if (opts.accessMode === 'full') await savedFullAccess(local.cwd);
          let reusable = deviceContinuation.matchesLiveSelection(live, opts, identity, historyActor.owner);
          if (reusable || opts.expectedPendingUserDigest || live.verifyRecoverySend) {
            const verified = await verifiedDeviceHistory(reusable && live.adapterId === 'pi' ? live : null);
            if (session.findBySessionId(opts.chatId) !== live || switching.busy(live) ||
                switching.goalSwitchBlocked(live.snapshot()) ||
                deviceContinuation.matchesLiveSelection(live, opts, identity, historyActor.owner) !== reusable)
              throw Error('会话或模型选择已变化，请重新打开历史');
            if (reusable && verified.historyRecovery?.transcriptTail) {
              reusable = live.snapshot().historyRecovery?.transcriptTail?.digest === verified.historyRecovery.transcriptTail.digest;
              if (reusable) bindRecoverySend(live, verified);
            } else if (reusable && (verified.historyRecovery?.retiredRunnerSources || verified.historyRecovery?.retiredPiSources)) {
              const tools = require('../conversation/retired-tool-continuation.cjs');
              const nativeId = live.nativeSessionId || live.sessionId;
              reusable = !tools.savedSources(verified.historyRecovery).some(source =>
                source.id === nativeId && tools.requiresFreshSegment(source));
              if (reusable) bindRecoverySend(live, verified);
            } else if (live.verifyRecoverySend) reusable = false;
          }
          if (!reusable) {
            if (!await closeFailedOpen(live)) throw Error('原会话尚未完成关闭，请稍后重试');
            await assertHistoryCurrent();
            live = null;
          }
        }
        if (live && !deviceHistoryIntent) {
          // Reopening a managed Issue checks for a newer authoritative attempt.
          // Dispose only the passive view. The remote execution keeps running.
          const checked = await _cloudHandoff.refreshTaskExecution?.(opts.chatId, true, true);
          if (checked?.needsNewView && live.passiveCloudView) {
            if (!await closeFailedOpen(live)) throw Error('原会话尚未完成关闭，请稍后重试');
            await assertHistoryCurrent();
            live = null;
          }
        }
        if (live) {
          try {
          // A shared segment never reattaches the creator's business or memory context.
          if (!deviceContinuation?.guard(live, identity, opts)) {
            memories.assertOwner(identity, opts.chatId);
            require('../conversation/requirement-context').assertOwner(app, live, identity);
            await require('../conversation/acceptance-session').attach(app, live, { resumed: true }, identity);
          }
          await assertHistoryCurrent();
          require('../conversation/acceptance-session').assertTask(live, opts.taskRef);

          const requestedTaskId = String(opts.taskRef || '').trim();
          const liveTaskIds = new Set([
            ...(Array.isArray(live.taskIds) ? live.taskIds : []),
            ...(Array.isArray(live.taskBindings) ? live.taskBindings.map((item) => item && (item.taskId || item.id)) : []),
            String(live.taskRef || ''),
          ].map((item) => String(item || '').trim()).filter(Boolean));
          if (requestedTaskId && !liveTaskIds.has(requestedTaskId) && typeof live.bindTask === 'function') {
            await require('../conversation/requirement-context').checkBinding({ app, handle: live, identity,
              identityOf: () => (sendIdentityOf || identityOf)(app) },
              requestedTaskId, route => taskInput.request(identity, route));
            await assertHistoryCurrent();
            const bound = await live.bindTask(requestedTaskId, opts.taskTitle);
            await assertHistoryCurrent();
            if (!bound || bound.ok === false) return bound || { ok: false, reason: "需求会话绑定失败" };
          }
          const boundTaskIds = new Set([
            ...liveTaskIds,
            ...(Array.isArray(live.taskIds) ? live.taskIds : []),
            ...(Array.isArray(live.taskBindings) ? live.taskBindings.map((item) => item && (item.taskId || item.id)) : []),
            String(live.taskRef || ''),
          ].map((item) => String(item || '').trim()).filter(Boolean));
          if (!opts.requireTaskBinding || !requestedTaskId || boundTaskIds.has(requestedTaskId)) {
            await assertHistoryCurrent();
            if (ownerModelReplacement) {
              checkOwnerModel();
              require('../conversation/requirement-context').identityMatches(live, identity);
              if (session.get(live.ref) !== live || live.adapterId !== local.adapterId || _cloudHandoff.guard?.(live) ||
                  typeof live.selectModel !== 'function') throw Error('会话或模型选择已变化，请重新打开历史');
              const result = await live.selectModel(opts.modelName, String(opts.modelProviderId || '').trim());
              if (!result?.ok) return result || { ok: false, reason: '当前模型不可用，请选择可用模型。' };
              await assertHistoryCurrent();
            }
            bindArchive(live, verifiedArtifacts);
            if (preview.appConversationOrigin?.(event?.sender)) await applicationEntries.remember(live, event?.sender, identity);
            require('./app-mcp-grant.cjs').bind(live, event?.sender, appPluginId, app, { identityOf: sendIdentityOf || identityOf });
            _bindUsage(live, identity, live.usageAgentKey || opts.adapterId || 'pi', automationContext);
            if (event) _attach(live, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
            else _detach(live);
            _wire(BrowserWindow, live);
            _cloudHandoff.observe(live);
            return _openReply(live, { resumed: true, attached: true, seeded: 0 });
          }
          } catch (error) {
            // Reattaching must never destroy a runtime that was already live.
            _discardRenderer(live);
            throw error;
          }
        }
      }
      // Account projections are read-only views and are not registered Agent
      // adapters. Never pass a stale projection row to session.open: that
      // would turn a recoverable history miss into an adapter-not-registered
      // error page. The sidebar can refresh the authenticated directory and
      // retry the projection without creating a duplicate local session.
      if (opts.chatId && (knownAccountProjection && !nativeLocal || String(opts.adapterId || '').toLowerCase() === 'account-sync' ||
          opts.accountConversation === true || opts.accountProjection === true)) {
        return { ok: false, code: 'ACCOUNT_HISTORY_UNAVAILABLE',
          reason: '账号会话暂时无法读取，请刷新历史后重试' };
      }
      if (opts.chatId && !deviceHistoryIntent && typeof _cloudHandoff.reopen === 'function') {
        const remote = await _cloudHandoff.reopen(opts.chatId,
          'cloud-' + require('node:crypto').randomUUID());
        if (remote) {
          try {
            const current = await assertHistoryCurrent('账号或服务已切换，请在当前连接重新打开会话');
            if (!openingConnection || connectionOf(current) !== openingConnection)
              throw Error('账号或服务已切换，请在当前连接重新打开会话');
          }
          catch (error) {
            await closeFailedOpen(remote);
            throw error;
          }
          let handle;
          try {
            handle = session.attachView(remote);
            _sessionOwners?.bind(handle, identity, { connection: true });
            if (event) _attach(handle, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender)); else _detach(handle);
            _wire(BrowserWindow, handle);
            return _openReply(handle, { resumed: true, attached: true, cloud: true });
          } catch (error) {
            if (handle) await closeFailedOpen(handle);
            else await closeFailedOpen(remote);
            throw error;
          }
        }
      }
      /* Resume the archive identified by the selected history entry. */
      // Existing sessions stay attachable during maintenance; new runtimes remain blocked.
      const maintenance = updateWorkloads.guard();
      if (!maintenance.ok) return maintenance;
      // Start policy, Skill discovery and local capability checks before the
      // archive/attachment work below. The same promise is awaited after
      // those local steps, so a new chat does not serialize policy latency
      // ahead of every other preparation task.
      const skillDirs = _skillDirs(app);
      const deviceGrants = () => capabilityGrantsOf ? capabilityGrantsOf(app) : [];
      const openingGrants = deviceGrants();
      const requestedCapabilities = Array.isArray(opts.capabilities) ? opts.capabilities : undefined;
      const capabilityPromise = capabilities.resolve({
        app,
        identity,
        skillDirs,
        requested: requestedCapabilities, deviceGrants: openingGrants,
        selectedSkills: Array.isArray(opts.skills) ? opts.skills : [],
      });
      // The native consent dialog can outlive capability discovery. Observe a
      // rejection now; the awaited original promise still reports it below.
      capabilityPromise.catch(() => {});
      let resume = null, deviceHistoryRecovery = null, dormantRunner;
      if (opts.chatId) {
        // Opening one identity must not refresh every adapter's sidebar first.
        try {
          if (startSavedCopy) deviceHistoryRecovery = await _sharedHistory.prepareSavedContinuation(local.id);
          if (continuationGrant && !startDeviceSegment)
            deviceHistoryRecovery = await deviceContinuation.prepare(continuationGrant, _sharedHistory, identity, session);
          // A desktop caller omitting the navigation intent cannot bypass the
          // same receipt check by asking for a legacy native resume.
          if (!deviceHistoryRecovery && deviceHistory && _sharedHistory.prepareContinuation) {
            const verified = await verifiedDeviceHistory();
            // An owned Pi fork already has an independent native transcript. A new
            // recovery segment would omit its inherited turns from the first send.
            const nativeFork = fork?.native && !continuationGrant && !savedCopy &&
              (opts.adapterId || 'pi') === 'pi' && (local.adapterId || 'pi') === 'pi' &&
              !verified.historyRecovery?.nativeArchiveMissing && !verified.historyRecovery?.transcriptTail &&
              !require('../conversation/runtime-segments').read(app, local.id);
            if (startDeviceSegment && !nativeFork) deviceHistoryRecovery = verified;
          }
        } catch (error) {
          if (!startDeviceSegment && ['NATIVE_HISTORY_MISSING', 'HISTORY_INCOMPLETE', 'HISTORY_UNRESOLVED_TOOLS'].includes(error.code))
            return await openLocalHistory(true);
          throw error;
        }
        if (deviceHistoryRecovery) {
          resume = { ...(startSavedCopy ? deviceHistoryRecovery.row : local), path: '', runtimeConversationId: '' };
        } else if (local && !local.cached && _sharedHistory?.prepareContinuation) {
          const restored = await require('../conversation/native-history-opening.cjs').resolve({ app, session,
            history: _sharedHistory, row: local, actor: historyActor });
          if (restored.readOnly) return await openLocalHistory();
          resume = restored.resume; deviceHistoryRecovery = restored.recovery; dormantRunner = restored.dormantRunner;
        } else if (typeof session.archivedConversation === 'function') {
          resume = await session.archivedConversation(app, opts.chatId, { strict: true });
        } else {
          const got = await session.history(app, Number.MAX_SAFE_INTEGER);
          resume = ((got && got.chats) || []).find((c) => c.id === opts.chatId) || null;
        }
        await assertHistoryCurrent();
        if (!resume) {
          await capabilityPromise.catch(() => {});
          return { ok: false, notFound: true, reason: '这条对话找不到了（存档可能已被清理）' };
        }
        assertContinuationOwner(resume);
      }
      const workOpening = require('../conversation/work-conversation-opening');
      // A shared work form supplies history only. Its first task execution must
      // still go through the original business entry point.
      const work = workOpening.prepare(app, opts, continuationGrant ? null : resume, identity, preferences.isTrusted(event), session);
      if (work.first) opts.accessMode = work.accessOptions.accessMode;
      if (opts.chatId && (Object.hasOwn(opts, 'accessDraftId') || Object.hasOwn(opts, 'accessConsentId'))) {
        accessConsent = newChatAccess.reserve(event, work.accessOptions, expectedIdentity);
        delete opts.accessDraftId; delete opts.accessConsentId;
      }
      if (resume?.adapterId && !work.first && !startDeviceSegment) opts.adapterId = resume.adapterId;
      if (resume && (String(opts.adapterId || '').toLowerCase() === 'account-sync' ||
          resume.accountConversation === true || resume.accountProjection === true)) {
        return { ok: false, code: 'ACCOUNT_HISTORY_UNAVAILABLE',
          reason: '账号会话暂时无法读取，请刷新历史后重试' };
      }
      // History links can omit the Agent or carry a stale composer choice.
      // Resolve the archived identity first, then warm only its actual runtime.
      if (resume && String(opts.adapterId || 'pi') === 'pi' && typeof session.prewarm === 'function') {
        Promise.resolve(session.prewarm(app, identity, String(opts.modelName || ''), String(opts.modelProviderId || ''))).catch(() => {});
      }
      const ref = 'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      const workspaces = require('./resume-cwd');
      if (fork) await fork.allocate();
      const requestedCwd = resume?.cwd || (!resume || startSavedCopy ? _newSessionCwd(app, ref, opts) : null);
      // A sidebar visit can reach native resume for an older account-bound
      // automation. Only a user-initiated continuation or retry may pick a folder.
      const viewingHistory = opts.historyIntent === 'view';
      const workspaceBinding = resume && !startSavedCopy
        ? await workspaces.resolve(app, opts.chatId, resume.cwd, {
          workRoot: workDir(app, { create: false }),
          localArchive: desktopContinuation && local && !continuationGrant &&
            (local.workOwner || local.activeTaskId || !historyAccess.requestsAccountContext(opts))
            ? { row: local, actor: historyActor, session } : undefined,
          fallback: opts.nativeRelay ? null : () => _defaultCwd(app),
          choose: desktopContinuation && !viewingHistory ? (old, known) => workspaces.pick(
            BrowserWindow.fromWebContents(event.sender), old, known) : null,
          confirmReplacement: desktopContinuation && !continuationGrant &&
            historyAccess.usesDeviceChatContext(app, opts, local, resume)
            ? (old, selected) => workspaces.confirmReplacement(BrowserWindow.fromWebContents(event.sender), old, selected) : null,
          validate: async ({ replacement = false } = {}) => {
            const latest = replacement ? (await verifiedDeviceHistory()).row : resume;
            await assertHistoryCurrent();
            if (event && !preferences.isTrusted(event)) throw Error('请重新打开原会话');
            if (replacement && (!latest || latest.deleted || latest.cached ||
                !historyAccess.usesDeviceChatContext(app, opts, latest, resume) ||
                historyAccess.assertDeviceReadable(app, local.id, historyActor, latest)?.sharedOnDevice))
              throw Error('会话归属已变化，请重新打开会话');
            assertContinuationOwner(latest);
          },
        }).catch(error => {
          if (error.code === 'WORKSPACE_RELOCATION_REQUIRED' && desktopContinuation && viewingHistory &&
              local && !work.first && !historyAccess.requestsAccountContext(opts)) return null;
          throw error;
        })
        : workspaces.capture(requestedCwd);
      if (!workspaceBinding) {
        await assertHistoryCurrent();
        historyAccess.assertOwner(app, local.id, historyActor, local);
        return await openLocalHistory(true, false, { workspaceRelocationRequired: true });
      }
      const cwd = requestedCwd && workspaces.at(workspaceBinding, requestedCwd) ? path.resolve(requestedCwd) : workspaceBinding.cwd;
      let relocatedPolicy;
      if (resume) {
        const oldCwd = resume.cwd;
        if (work.bootstrap) work.bootstrap.cwd = cwd;
        if (resume.adapterId && resume.adapterId !== 'pi' && !work.first && !deviceHistoryRecovery &&
            oldCwd && !workspaces.at(workspaceBinding, oldCwd)) {
          // A CLI may restore its own old path on native resume. Start a clean
          // segment only after complete, settled, authenticated local history.
          if (!local || !_sharedHistory?.prepareContinuation) throw Error('原执行记录暂不可核验，请先恢复本地历史');
          deviceHistoryRecovery = await _sharedHistory.prepareContinuation(local.id, { refresh: true });
          await assertHistoryCurrent();
          relocatedPolicy = await workspaces.runnerPolicy(app, resume, workspaceBinding);
          resume = { ...resume, path: '', runtimeConversationId: '' };
        }
      }
      let requirementBot;
      if (raw?.requirementBotMode !== undefined) {
        if (!desktopContinuation || resume || appRequest || work.first || accessConsent)
          throw Error('请从需求池新建机器人会话');
        requirementBot = await require('../access-control/requirement-bot').prepare({
          app, event, options: raw, identity, currentIdentity: () => assertHistoryCurrent(),
          request: taskInput.request, confirm: confirmFullAccess,
        });
      }
      const permitted = await workOpening.applyPolicy({ app, event, options: opts, resume: startSavedCopy ? null : resume, work, cwd,
        automationContext, accessConsent, BrowserWindow, confirmFullAccess: requirementBot?.confirmFullAccess || confirmFullAccess });
      if (!permitted.ok) { await capabilityPromise.catch(() => {}); return permitted; }
      const replacedWorkspace = workspaceBinding.replaced && !continuationGrant && resume &&
        workspaceBinding.unverifiedAliases.some(old => workspaces.samePath(old, resume.cwd));
      // The preview supplies "standard" when no unified mode is selected.
      // Per-request Agents must negotiate each action with the live Runner.
      const requestOnlyFork = fork?.native && startDeviceSegment && !continuationGrant && !replacedWorkspace &&
        !opts.accessPolicy && opts.mode !== 'readonly' && opts.accessMode === 'standard' &&
        require('../agent-runtime/runtime-catalog').runtime(opts.adapterId)?.accessControl?.approval === 'acp-request';
      if (!requestOnlyFork && !startSavedCopy && (continuationGrant || startDeviceSegment || replacedWorkspace) && deviceHistoryRecovery) {
        const rules = require('../access-control/policy');
        const readOnly = opts.mode === 'readonly' || opts.accessMode === 'readonly';
        if (replacedWorkspace && !readOnly) {
          // The preview's selected mode may predate the native relocation dialog.
          // Only a policy verified for this workspace can restore its privilege.
          const verified = await deviceContinuation?.nativeAccessPolicy(app, local, historyActor, session, opts.adapterId, cwd);
          if (!verified || verified.mode === 'readonly') opts.accessPolicy = rules.create('readonly', cwd);
          else if (verified.mode === 'full' && opts.accessMode === 'full') opts.accessPolicy = verified;
          else opts.accessPolicy = rules.create('standard', cwd);
        } else opts.accessPolicy = !readOnly && startDeviceSegment && opts.accessMode === 'full' ? await savedFullAccess(cwd)
          : rules.create(readOnly ? 'readonly' : 'standard', cwd);
      }
      if (relocatedPolicy) opts.accessPolicy = relocatedPolicy;
      // A per-chat scratch directory is not a reusable engineering workspace.
      const scratchRoot = path.resolve(workDir(app), 'temp');
      const memoryRelativeCwd = path.relative(scratchRoot, path.resolve(cwd));
      const scratchCwd = !memoryRelativeCwd || (!memoryRelativeCwd.startsWith('..' + path.sep) && memoryRelativeCwd !== '..' && !path.isAbsolute(memoryRelativeCwd));
      // Ordinary desktop chats must remain portable across local account switches
      // even if this account has accumulated personal or organization memories.
      const deviceChatContext = Boolean(continuationGrant || desktopContinuation &&
        historyAccess.usesDeviceChatContext(app, opts, local, resume));
      if (fork && (!deviceChatContext || !fork.native && (opts.adapterId || 'pi') !== 'pi'))
        throw Error('聊天分支仅支持本机普通聊天。');
      const memoryOptions = { ...opts, cwd, workspaceExplicit: !scratchCwd, resumed: Boolean(resume), deviceChatContext,
        ...(fork ? { forkContext: true } : {}) };
      const memoryContextPromise = deviceChatContext ? Promise.resolve({ ids: [], items: [], prompt: '', scopes: [] })
        : memories.context(identity, memoryOptions);
      // Start optional memory lookup alongside attachment/capability preparation.
      memoryContextPromise.catch(() => {});
      const inputDir = path.join(workDir(app), 'temp', ref, '.soduwork-inputs');
      const staged = resume ? { files: [], warnings: [] }
        : await attachments.stage(cwd, opts.attachments, { stagingDir: inputDir });
      const resolved = await capabilityPromise;
      const liveSkills = require('../conversation/enabled-skill-catalog.cjs').create({
        app, identity, identityOf: sendIdentityOf || identityOf, skillDirs: () => _skillDirs(app),
        deviceGrants, openingGrants, requested: requestedCapabilities, opening: resolved,
      });
      const explicitMissing = (resolved.catalog.businessSkills || []).filter((item) =>
        resolved.selectedSkills.includes(item.name) && !item.installed);
      if (explicitMissing.length) {
        return {
          ok: false,
          reason: '本次选择的 Skill 没有在当前电脑完成安装：' +
            explicitMissing.map((item) => item.name).join('、') +
            '。请检查后台连接后重试。',
        };
      }
      const memoryContext = await memoryContextPromise;
      let recallSessionId = '';
      const allowPersonal = !deviceChatContext && memoryContext.prompt &&
        memoryContext.items?.some(item => item.scope === 'personal');
      const recallPersonal = !fork && desktopContinuation && !continuationGrant && !deviceHistoryRecovery &&
        (deviceChatContext || allowPersonal) && !opts.taskRef && !opts.taskId && !opts.pluginEditId
        ? _sharedHistory?.localForks?.personal(requestActor, deviceChatContext ? () => recallSessionId : undefined,
          () => recallSessionId)
        : undefined;
      const spec = sessionSpec.build({ ...opts, cwd }, resolved, {
        cwd,
        readOnly: !requestOnlyFork && (_conf().mode || 'full') === 'readonly',
      });
      if (automationContext) automationAccess.assertCurrent(automationContext, await identityOf(app));
      if (event && !preferences.isTrusted(event)) return { ok: false, reason: '请在 SoduWork 工作区中打开对话' };
      accessConsent?.assertValid();
      let automationPluginLock = expectedIdentity ? opts.pluginLock : null;
      const editSource = opts.pluginEditId && !opts.chatId ? await require('../jiyong-edit-source.cjs').prepare({
        app,identityOf,pluginId:opts.pluginEditId,cwd:spec.cwd,readOnly:spec.readOnly,
      }) : null;
      const deliveryWorkspaces = require('../conversation/delivery-workspace.cjs');
      // A local replica supplies the device-owned namespace on resume. Remote
      // imports and renderer options never determine an output directory.
      const legacyChat = !local && resume && historyAccess.usesDeviceChatContext(app, opts, resume);
      const receivedChat = local?.deviceTransferId && !historyAccess.requestsAccountContext(opts) &&
        historyAccess.classifyLocal(app, local.id, local).kind === 'ordinary';
      // A fresh ordinary automation needs the same output isolation as a desktop
      // chat. Keep its account-bound opening separate from desktop continuation.
      const newAutomation = expectedIdentity && !resume && !opts.chatId && !appPluginId && !opts.pluginLock &&
        historyAccess.usesDeviceChatContext(app, opts);
      const localChat = (!continuationGrant || ordinaryDeviceHistory) && !work.first && !spec.taskRef &&
        !memoryContext?.ids?.length && !String(memoryContext?.prompt || '').trim() &&
        (newAutomation || desktopContinuation && (deviceChatContext || legacyChat || receivedChat));
      const explicitProject = resume ? resume.cwd &&
        (Boolean(local?.deliveryWorkspaceKey || workspaceBinding.deliveryWorkspaceKey) || !scratchCwd) : Boolean(opts.cwd);
      const deliveryWorkspace = localChat && explicitProject
        ? deliveryWorkspaces.allocate(cwd, local?.deliveryWorkspaceKey ?? workspaceBinding.deliveryWorkspaceKey) : null;
      // Keep the original desktop allocation across new runtime handles on resume.
      // Explicitly selected folders never receive another chat's scratch ownership.
      const scratchWorkRoot = localChat && !explicitProject ? workDir(app) : undefined;
      if (scratchWorkRoot && !resume && workspaces.ownsScratch({ ...workspaceBinding, scratchRef: ref }, scratchWorkRoot, cwd))
        workspaceBinding.scratchRef = ref;
      // Record the private allocation without granting artifact collection.
      // This also works for adapters without a Pi session header.
      const newAppEdit = editSource && desktopContinuation && !resume && !continuationGrant &&
        !fork && !spec.taskRef && !opts.taskId && !work.first;
      if ((newAutomation || newAppEdit) && !opts.cwd && !scratchWorkRoot && !explicitProject &&
          workspaces.ownsScratch({ ...workspaceBinding, scratchRef: ref }, workDir(app), cwd)) {
        if (newAppEdit) workspaceBinding.appEditRef = ref;
        else workspaceBinding.automationRef = ref;
      }
      let openingTimedOut = false;
      const openingPromise = Promise.resolve().then(async () => {
        await assertHistoryCurrent();
        if (opts.chatId) {
          assertContinuationOwner(resume);
        }
        if (!startSavedCopy && startDeviceSegment && opts.accessPolicy?.mode === 'full') await savedFullAccess(cwd);
        accessConsent?.assertValid();
        workspaces.check(workspaceBinding, cwd);
        checkOwnerModel();
        return session.open({
        ...(ownerModelReplacement ? { ownerModelReplacement: true } : {}),
        workspaceBinding, scratchWorkRoot, accessConversationId: opts.chatId,
        ...(requirementBot ? { botModelPreflight: true } : {}),
        ...(fork ? { forkReference: fork.turns } : {}),
        ...(fork?.recall || recallPersonal ? { recallPersonal: fork?.recall || recallPersonal } : {}),
        app, identity, cwd: spec.cwd, ref, deliveryWorkspace, runtimeConversationId: resume?.runtimeConversationId,
        ...(newAppEdit && workspaceBinding.appEditRef ? { appEditDraft: editSource.draft } : {}),
        deviceHistoryRecovery, deviceContinuationGrant: continuationGrant, startDeviceSegment,
        workConversation: work.bootstrap,
        workConversationId: work.first ? resume.id : undefined,
        validateWorkConversation: work.first ? () => work.validate({ event, identityOf: sendIdentityOf || identityOf,
          request: route => taskInput.request(identity, route) }) : undefined,
        adapterId: String(opts.adapterId || 'pi'),
        readOnly: spec.readOnly,
        accessPolicy: spec.accessPolicy,
        skillDirs: spec.skillDirs, optionalSkillDirs: spec.optionalSkillDirs,
        prefetchSkillPolicy: liveSkills.prefetch, resolveEnabledSkills: liveSkills.refresh,
        resolveSkills: skillTurn.resolver({ app, identity, identityOf: sendIdentityOf || identityOf,
          skillDirs: () => _skillDirs(app),
          onResolved: (submissionId, items) => require('./skill-failure-context.cjs').prepared(session.get(ref), submissionId, items) }),
        resolveConnectors: require('./connector-turn.cjs').resolver({
          app, identity, identityOf: sendIdentityOf || identityOf, ref, openingConnection,
          getHandle: () => session.get(ref), isActive: handle => _isActive(handle),
          publish: handle => _publish(BrowserWindow, handle, { kind: 'changed' }, _uiWindow.snapshot(handle)),
          allowed: liveSkills.allowsConnectors, selectedSkills: spec.selectedSkills,
        }),
        taskRef: spec.taskRef, taskTitle: spec.taskTitle,
        ...(resume?.title || fork?.title || opts.sessionTitle ? {
          sessionTitle: String(resume?.title || fork?.title || opts.sessionTitle).replace(/\s+/g, ' ').trim().slice(0, 240),
        } : {}),
        ...(opts.projectId ? { projectId: String(opts.projectId).trim().slice(0, 36) } : {}),
        ...(opts.repoId ? { repoId: String(opts.repoId).trim().slice(0, 36) } : {}),
        // A never-bound Pi draft can create its first binding only after its
        // saved creation receipt and current Hub ownership/state are verified.
        // Established archives still require their persisted task binding.
        requireTaskBinding: Boolean(opts.requireTaskBinding) && !work.bindCreatedTask,
        thinkingLevel: spec.thinkingLevel,
        // Identical model names across providers are distinct picker rows; carry
        // the picked provider so the opened session pins the checked row.
        ...(typeof opts.modelName === 'string' ? { modelName: spec.modelName,
          modelProviderId: String(opts.modelProviderId || '').trim() } : {}),
        reasoningEffort: spec.reasoningEffort,
        intent: spec.intent,
        goal: spec.goal,
        acceptance: spec.acceptance,
        budgetMinutes: spec.budgetMinutes,
        maxSteps: spec.maxSteps,
        capabilityIds: spec.capabilityIds,
        resolvePlugins: async (pluginIds, projectId, turnContext) => {
          if (automationPluginLock && pluginIds.includes(automationPluginLock.pluginId)) {
            const installed = automationPluginLock.pluginId.startsWith('local:')
              ? require('../personal-plugins').get(app, automationPluginLock.pluginId)
              : await require('../app-installed-remote.cjs').get({app,identityOf},automationPluginLock.pluginId);
            if (!installed.enabled || installed.version !== automationPluginLock.version || installed.checksum !== automationPluginLock.checksum) {
              throw new Error('自动化所选插件已变化，请重新确认插件版本后执行');
            }
          }
          const handle = session.get(ref);
          const appContext = await require('./app-mcp-grant.cjs').forSession(handle);
          // A switched conversation keeps its public ref. Bind the grant to the
          // active native session as well, even when switching back to the same Agent.
          const dshTurn = !automationContext && !appPluginId && !spec.taskRef && handle &&
            pluginIds.some(dshPlugins.isSelection)
            ? require('../desktop-plugins/dsh-turn.cjs').bind(session, handle, identity) : undefined;
          const grants = await pluginGrant.resolve({ app, identityOf, appContext, dshTurn,
            allowUnavailableApp: turnContext?.allowUnavailableApp === true && !automationPluginLock,
            ref: session.get(ref)?.sessionId || ref, owner: session.get(ref)?.deliveryOwner,
            pluginIds, projectId, cwd: spec.cwd, openingConnection, localBindings });
          automationPluginLock = null;
          return grants;
        },
        inputAttachments: staged.files,
        contextPrompts: [
          ...(deliveryWorkspace ? [deliveryWorkspaces.prompt(deliveryWorkspace)] : []),
          '【Browser Use 会话】仅当本轮已授权并使用 Browser Use 时，调用 browser.mjs 的每条命令都追加 --session ' +
            ref + '；后续操作当前页面时 URL 写 current。任务完成后执行 close。不要接管用户已打开的浏览器。',
          ...(resolved.selectedSkills && resolved.selectedSkills.length ? [
            '【本次明确选用的 Skill】' + resolved.selectedSkills.join('、') +
            '。若任务匹配，请优先遵循这些 Skill；仍须以已加载的 SKILL.md 为准。',
          ] : []),
          ...(fork?.native && deviceHistoryRecovery ? fork.handover() : []),
          ..._entryContextPrompts(opts.contextPrompts),
          ...(editSource ? [editSource.guide] : []),
          ...(memoryContext.prompt ? [memoryContext.prompt] : []),
          ...(staged.files.length ? [attachments.prompt(staged.files, {
            turnScoped: (opts.adapterId || 'pi') === 'pi' && !spec.taskRef,
          })] : []),
        ],
        ...dormantRunner,
        resumePath: resume && !work.bootstrap ? resume.path : '',
        /*
         * Track whether opening resumes a conversation even without a native archive path; output
         * and draft discovery then use conversation time boundaries.
         */
        resumedConversation: Boolean(resume && !work.bootstrap),
        // Replaying an archive is not evidence that a later failed attempt succeeded.
        retainedHistoryId: startSavedCopy ? undefined : local?.id,
        retainedExecutionFailure: !startSavedCopy && (require('../conversation/execution-outcome.cjs').recover(local) || local)?.state === 'failed',
        /* SDK uses the validated directory; the archive path remains separate. */
        resumeCwd: resume && !startDeviceSegment ? cwd : '',
        resumeAt: resume ? resume.at : 0,
        // Historical archives must paint immediately. Third-party extensions
        // are loaded serially by the SDK and one stalled extension used to
        // leave this IPC call pending forever. The first actual send restores
        // deferred tools at an idle boundary when the access policy permits it.
        noExtensions: Boolean(resume && opts.loadExtensions !== true),
        resourceLoadTimeoutMs: opts.resourceLoadTimeoutMs,
        });
      });
      // The reservation and immediate rollback share one cleanup promise so
      // finalization failures cannot close a runtime twice or leak late views.
      accessConsent?.track(openingPromise.then(result => result?.ok && result.session
        ? { ...result, session: { close: () => closeFailedOpen(result.session) } } : result));
      // The SDK has no cancellation token. If it returns after the watchdog,
      // close the late session immediately so a retry cannot create a hidden
      // duplicate runtime.
      openingPromise.then((late) => {
        if (accessConsent || !openingTimedOut || !late || !late.ok || !late.session) return;
        return closeFailedOpen(late.session);
      }).catch(() => {});
      let opened;
      try {
        opened = await _awaitBounded(openingPromise, OPEN_TIMEOUT_MS, '执行底座初始化超时');
      } catch (error) {
        openingTimedOut = error && error.code === 'SODUWORK_OPEN_TIMEOUT';
        if (openingTimedOut) return { ok: false, reason: '执行底座初始化超过 45 秒没有响应，请重试' };
        throw error;
      }
      if (!opened.ok) {
        const unavailable = ['ADAPTER_NOT_FOUND', 'RUNNER_MODEL_UNAVAILABLE', 'LOCAL_HISTORY_MODEL_UNAVAILABLE'];
        if (desktopContinuation && local && opts.historyIntent === 'view' && !work.first &&
            !historyAccess.requestsAccountContext(opts) && unavailable.includes(opened.runtimeError || opened.code)) {
          await assertHistoryCurrent();
          historyAccess.assertOwner(app, local.id, historyActor, local);
          const history = await openLocalHistory(true, false, { previewReason: '原执行底座或模型不可用，可查看此账号已保存的历史' });
          if (history.ok && (opened.runtimeError || opened.code) !== 'ADAPTER_NOT_FOUND') history.modelUnavailable = true;
          return history;
        }
        return opened;
      }
      try {
        await assertHistoryCurrent();
        if (opts.chatId) {
          assertContinuationOwner(resume);
        }
        workspaces.check(workspaceBinding, cwd);
        if (!resume || startSavedCopy) workspaces.write(app, opened.session.sessionId, workspaceBinding, null);
        opened.session.workspaceBinding = deliveryWorkspace && (!resume || startSavedCopy)
          ? workspaces.bindDelivery(app, opened.session.sessionId, workspaceBinding, deliveryWorkspace)
          : workspaceBinding;
        if (staged.files.length) await require('./paired-history-inputs.cjs').remember(app, opened.session.sessionId, ref);
        if (!continuationGrant) await require('../conversation/acceptance-session').attach(app, opened.session,
          resume ? { resumed: true } : { ...opts, resumed: false }, identity);
        requirementBot?.bind(opened.session);
        accessConsent?.assertValid();
        opened.session.ui = {
          mode: spec.readOnly ? 'readonly' : 'full',
          capabilities: resolved.capabilities,
          skills: (resolved.skills || []).filter(item => !Array.isArray(opened.session.skills) || opened.session.skills.includes(item.name)),
          selectedSkills: resolved.selectedSkills,
          inputAttachments: staged.files,
          attachmentWarnings: staged.warnings,
        };
        fork?.bind(opened.session.sessionId);
        recallSessionId = opened.session.sessionId;
        if (continuationGrant) {
          deviceContinuation.bind(opened.session, continuationGrant);
          opened.session.ui.memories = []; opened.session.ui.memoryScopes = [];
          opened.session.ui.capabilityWarnings = [...spec.warnings, ...(opened.session.skillWarnings || [])];
        } else {
          await memories.attach(opened.session, identity, memoryContext, [...spec.warnings, ...(opened.session.skillWarnings || [])], memoryOptions);
          fork?.attach(opened.session);
          require('../conversation/requirement-context').assertOwner(app, opened.session, identity);
        }
        accessConsent?.assertValid();
        await assertHistoryCurrent();
        bindArchive(opened.session, deviceHistoryRecovery || verifiedArtifacts);
        if (preview.appConversationOrigin?.(event?.sender)) await applicationEntries.remember(opened.session, event?.sender, identity);
        require('./app-mcp-grant.cjs').bind(opened.session, event?.sender, appPluginId, app, { identityOf: sendIdentityOf || identityOf });
        _bindUsage(opened.session, identity, opts.adapterId || 'pi', automationContext);
        if (event) _attach(opened.session, require('../conversation/app-surfaces.cjs').forSender(BrowserWindow, event.sender));
        else _detach(opened.session);
        _wire(BrowserWindow, opened.session);
        if (deliveryWorkspace && _sharedHistory) {
          await _sharedHistory.deliveryWorkspaceReady(opened.session);
          await assertHistoryCurrent();
          accessConsent?.assertValid();
          appRequest?.assertActive();
        }
        _cloudHandoff.observe(opened.session);
        appRequest?.assertActive();
        if (spec.taskRef && !resume) await prepareRequirementPartition(opened.session, identity);
        const reply = _openReply(opened.session, { resumed: !!resume, seeded: opened.seeded || 0 });
        bindRecoverySend(opened.session, deviceHistoryRecovery);
        accessConsent?.commit();
        if (!resume && !fork?.title && !opts.sessionTitle && !spec.taskRef && !automationContext && !appRequest &&
            !appPluginId && !opts.nativeRelay && !opened.seeded) firstTurnTitle.enroll(opened.session);
        return reply;
      } catch (error) {
        await closeFailedOpen(opened.session);
        throw error;
      }
    } catch (e) {
      // Background previews can retry transient archive and storage failures.
      // Never retry a denied read or fall through to an execution request.
      if (raw?.previewOnly && !e?.historyAccessFailure &&
          ['HISTORY_PREVIEW_VERSION_CHANGED', 'REQUIREMENT_PREVIEW_CHANGED', 'RUNNER_HISTORY_BUSY',
            'EBUSY', 'EAGAIN', 'ETIMEDOUT', 'SQLITE_BUSY'].includes(e?.code))
        return { ok: false, code: e.code, retryable: true };
      if (e?.code === 'HISTORY_CONCURRENT_UPDATE') return { ok: false, code: e.code, reason: '会话已变化，请重新打开' };
      if (['NATIVE_HISTORY_UNAVAILABLE', 'NATIVE_HISTORY_CHANGED', 'NATIVE_HISTORY_DIVERGED', 'HISTORY_UNRESOLVED_TOOLS',
        'HISTORY_INCOMPLETE', 'HISTORY_PENDING_USER_TAIL_CHANGED', 'WORKSPACE_RELOCATION_REQUIRED',
        'WORKSPACE_RELOCATION_CANCELLED', 'WORKSPACE_RECORD_UNAVAILABLE', 'HISTORY_TOO_LARGE'].includes(e?.code))
        return { ok: false, code: e.code, reason: e.message };
      return { ok: false, reason: '起会话失败：' + String((e && e.message) || e) };
    } finally {
      accessConsent?.finish();
    }
  }
  ipcMain.handle('pi-session-open', async (event, raw) => {
    // Only foreground history navigation redirects. Runner, automation and
    // requirement binding calls retain their execution/open contracts.
    if (raw?.chatId && !raw.previewOnly && !raw.taskRef && !raw.taskSession && !raw.requireTaskBinding && !raw.appRequestId) {
      try {
        const result = await applicationEntries.navigate(event, raw.chatId);
        if (!result.ok || result.handled) return { ...result, applicationOpened: result.handled === true };
      } catch (error) { return { ok: false, reason: String(error.message || error),
        ...(error.code === 'ACCOUNT_CONVERSATION_DELETED' ? { notFound: true, code: error.code } : {}) }; }
    }
    return openFromRenderer(event, raw);
  });
  /*
   * Immediate automation runs are opened by the schedule renderer after the Hub
   * has durably claimed the occurrence.  Keep the renderer's trusted event (so
   * access consent can still be shown), but bind the opening request to the
   * current device identity.  The identity is what makes a personal-plugin
   * lock authoritative in `openConversation`; a plain pi-session-open call has
   * no expected identity and consequently drops pluginLock before the first
   * turn.
   */
  ipcMain.handle('pi-session-automation-open', async (event, raw) => {
    const identity = await identityOf(app);
    if (!identity) return { ok: false, reason: '请先连接 SoduWork 服务并登录' };
    return openConversation(event, raw, identity);
  });
  /*
   * Acknowledge prompt acceptance immediately; publish long-running progress and results
   * through pi-session-event.
   */

  function prepareRequirementPartition(handle, identity) {
    const access = require('../conversation/history-access'), actor = access.actor(app, identity);
    return require('../conversation/requirement-partitions.cjs').ensure({ app, handle, identity,
      assertCurrent: async () => {
        const current = await (sendIdentityOf || identityOf)(app);
        if (session.get(handle.ref) !== handle) throw Error('会话已变化，请重新打开需求');
        access.assertCurrent(app, actor, current);
      } });
  }
  ipcMain.handle('pi-session-bind-task', async (event, ref, rawTaskId, rawTitle) => {
    const s = session.get(ref);
    if (!s) return { ok: false, reason: "这条会话已经不在了（可能已关闭）" };
    if (typeof s.bindTask !== 'function') {
      return { ok: false, reason: "当前客户端不支持需求会话绑定" };
    }
    if (s.verifyRecoverySend) return { ok: false, code: 'HISTORY_RECOVERY_DESKTOP_ONLY',
      reason: '请在打开这条历史的桌面普通会话中发送。' };
    try {
      const identity = await (sendIdentityOf || identityOf)(app);
      if (!identity) return { ok: false, reason: '请先连接 SoduWork 服务并登录' };
      const owner = s.usageIdentity;
      if (owner && (owner.hub !== identity.hub || owner.clientId !== identity.clientId))
        return { ok: false, reason: '账号或服务已变化，请重新打开这条对话' };
      require('../conversation/device-local-continuation.cjs').guard(s, identity, { taskId: rawTaskId });
      memories.assertOwner(identity, s.sessionId);
      await require('../conversation/acceptance-session').attach(app, s, { resumed: true }, identity);
      require('../conversation/acceptance-session').assertTask(s, rawTaskId);
      await require('../conversation/requirement-context').checkBinding({ app, handle: s, identity,
        identityOf: () => (sendIdentityOf || identityOf)(app) },
        rawTaskId, route => taskInput.request(identity, route));
      await prepareRequirementPartition(s, identity);
      if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
      return await Promise.resolve(s.bindTask(rawTaskId, rawTitle));
    } catch (error) {
      return { ok: false, reason: "需求会话绑定失败：" + String((error && error.message) || error) };
    }
  });

  async function sendConversation(ref, text, rawAttachments, rawOptions, observe, appRequest, guardFirstSend, desktopEvent) {
    let release;
    const handle = session.get(ref), recovery = handle?.verifyRecoverySend;
    if (handle?.adapterId === 'freehand' && (!require('../access-control/preferences').isTrusted(desktopEvent) ||
        appRequest || guardFirstSend || rawOptions?.source === 'automation' || rawOptions?.taskId ||
        rawOptions?.taskExecution || rawOptions?.goalMode || handle.taskRef || _cloudHandoff.guard(handle)))
      return { ok: false, accepted: false, notSent: true, reason: 'FreeHand 仅支持本机普通对话' };
    if (handle?.assertForkSend) {
      try {
        if (appRequest) throw Error('不能从应用发送分支消息。');
        handle.assertForkSend(desktopEvent, rawOptions, Boolean(guardFirstSend));
      } catch {
        return { ok: false, accepted: false, notSent: true, reason: '请用创建分支的账号，在本机普通聊天中继续。' };
      }
    }
    let verifyRecovery;
    if (recovery) {
      const allowed = () => desktopEvent && !appRequest && !guardFirstSend && rawOptions?.source !== 'automation' &&
        require('../access-control/preferences').isTrusted(desktopEvent) &&
        handle.attachedWindow?.webContents === desktopEvent.sender && !handle.detached &&
        !require('../work-preview').isAppComposer(desktopEvent.sender) &&
        !require('../work-preview').appContextFor(desktopEvent.sender) &&
        !require('../conversation/history-access').requestsAccountContext(rawOptions || {});
      const denied = { ok: false, accepted: false, notSent: true, code: 'HISTORY_RECOVERY_DESKTOP_ONLY',
        reason: '请在打开这条历史的桌面普通会话中发送。' };
      if (!allowed()) return denied;
      verifyRecovery = async () => {
        await recovery();
        if (!allowed()) throw Object.assign(Error(denied.reason), { code: denied.code });
      };
    }
    if (recovery?.busy) return { ok: false, accepted: false, notSent: true, reason: '正在核对上一条消息的发送状态，请稍后再试。' };
    const ordinaryWorkflowSend = options => !options?.taskId && !options?.taskExecution && options?.source !== 'automation' &&
      desktopEvent?.sender && handle && !appRequest && !guardFirstSend && !recovery && session.get(ref) === handle &&
      handle.attachedWindow?.webContents === desktopEvent.sender && !handle.detached &&
      require('../access-control/preferences').isTrusted(desktopEvent) &&
      !require('../work-preview').isAppComposer(desktopEvent.sender) &&
      !require('../work-preview').appContextFor(desktopEvent.sender) &&
      !require('../conversation/history-access').requestsAccountContext(options || {});
    try { release = session.deviceTransfer?.()?.admit(handle?.sessionId); }
    catch (error) { return { ok: false, accepted: false, notSent: true, reason: error.message }; }
    if (recovery) recovery.busy = true;
    try {
      const result = await submitConversation(ref, text, rawAttachments, rawOptions, observe, appRequest, guardFirstSend,
        verifyRecovery, ordinaryWorkflowSend);
      if (recovery && result?.accepted && handle.verifyRecoverySend === recovery) {
        if (recovery.keepBackgroundProof) recovery.accepted = true;
        else handle.verifyRecoverySend = null;
      }
      return result;
    } finally { if (recovery) recovery.busy = false; release?.(); }
  }
  async function submitConversation(ref, text, rawAttachments, rawOptions, observe, appRequest, guardFirstSend, recovery,
      ordinaryWorkflowSend) {
    appRequest?.assertActive();
    const skillTurn = require('./skill-turn');
    const maintenance = updateWorkloads.guard();
    if (!maintenance.ok) return maintenance;
    const s = session.get(ref);
    if (!s) return { ok: false, code: 'SESSION_NOT_FOUND', notSent: true, reason: '这条对话已经不在了（可能已关闭）' };
    try { if (s.workspaceBinding) require('./resume-cwd').check(s.workspaceBinding, s.cwd); }
    catch (error) { return { ok: false, accepted: false, notSent: true, code: error.code, reason: error.message }; }
    if (s.localReplica === true) return { ok: false, accepted: false, notSent: true,
      reason: '本地历史为只读，请使用当前账号新建会话继续' };
    const confirmedTaskInput = Object.hasOwn(rawOptions?.taskExecution ?? {}, 'inputManifest');
    const assignmentPluginId = rawOptions?.taskExecution?.assignmentPluginId;
    if (assignmentPluginId && (!Array.isArray(rawOptions?.plugins) ||
        rawOptions.plugins.length !== 1 || rawOptions.plugins[0]?.pluginId !== assignmentPluginId))
      return { ok: false, reason: '所选插件已变化，请重新安排执行' };
    let selectedSkills;
    try { selectedSkills = skillTurn.names(rawOptions?.skills); }
    catch (error) { return skillTurn.failure(error); }
    let pluginInputs = [];
    try {
      const rows = Array.isArray(rawOptions?.plugins) ? rawOptions.plugins : [];
      if (rows.some(row => row?.inputValues && typeof row.inputValues === 'object')) {
        pluginInputs = require('./plugin-context').inputSelections(rows, rows.map(row => row?.pluginId));
      }
    } catch (error) { return { ok: false, reason: error.message }; }
    let currentIdentity;
    try {
      // Memory ownership requires the current account's signed session. Device
      // credentials alone omit that account and incorrectly reject logged-in users.
      // The strict resolver reuses valid tokens; only renewal needs the network.
      const current = await (sendIdentityOf || identityOf)(app);
      appRequest?.assertActive();
      if (!current) return { ok: false, reason: '请先连接 SoduWork 服务并登录' };
      // Same-account environment changes do not invalidate access solely through usageIdentity's Hub and client fields.
      // Enforce account isolation through assertOwner fingerprints from memory and requirement bindings.
      if (s.sessionId?.startsWith('rq-ordinary-'))
        require('../conversation/device-local-continuation.cjs').assertSelections(rawOptions);
      if (!require('../conversation/device-local-continuation.cjs').guard(s, current, rawOptions)) {
        memories.assertOwner(current, s.sessionId);
        require('../conversation/requirement-context').assertOwner(app, s, current);
        await require('../conversation/acceptance-session').attach(app, s, { resumed: true }, current);
      }
      const acceptance = require('../conversation/acceptance-session').assertTask(s, rawOptions?.taskId);
      s.requirementBotStart?.(current, rawOptions, rawAttachments);
      // A device relay has no dedicated review action or authenticated delivery selection.
      if (acceptance && rawOptions?.nativeRelayGuard)
        throw Error('请在来源电脑的验收入口继续这次验收');
      if (acceptance) rawOptions = { ...(rawOptions || {}), taskId: acceptance.taskRef,
        taskExecution: { acceptanceOnly: true, acceptanceMode: acceptance.acceptanceMode, approvalId: acceptance.approvalId,
          ...Object.fromEntries(['acceptanceDraft', 'acceptanceInstruction', 'acceptanceArtifactVersionId'].filter(key =>
            typeof rawOptions?.taskExecution?.[key] === 'string').map(key => [key, rawOptions.taskExecution[key]])),
          ...(acceptance.acceptanceAttachmentIds ? { acceptanceAttachmentIds: acceptance.acceptanceAttachmentIds } : {}) } };
      else if (rawOptions?.taskExecution?.acceptanceOnly) {
        if (rawOptions?.taskExecution?.acceptanceExecutionSession !== true)
          throw Error('请从需求验收入口新建验收会话');
        /*
         * Reused execution conversations may review only their already-bound requirement; renderer
         * acceptanceOnly markers cannot authorize unrelated artifact reads.
         */
        const requestedTask = String(rawOptions?.taskId || '').trim();
        const boundIds = new Set([
          s.taskRef, s.taskId, s.activeTaskId, ...(s.taskIds || []),
          ...(s.taskBindings || []).map(row => row && (row.taskId || row.id)),
        ].map(value => String(value || '').trim()).filter(Boolean));
        if (!requestedTask || !boundIds.has(requestedTask))
          throw Error('原执行会话尚未绑定这项需求，请从需求验收入口重新打开');
      }
      currentIdentity = current;
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
    // Inspect only the selected IDs. The host resolves executable instructions
    // later, after dequeue, under the session's then-current permissions.
    const rawPluginObjects = Array.isArray(rawOptions && rawOptions.plugins)
      ? rawOptions.plugins : [];
    const rawPluginIds = Array.isArray(rawOptions && rawOptions.pluginIds)
      ? rawOptions.pluginIds : [];
    const selectedPluginIds = (rawPluginObjects.length ? rawPluginObjects : rawPluginIds)
      .map(item => String(item && typeof item === 'object' ? item.pluginId || '' : item || '').trim()).filter(Boolean);
    const clearing = rawOptions?.clearPluginSelection === true || rawOptions?.pluginSelection === 'clear';
    const creation = require('./creation-turn.cjs');
    if (creation.containsTemplate(text, rawOptions) ||
        rawAttachments?.length && await require('./attachments').hasCredentialFile(rawAttachments))
      return { ok: false, accepted: false, notSent: true, reason: creation.templateWarning };
    const refused = creation.rejectPrivateInput(text, rawOptions);
    if (refused) return refused;
    const effectiveIds = clearing ? [] : selectedPluginIds.length
      ? [...new Set(selectedPluginIds)] : s.snapshot?.().activePlugins || [];
    const creating = creation.selected(effectiveIds);
    if (creating) {
      const invalid = creation.check(effectiveIds, { ...rawOptions, skills: selectedSkills, pluginInputs }, text);
      if (invalid) return { ...invalid, accepted: false, notSent: true };
      if (s.taskRef || s.taskIds?.length || rawOptions?.taskId || rawOptions?.workflowContinuation ||
          s.usageSourceType === 'automation' || require('./app-mcp-grant.cjs').nativePluginId(s) || _cloudHandoff.guard(s))
        return { ok: false, accepted: false, notSent: true, reason: '请另开普通对话进行创建。' };
      try { rawAttachments = await require('./creation-inputs.cjs').prepare(rawAttachments, effectiveIds[0] === creation.MCP_STUDIO_ID); }
      catch (error) { return { ok: false, accepted: false, notSent: true, reason: error.message }; }
    }
    try {
      if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
      if (_cloudHandoff.guard(s)) {
        if (rawOptions?.workflowContinuation === true) return { ok: false, accepted: false, notSent: true,
          code: 'WORKFLOW_CONTINUATION_NOT_SENT',
          reason: '请重新打开原本机协作，再发送「继续」。' };
        if (recovery) return { ok: false, accepted: false, notSent: true, code: 'HISTORY_PENDING_USER_TAIL_CHANGED',
          reason: '最后一条消息的发送状态已变化，请重新打开会话后确认。' };
        // An existing cloud conversation accepts follow-up text, not task
        // dispatch manifests. Do not drop a confirmed input selection.
        if (confirmedTaskInput) return { ok: false, accepted: false, notSent: true,
          reason: '当前云端会话不能使用已确认的派发材料，请从需求派发入口重新确认' };
        if (assignmentPluginId) return { ok: false, accepted: false, notSent: true,
          reason: '所选插件需要本机会话才能执行' };
        return await _cloudHandoff.send(s, text, rawAttachments, rawOptions || {});
      }
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
    // Scheduled automation is an ordinary one-turn conversation even when the
    // selected personal plugin happens to be a workflow package.  The debug
    // bridge owns an interactive plugin-debug run and would otherwise hijack
    // the automation prompt into the AI execution/workflow path.  Keep that
    // bridge for user initiated plugin conversations only.
    const automationTurn = rawOptions?.source === 'automation';
    const canContinueWorkflow = () => ordinaryWorkflowSend?.(rawOptions);
    if (rawOptions?.workflowContinuation === true || canContinueWorkflow()) {
      try {
        const continued = await pluginDebug.submitContinuation(s, text, rawAttachments, rawOptions || {}, canContinueWorkflow);
        if (continued) {
          const { completion, ...accepted } = continued;
          if (completion) {
            const task = Promise.resolve(completion);
            observe?.(task);
            task.finally(() => { if (s.detached) _scheduleRelease(s); }).catch(() => {});
          }
          return { ...accepted, snapshot: _contextSnapshot(s, _uiWindow.snapshot(s)) };
        }
      } catch (error) {
        return { ok: false, accepted: false, notSent: true, code: 'WORKFLOW_CONTINUATION_NOT_SENT',
          reason: String(error.message || error) };
      }
    }
    const debugBlocked = automationTurn ? '' : pluginDebug.guard(s);
    if (debugBlocked) return { ok: false, accepted: false, notSent: true,
      code: 'WORKFLOW_CONTINUATION_NOT_SENT', reason: debugBlocked };
    let taskTurn = null;
    const taskId = String(rawOptions && rawOptions.taskId || '').trim().slice(0, 120);
    require('../requirement-diagnostics.cjs').record('native.send', {taskId,conversationId:s.sessionId,
      turnId:rawOptions?.submissionId,hasTaskBinding:!!taskId,selectedMode:rawOptions?.taskExecution?.submissionMode,
      runtimeKey:s.adapterId,modelKey:typeof s.model==='string'?s.model:(s.model?.id || s.model?.name),workspaceKey:s.cwd,
      hubKey:currentIdentity?.hub,accountKey:require('../device-auth-request').accountScopeKey(currentIdentity)});
    const followUpTurn = !!(rawOptions && rawOptions.taskExecution && rawOptions.taskExecution.followUp === true);
    if (taskId) {
      try {
        await prepareRequirementPartition(s, currentIdentity);
        taskTurn = await taskInput.prepare(currentIdentity, taskId, s.sessionId,
          String(rawOptions.submissionId || '').slice(0, 120), text, rawOptions.taskExecution,
          { app, handle: s, workRoot: workDir(app), startReceipts, identityOf: async () => {
            const fresh = await (sendIdentityOf || identityOf)(app);
            await require('../conversation/acceptance-session').attach(app, s, { resumed: true }, fresh);
            return fresh;
          } });
        text = taskTurn.displayText ?? taskTurn.text;
        // Stage requirement materials and current attachments together, preserving distinct files even when names match.
        rawAttachments = (taskTurn.attachments || []).concat(Array.isArray(rawAttachments) ? rawAttachments : []);
      } catch (error) {
        // Only an explicitly finished task permits an ordinary follow-up without a receipt.
        // Active receipts, permission failures and network errors must not lose task delivery silently.
        require('../requirement-diagnostics.cjs').record('native.error',{taskId,conversationId:s.sessionId,
          turnId:rawOptions?.submissionId,httpStatus:Number(error.status)||0,errorKey:String(error.message || error)});
        if (!followUpTurn || error.code !== 'TASK_FINISHED' || rawOptions.taskExecution?.executionChoice === 'native') return { ok: false, reason: String(error.message || error) };
        console.warn('[task-input] 续轮收据未挂上，按普通会话发送：' + String((error && error.message) || error));
        taskTurn = null;
      }
    }
    // Review analysis may read requirement context and attachments without creating execution receipts or changing task state.
    // taskTurn supplies context without classifying ordinary analysis as execution.
    // Enable taskLifecycle callbacks only for actual requirement-execution turns.
    const taskLifecycle = Boolean(taskTurn && taskTurn.acceptanceOnly !== true);
    const nativeRework = taskTurn?.executor === 'native' && (s.adapterId || 'pi') === 'pi' &&
      rawOptions?.taskExecution?.reworkSession === true;
    const staged = nativeRework
      ? await require('./task-input-staging.cjs').stage({ app, workRoot: workDir(app), handle: s, ref, files: rawAttachments })
      : await attachments.stage(s.cwd, rawAttachments, { stagingDir: path.join(workDir(app), 'temp', ref, '.soduwork-inputs') });
    if (!nativeRework && staged.files.length) await require('./paired-history-inputs.cjs').remember(app, s.sessionId, ref);
    if (staged.warnings.length && (taskId || !staged.files.length)) {
      if (taskTurn?.afterTurn) await taskTurn.afterTurn('stopped').catch(() => {});
      return { ok: false, reason: staged.warnings[0] };
    }
    /* Renderer may select plugin ids, but it never supplies executable guidance
       or authorization context. The main process resolves every id again when
       the turn actually starts (including queued turns). */
    // Own-app identity comes from the verified native composer, never page text.
    // Renderer plugin objects/ids remain selection keys, not executable guidance.
    const ownAppId = require('./app-mcp-grant.cjs').nativePluginId(s);
    let selectedAppId;
    try {
      selectedAppId = ownAppId ? await require('../app-conversation-connection.cjs').association(app, selectedPluginIds, { identityOf: sendIdentityOf || identityOf }) : '';
      if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
    } catch (error) { return { ok: false, reason: error.message }; }
    const rawPluginSource = [...(ownAppId && !selectedAppId ? [ownAppId] : []), ...(rawPluginObjects.length ? rawPluginObjects : rawPluginIds)];
    const pluginIds = [...new Set(rawPluginSource.map((item) => {
      if (item && typeof item === 'object') return String(item.pluginId || '').trim();
      return String(item || '').trim();
    }).filter(Boolean))].slice(0, 3);
    const interactiveChat = !automationTurn && !appRequest && !taskTurn && !taskId && !s.taskRef && !s.taskIds?.length &&
      !s.requirementBotStart && !ownAppId && !rawOptions?.nativeRelayGuard;
    // The Pi worker cannot inspect the desktop's Cordis registry. Clear only
    // an unavailable implicit selection. Explicit requests must fail closed.
    const clearPluginSelection = clearing || (taskLifecycle && assignmentPluginId === '' && !pluginIds.length) ||
      (interactiveChat && !pluginIds.length && dshPlugins.unavailableSelection(app, effectiveIds));
    const interactiveConnectors = interactiveChat && (guardFirstSend || ordinaryWorkflowSend({ ...rawOptions, skills: [] }));
    // A user-selected plugin can ask follow-up questions. It still needs its
    // own connector grants, independent of the ordinary chat resolver.
    const interactiveQuestions = interactiveConnectors || (interactiveChat && pluginIds.length &&
      ordinaryWorkflowSend({ ...rawOptions, skills: [], plugins: [], pluginIds: [] }));
    const sendOptions = {
      ...(automationTurn ? { source: 'automation' } : {}),
      ...(interactiveConnectors ? { interactiveConnectors: true } : {}),
      ...(interactiveQuestions ? { interactiveQuestions: true } : {}),
      ...(taskTurn?.acceptanceOnly ? { beforeTurn: taskTurn.beforeTurn, afterTurn: taskTurn.afterTurn,
        promptText: taskTurn.text, ...(taskTurn.reportPath ? { acceptanceReportPath: taskTurn.reportPath } : {}) } : {}),
      ...(nativeRework ? { promptText: staged.promptText } : {}),
      ...(taskLifecycle ? { taskId, taskTitle: taskTurn.task.title || '',
        beforeTurn: taskTurn.beforeTurn, afterTurn: taskTurn.afterTurn, beforeRetry: taskTurn.beforeRetry,
        ...(taskTurn.onStarted ? { onStarted: taskTurn.onStarted } : {}), retry: rawOptions.retry === true,
        executor: taskTurn.executor, controlled: taskTurn.controlled,
        ...(typeof taskTurn.modelName === 'string' ? { modelName: taskTurn.modelName } : {}),
        ...(typeof taskTurn.modelProviderId === 'string' ? { modelProviderId: taskTurn.modelProviderId } : {}) } : {}),
      pluginIds,
      pluginInputs,
      ...(clearPluginSelection ? { clearPluginSelection: true } : {}),
      skills: selectedSkills,
      ...(typeof rawOptions?.inputPreparation?.userText === 'string' && rawOptions.inputPreparation.userText.length <= 50000 ? {
        inputPreparation: { userText: rawOptions.inputPreparation.userText,
          fallback: rawOptions.inputPreparation.fallback === true },
      } : {}),
      sentAt: Number.isFinite(rawOptions?.sentAt) && rawOptions.sentAt > 0 ? Math.min(rawOptions.sentAt, Date.now()) : Date.now(),
      projectId: String(taskTurn ? taskTurn.task.projectId || '' : rawOptions && rawOptions.projectId || '').slice(0, 36),
      repoId: String(taskTurn ? taskTurn.task.repoId || '' : rawOptions && rawOptions.repoId || '').slice(0, 36),
      submissionId: String(taskTurn?.acceptanceOnly ? taskTurn.submissionId : rawOptions && rawOptions.submissionId || '')
        .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || (selectedSkills.length || (rawOptions?.skills == null && s.ui?.selectedSkills?.length) ? require('crypto').randomUUID() : ''),
    };
    if (typeof authorizeAI === 'function') {
      // Resolve ownership for each captured turn, not the session's current
      // model: queued turns can alternate between local and managed services.
      // Native runtimes retain each call's signed funding receipt so local and
      // Hub-owned models follow the same admission policy at turn boundaries.
      const agent = s.adapterId || 'pi';
      const modelMode = require('../agent-runtime/runtime-catalog').runtime(agent)?.modelMode;
      sendOptions.beforeTurn = require('../conversation/quota-admission.cjs').beforeTurn(
        authorizeAI, currentIdentity, sendOptions.beforeTurn, { agent, modelMode, controlled: Boolean(sendOptions.controlled),
          localModel: name => require('../local-model-store.cjs').resolve(name) });
    }
    const localContinuation = require('../conversation/device-local-continuation.cjs');
    if (localContinuation.tokenOf(s)) {
      const previous = sendOptions.beforeTurn;
      sendOptions.beforeTurn = async (...args) => {
        const fresh = await (sendIdentityOf || identityOf)(app);
        if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
        localContinuation.guard(s, fresh, rawOptions);
        const result = await previous?.(...args);
        if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
        localContinuation.guard(s, fresh, rawOptions);
        return result;
      };
    }
    if (s.workspaceBinding) {
      const previous = sendOptions.beforeTurn;
      sendOptions.beforeTurn = async (...args) => {
        require('./resume-cwd').check(s.workspaceBinding, s.cwd);
        const result = await previous?.(...args);
        require('./resume-cwd').check(s.workspaceBinding, s.cwd);
        return result;
      };
    }
    let workflowTurn;
    try {
      if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
      await require('./app-mcp-grant.cjs').guardSend(s, sendOptions);
      if (!clearPluginSelection && (creating || creation.selected(sendOptions.pluginIds)) &&
          sendOptions.pluginIds[0] !== effectiveIds[0])
        throw Error('创建助手已变化，请确认后重新发送。');
      if (session.get(ref) !== s) throw Error('账号已切换，请重新打开会话');
    }
    catch (error) { return { ok: false, reason: error.message }; }
    try {
      if (typeof rawOptions?.nativeRelayGuard === 'function') await rawOptions.nativeRelayGuard();
      if (guardFirstSend) await guardFirstSend();
      if (recovery) await recovery();
      workflowTurn = automationTurn || s.requirementBotStart ? null :
        await pluginDebug.submitConversation?.(s, text, staged.files, sendOptions, rawPluginObjects, guardFirstSend?.beforeDispatch);
    }
    catch (error) {
      if (taskTurn) await taskTurn.afterTurn('stopped').catch(() => {});
      if (['HISTORY_PENDING_USER_TAIL_CHANGED', 'HISTORY_RECOVERY_DESKTOP_ONLY', 'HISTORY_UNRESOLVED_TOOLS', 'RUNNER_HISTORY_BUSY'].includes(error.code)) return { ok: false, accepted: false, notSent: true,
        code: error.code, reason: error.message };
      return { ok: false, reason: String(error.message || error) };
    }
    if (session.get(ref) !== s) {
      if (taskTurn?.afterTurn) await taskTurn.afterTurn('stopped').catch(() => {});
      return { ok: false, reason: '账号已切换，请重新打开会话' };
    }
    if (!workflowTurn && typeof rawOptions?.nativeRelayGuard === 'function') {
      try { await rawOptions.nativeRelayGuard(); }
      catch (error) { return { ok: false, accepted: false, reason: String(error.message || error) }; }
    }
    if (!workflowTurn && !creating && rawOptions?.skills == null && s.ui?.selectedSkills?.length) {
      const active = (s.ui.skills || []).filter(row => s.ui.selectedSkills.includes(row.name));
      require('./skill-failure-context.cjs').prepared(s, sendOptions.submissionId, active);
    }
    const titleRequest = !workflowTurn && !taskId && !automationTurn && !appRequest && !rawOptions?.nativeRelayGuard
      ? firstTurnTitle.prepare(s, text) : null;
    if (guardFirstSend && !workflowTurn) { await guardFirstSend(); guardFirstSend.beforeDispatch(); }
    if (!workflowTurn && s.measureDispatch)
      sendOptions.observeDispatch = s.measureDispatch(sendOptions.submissionId, rawOptions?.requestedAt);
    appRequest?.assertActive();
    const submitted = workflowTurn || (typeof s.submit === 'function'
      ? await s.submit(text, staged.files, sendOptions)
      : { accepted: true, queued: false, completion: s.send(text, staged.files, sendOptions) });
    if (!submitted.accepted) {
      if (taskTurn?.afterTurn) await taskTurn.afterTurn('stopped').catch(() => {});
      return { ...(!submitted.result?.uncertain && guardFirstSend ? { notSent: true } : {}),
        ...(submitted.result || { ok: false, reason: '这条消息没有被接收' }) };
    }
    if (taskTurn?.acceptanceOnly && s.acceptanceSession?.acceptanceArtifactId)
      require('../conversation/acceptance-session').trackReview(app, s, currentIdentity, sendOptions.submissionId, submitted.completion);
    // Switchable handles keep assignments in a proxy overlay, including clears.
    if (s.requirementBotStart) s.requirementBotStart = null;
    if (!submitted.queued) void firstTurnTitle.accepted(s, titleRequest, submitted.completion);
    if (!workflowTurn && !taskId && !automationTurn && !appRequest && !rawOptions?.nativeRelayGuard &&
        !pluginIds.length && !effectiveIds.length && !staged.files.length && !sendOptions.controlled &&
        !sendOptions.internal && !sendOptions.goalMode && !s.taskRef && !s.taskIds?.length &&
        !selectedSkills.length && (Array.isArray(rawOptions?.skills) || !s.ui?.selectedSkills?.length)) {
      try { _sharedHistory?.localForks?.accepted(currentIdentity, s.sessionId, text, submitted.completion, sendOptions.submissionId); }
      catch { /* The accepted turn always takes precedence over learning. */ }
    }
    if (observe) observe(Promise.resolve(submitted.completion));
    Promise.resolve(submitted.completion).then((r) => {
      if (!r || !r.ok) _publish(BrowserWindow, s, {
        kind: 'error', reason: r && r.reason,
        failureKind: r && r.failureKind, retrySafe: Boolean(r && r.retrySafe),
        submissionId: sendOptions.submissionId,
        taskId: sendOptions.taskId || '',
      }, _uiWindow.snapshot(s));
      else _publish(BrowserWindow, s, {
        kind: r.cancelled ? 'turn-queue-cancelled' : 'settled',
        submissionId: sendOptions.submissionId,
        taskId: sendOptions.taskId || '',
      }, _uiWindow.snapshot(s));
      if (s.detached) _scheduleRelease(s);
    }).catch((error) => {
      _publish(BrowserWindow, s, {
        kind: 'error', reason: String((error && error.message) || error),
        submissionId: sendOptions.submissionId,
      }, _uiWindow.snapshot(s));
    });
    return { ok: true, accepted: true, ...(workflowTurn ? { workflowRun: workflowTurn.workflowRun } : {}), queued: Boolean(submitted.queued),
      queueId: submitted.queueId || '', position: Number(submitted.position || 0), snapshot: _contextSnapshot(s, _uiWindow.snapshot(s)),
      inputAttachments: staged.files,
      attachmentWarnings: staged.warnings };
  }
  ipcMain.handle('pi-session-send', (event, ref, text, files, options) => {
    if (options && Object.hasOwn(options, 'appRequestId')) {
      const request = require('../work-preview').appRequestContext(event, options.appRequestId);
      const input = require('../app-conversation-runtime.cjs').sendInput(request, session.get(ref));
      return sendConversation(ref, input.text, [], input.options, undefined, request, undefined, event);
    }
    return sendConversation(ref, text, files, options, undefined, null, undefined, event);
  });

  ipcMain.handle('pi-session-review-failed', (event, attempt) => {
    try {
      if (!require('../access-control/preferences').isTrusted(event)) return false;
      const owner = require('../conversation/requirement-context').cachedIdentity(app);
      return !!owner && require('../conversation/acceptance-session').reviewFailed(app, owner, attempt);
    } catch { return false; }
  });
  ipcMain.handle('pi-session-queue-cancel', (event, ref, queueId) => {
    const s = session.get(ref);
    if (!s) return { ok: false, reason: '这条对话已经不在了（可能已关闭）' };
    if (_cloudHandoff.guard(s)) return { ok: false, reason: '请先处理云端交接，再操作本地队列' };
    if (typeof s.cancelQueued !== 'function') return { ok: false, reason: '当前版本还不能取消排队消息' };
    return s.cancelQueued(queueId);
  });

  ipcMain.handle('pi-session-queue-update', (event, ref, id, action, value) => {
    const s = session.get(ref);
    if (!s || typeof s.updateQueue !== 'function') return { ok: false, reason: '会话暂不可用' };
    if (_cloudHandoff.guard(s)) return { ok: false, reason: '请先处理云端交接，再操作本地队列' };
    if (!['resume', 'edit', 'up', 'down', 'before', 'retry-model', 'send-now'].includes(action)) return { ok: false, reason: '不支持的队列操作' };
    const input = String(value || '').slice(0, 50000);
    if (action === 'edit') {
      // Edits retain the original turn's capabilities. Only its attached
      // desktop may replace the text, subject to the same input checks.
      if (!require('../access-control/preferences').isTrusted(event) || s.detached || s.attachedWindow?.webContents !== event.sender)
        return { ok: false, reason: '请在当前会话所属的工作台窗口编辑排队消息。' };
      const creation = require('./creation-turn.cjs');
      if (creation.containsTemplate(input)) return { ok: false, reason: creation.templateWarning };
      const refused = creation.rejectPrivateInput(input);
      if (refused) return refused;
    }
    return s.updateQueue(String(id || ''), action, input);
  });

  require('./runtime-selection-ipc').install({ app, ipcMain, session, BrowserWindow, confirmFullAccess,
    identityOf: sendIdentityOf || identityOf, memories, cloud: _cloudHandoff,
    publish: (handle, event, snap) => _publish(BrowserWindow, handle, event, snap) });
  ipcMain.handle('pi-session-snapshot', (event, ref, options) => {
    const s = readableView(event, ref);
    if (!s) return { ok: false, reason: '\u4f1a\u8bdd\u4e0d\u5728\u4e86' };
    const win = BrowserWindow.fromWebContents(event.sender);
    const pageRequested = require('./snapshot-window').requestedEnd(options) !== null;
    const ownsPage = () => win && !win.isDestroyed() && !s.detached && s.attachedWindow === win &&
      (!event.senderFrame || event.senderFrame === event.sender.mainFrame);
    if (pageRequested && !ownsPage()) return { ok: false, reason: '会话已变化，请重新打开' };
    if (s.localReplica) {
      const historyAccess = require('../conversation/history-access');
      const captured = historyAccess.actor(app);
      const assertReadable = s.historyPreview === true && win && s.attachedWindow === win &&
        require('../access-control/preferences').isTrusted(event)
        ? historyAccess.assertDeviceReadable : historyAccess.assertReadable;
      assertReadable(app, s.sessionId, captured, s.historyRow());
      return Promise.resolve(s.loadHistory?.(options || {})).then(page => {
        const current = historyAccess.actor(app);
        if (guestHistory.has(s)) historyAccess.assertLocalCurrent(app, captured, s.historyRow(), current.identity);
        else historyAccess.assertCurrent(app, captured, current.identity);
        if (readableView(event, ref) !== s || (pageRequested && !ownsPage())) throw Error('账号或会话已变化，请重新打开');
        assertReadable(app, s.sessionId, current, s.historyRow());
        return { ok: true, snapshot: _contextSnapshot(s, page || s.snapshot()) };
      });
    }
    if (pageRequested && s.readHistoryPage) {
      const historyAccess = require('../conversation/history-access');
      const captured = historyAccess.actor(app);
      return Promise.resolve(s.readHistoryPage(options)).then(page => {
        historyAccess.assertCurrent(app, captured, historyAccess.actor(app).identity);
        if (session.get(ref) !== s || !ownsPage()) throw Error('会话已变化，请重新打开');
        const snapshot = _contextSnapshot(s, page);
        return { ok: true, snapshot: _cloudHandoff ? _cloudHandoff.view(s, snapshot) : snapshot };
      });
    }
    const attached = _uiWindow.request(s, win, options);
    const raw = attached ? _uiWindow.snapshot(s) :
      (typeof s.uiSnapshot === 'function' ? s.uiSnapshot(options || {}) : s.snapshot());
    const snapshot = _contextSnapshot(s, raw);
    return { ok: true, snapshot: _cloudHandoff ? _cloudHandoff.view(s, snapshot) : snapshot };
  });
  const cancelSession = async (ref) => {
    const s = session.get(ref);
    if (!s) return { ok: false, accepted: false, reason: '这条对话已经不在了（可能已关闭）' };
    if (_cloudHandoff.guard(s)) return { ok: false, accepted: false, reason: '请先处理云端交接，再操作本地队列' };
    try {
      const result = await Promise.resolve(s.cancel({ userInitiated: true }));
      const snapshot = typeof s.uiSnapshot === 'function' ? s.uiSnapshot() : s.snapshot();
      return { ...(result || { ok: true, accepted: true }),
        snapshot: _contextSnapshot(s, snapshot) };
    } catch (error) {
      return { ok: false, accepted: false, reason: String(error && error.message || error) };
    }
  };
  // New renderer path: await a receipt so the UI can lock the stop control
  // after the first click. Keep the legacy one-way channel for older windows
  // and test fixtures that still use ipcRenderer.send().
  ipcMain.handle('pi-session-cancel-request', (_event, ref) => cancelSession(ref));
  ipcMain.on('pi-session-cancel', (event, ref) => { const s = session.get(ref); if (s) s.cancel({ userInitiated: true }); });
  require('./artifact-ipc').install({ app, ipcMain, BrowserWindow, session, workDir,
    resolveSession: handle => _cloudHandoff.artifactSession(handle) });
  require('../conversation/local-delivery-action').install({ app, ipcMain, session, shell,
    isRemote: handle => Boolean(_cloudHandoff.guard(handle)),
    resolveSession: handle => _cloudHandoff.artifactSession(handle) });

  ipcMain.handle('pi-session-answer-ui', require('../access-control/ipc').answerHandler(session));
  ipcMain.handle('pi-session-remember-connector', require('../conversation-connectors.cjs').rememberHandler({
    app, session, identityOf: sendIdentityOf || identityOf,
  }));
  ipcMain.handle('pi-session-grants', require('../access-control/ipc').grantsHandler(session));
  ipcMain.handle('pi-session-set-access-mode', require('../access-control/ipc').changeHandler({ session, BrowserWindow, confirmFullAccess }));
  const goalAction = require('./goal-actions').create({
    session, publish: (s, touched, snapshot) => _publish(BrowserWindow, s, touched, snapshot),
    scheduleRelease: _scheduleRelease,
  });
  ipcMain.handle('pi-session-goal-action', (event, ref, action) => {
    const handle = session.get(ref);
    if (handle && _cloudHandoff.guard(handle)) return { ok: false, reason: '这条会话已交给云端，请在当前会话查看云端进展' };
    return goalAction(event, ref, action);
  });

  ipcMain.on('pi-session-close', (event, ref) => {
    const s = session.get(ref);
    if (!s) return;
    _companionActivity?.close(s);
    _publicationQueue.cancel(ref);
    _clearRelease(ref);
    _streamTransport.cancel(ref);
    artifactRuntime.closeRef(ref);
    if (s) { _unwatchOwner(s); s.close(); }
  });

  /*
   * Navigation releases foreground ownership without stopping execution. Retain completed
   * sessions briefly for reconnection; only Stop or explicit close terminates them.
   */
  ipcMain.handle('pi-session-release', (event, ref) => {
    const s = readableView(event, ref, true);
    if (s && guestHistory.has(s)) {
      _discardRenderer(s);
      guestHistory.delete(s);
      return Promise.resolve(s.close()).then(() => ({ ok: true, kept: false }));
    }
    if (!s) return { ok: true, kept: false };
    if (event.senderFrame === event.sender?.mainFrame && s.attachedWindow?.webContents === event.sender) _detach(s);
    return { ok: true, kept: true, active: _isActive(s), sessionId: s.sessionId };
  });

  let accountingQuitReady = false;
  const contentMigration = require('../conversation/content-migration.cjs').create({
    app, identityOf: sendIdentityOf || identityOf, includeAccountHistory: false });
  contentMigration.start();
  let persistenceClose = null;
  const disposePersistence = () => {
    if (!persistenceClose) persistenceClose = Promise.allSettled([
      contentMigration.close(), _accountSync.close(), _sharedHistory?.close(), _usage?.persist?.(), _localUsage?.close(), localForks.close(),
    ]).then(results => {
      if (results.some(result => result.status === 'rejected'))
        console.warn('[conversation] Pending local data could not be saved before exit');
    });
    return persistenceClose;
  };
  app.on('before-quit', event => {
    const persisted = disposePersistence();
    void _cloudHandoff?.synchronization.close();
    _publicationQueue.clear();
    _streamTransport.clear();
    _companionActivity?.dispose();
    _companionActivity = null;
    _releaseTimers.forEach(({ timer }) => clearTimeout(timer));
    _releaseTimers.clear();
    session.list().forEach(_unwatchOwner);
    artifactRuntime.closeAll();
    startReceipts.dispose();
    try { session.closeAll(); } catch (e) { /* Do not throw during shutdown cleanup. */ }
    // Disk writes run asynchronously during conversations. Complete their
    // durability boundary before Electron tears down the main process.
    if (!accountingQuitReady && event?.preventDefault) {
      event.preventDefault();
      persisted.finally(() => { accountingQuitReady = true; app.quit(); });
    }
    return persisted;
  });
  return {
    dispose: disposePersistence,
    deviceHistory: _sharedHistory,
    setDeviceTransfer(controller) { session.setDeviceTransfer(controller); },
    history: require('./local-history-remote.cjs').create({ app, session, history: _sharedHistory, workDir,
      accountHistory: _accountSync,
      identityOf: sendIdentityOf || identityOf,
      action: historyActions.localAction }),
    open: (options, identity) => openConversation(null, options, identity),
    ...require('../access-control/automation-access').service(app, openConversation),
    async send(ref, text, files, options) {
      let completion;
      const result = await sendConversation(ref, text, files, options, value => { completion = value; });
      return { ...result, completion };
    },
    find: id => session.findBySessionId(id),
  };
}
module.exports = { install, _skillDirs, _defaultCwd };
