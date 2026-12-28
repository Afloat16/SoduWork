(function (global) {
  'use strict';
  // Compatibility contract: taskRef: id, taskTitle: title; ChatChrome.resume(_collaborationTask.title)
  const context = {
    get _openingTask() { return _openingTask; }, set _openingTask(value) { _openingTask = value; },
    get _openingEpoch() { return _openingEpoch; }, set _openingEpoch(value) { _openingEpoch = value; },
    get _busy() { return _busy; }, set _busy(value) { _busy = value; },
    get _isEmptyStalledSnapshot() { return _isEmptyStalledSnapshot; },
    get _choices() { return _choices; },
    get _rememberConversationSnapshot() { return _rememberConversationSnapshot; },
    get _wd() { return _wd; }, set _wd(value) { _wd = value; },
    get _sessionCaps() { return _sessionCaps; }, set _sessionCaps(value) { _sessionCaps = value; },
    get _sessionInputs() { return _sessionInputs; }, set _sessionInputs(value) { _sessionInputs = value; },
    get _selectCollabTask() { return _selectCollabTask; },
    get _restoreCollaboration() { return _restoreCollaboration; },
    get _off() { return _off; }, set _off(value) { _off = value; },
    get _pullOuts() { return _pullOuts; },
    get OPEN_TIMEOUT_MS() { return OPEN_TIMEOUT_MS; },
    get _lastStatus() { return _lastStatus; }, set _lastStatus(value) { _lastStatus = value; },
    get _maybeProposal() { return _maybeProposal; },
    get _collabStatus() { return _collabStatus; },
    get _collabTerminal() { return _collabTerminal; },
    get _retainFailedConversationDraft() { return _retainFailedConversationDraft; },
    get _hasConversationDraft() { return _hasConversationDraft; },
    get _composerRework() { return _composerRework; },
    get _discardComposerRework() { return _discardComposerRework; },
    get _restoreConversationDraft() { return _restoreConversationDraft; },
    get _draftKeyForCurrentSession() { return _draftKeyForCurrentSession; },
    get _draftOwnerScope() { return _draftOwnerScope; },
    get _setComposerRework() { return _setComposerRework; },
    get _offerReworkDraft() { return _offerReworkDraft; },
    get _pluginResolveBusy() { return _pluginResolveBusy; }, set _pluginResolveBusy(value) { _pluginResolveBusy = value; },
    get _pluginResolveSeq() { return _pluginResolveSeq; }, set _pluginResolveSeq(value) { _pluginResolveSeq = value; },
    get _submitTail() { return _submitTail; }, set _submitTail(value) { _submitTail = value; },
    get _clearConversationDraft() { return _clearConversationDraft; },
    get _moveConversationDraft() { return _moveConversationDraft; },
    get _startTaskCommand() { return _startTaskCommand; },
    get _openWorkAction() { return _openWorkAction; },
    get _workCards() { return _workCards; },
    get _chatDraftBridge() { return _chatDraftBridge; },
    get _workConversationContext() { return _workConversationContext; },
    get _localQueueSeq() { return _localQueueSeq; }, set _localQueueSeq(value) { _localQueueSeq = value; },
    get _submissionSeq() { return _submissionSeq; }, set _submissionSeq(value) { _submissionSeq = value; },
    get _rememberSubmission() { return _rememberSubmission; },
    get _restoreFailedDraft() { return _restoreFailedDraft; },
    get _ensureHlCss() { return _ensureHlCss; },
    get _ensureCollabView() { return _ensureCollabView; },
    get _conversationDraftText() { return _conversationDraftText; },
    get _skillLoadSeq() { return _skillLoadSeq; }, set _skillLoadSeq(value) { _skillLoadSeq = value; },
    get _updateQueueOrder() { return _updateQueueOrder; },
    get _paintBar() { return _paintBar; },
    get _rememberConversationDraft() { return _rememberConversationDraft; },
    get _withConversationDraftRestore() { return _withConversationDraftRestore; },
    get _openPluginDebug() { return _openPluginDebug; },
    get _mateMention() { return _mateMention; }, set _mateMention(value) { _mateMention = value; },
    get _cancel() { return _cancel; },
    get _stopState() { return _stopState; },
    get _sendState() { return _sendPreflight?.followUp?.state() || _sendState; },
    get _paintActionState() { return _paintActionState; },
    get _sendPreflight() { return _sendPreflight; }, set _sendPreflight(value) { _sendPreflight = value; },
    get _beginSendState() { return _beginSendState; },
    get _finishSendState() { return _finishSendState; },
    get _mode() { return _mode; }, set _mode(value) { _mode = value; },
    get _cancelQueued() { return _cancelQueued; },
    get _proposalAction() { return _proposalAction; },
    get _sendCore() { return _sendCore; },
    get rich() { return rich; },
    get _alignEarlier() { return _readingPosition?.alignEarlier; },
    get _openEarlierPage() { return _readingPosition?.openEarlier; },
    get _rememberExpandedPage() { return _readingPosition?.rememberExpandedPage; },
    get _bindHistoryReading() { return _readingPosition?.bind; },
    get _earliestLiveIndex() { return _readingPosition?.earliestLiveIndex(); },
    get _toolHtml() { return _toolHtml; },
    get _historyMessageHtml() { return _historyMessageHtml; },
    get _commandTimeline() { return _commandTimeline; },
    get _historyReviewCards() { return _historyReviewCards; },
    get _messageFooter() { return _messageFooter; },
    get _finalReplyIndexes() { return _finalReplyIndexes; },
    get _restoreRetryDraft() { return _restoreRetryDraft; },
    get _draftKey() { return _draftKey; }, set _draftKey(value) { _draftKey = value; },
    get _draftScopeEpoch() { return _draftScopeEpoch; }, set _draftScopeEpoch(value) { _draftScopeEpoch = value; },
    get _conversationDrafts() { return _conversationDrafts; },
    get _failedConversationDrafts() { return _failedConversationDrafts; },
    get _submissionDrafts() { return _submissionDrafts; },
    get _draftStorageLoaded() { return _draftStorageLoaded; }, set _draftStorageLoaded(value) { _draftStorageLoaded = value; },
    get _pluginMention() { return _pluginMention; }, set _pluginMention(value) { _pluginMention = value; },
    get _skillPicker() { return _skillPicker; }, set _skillPicker(value) { _skillPicker = value; },
    get _draftStorageKey() { return _draftStorageKey; },
    get _draftStorageTimer() { return _draftStorageTimer; }, set _draftStorageTimer(value) { _draftStorageTimer = value; },
    get _runtimeBusy() { return _runtimeBusy; },
    get _fail() { return _fail; },
    get _activeCollabTaskId() { return _activeCollabTaskId; }, set _activeCollabTaskId(value) { _activeCollabTaskId = value; },
    get _associateDraftLibrarySources() { return _associateDraftLibrarySources; },
    get _api() { return _api; },
    get _bindCollaborationTask() { return _bindCollaborationTask; },
    get _boundFromServer() { return _boundFromServer; }, set _boundFromServer(value) { _boundFromServer = value; },
    get _collabAction() { return _collabAction; },
    get _collabEntries() { return _collabEntries; },
    get _collabEntryStatus() { return _collabEntryStatus; },
    get _collaborationTask() { return _collaborationTask; }, set _collaborationTask(value) { _collaborationTask = value; },
    get _collaborationTaskId() { return _collaborationTaskId; }, set _collaborationTaskId(value) { _collaborationTaskId = value; },
    get _collaborationTrace() { return _collaborationTrace; }, set _collaborationTrace(value) { _collaborationTrace = value; },
    get _collabPicker() { return _collabPicker; }, set _collabPicker(value) { _collabPicker = value; },
    get _collabPollTimer() { return _collabPollTimer; }, set _collabPollTimer(value) { _collabPollTimer = value; },
    get _collabStarts() { return _collabStarts; },
    get _collabState() { return _collabState; },
    get _collabTasks() { return _collabTasks; },
    get _collabView() { return _collabView; }, set _collabView(value) { _collabView = value; },
    get _composerControls() { return _composerControls; }, set _composerControls(value) { _composerControls = value; },
    get _dismissProposal() { return _dismissProposal; },
    get _ensure() { return _ensure; },
    get _retryOpenChat() { return _retryOpenChat; },
    get enter() { return enter; },
    get _goalAction() { return _goalAction; },
    get _goalActionPending() { return _goalActionPending; }, set _goalActionPending(value) { _goalActionPending = value; },
    get _hotToolBodies() { return _hotToolBodies; }, set _hotToolBodies(value) { _hotToolBodies = value; },
    get _lastProposal() { return _lastProposal; }, set _lastProposal(value) { _lastProposal = value; },
    get _loadCollabTask() { return _loadCollabTask; },
    get _localQueue() { return _localQueue; }, set _localQueue(value) { _localQueue = value; },
    get _messageAttachments() { return _messageAttachments; }, set _messageAttachments(value) { _messageAttachments = value; },
    get _messageWindowSize() { return _messageWindowSize; }, set _messageWindowSize(value) { _messageWindowSize = value; },
    get _model() { return _model; }, set _model(value) { _model = value; },
    get _mount() { return _mount; },
    get _answerUi() { return _answerUi; },
    get _openTaskPicker() { return _openTaskPicker; },
    get _openThink() { return _openThink; },
    get _closedThink() { return _closedThink; },
    get _turnMetricsHtml() { return (busy, savedRecoveryEnded) => _chatStatus?.metricsHtml(busy, savedRecoveryEnded) || ""; },
    get _refreshTurnMetrics() { return () => _chatStatus?.refreshThinkingUi(); },
    get _openTool() { return _openTool; },
    get _openToolGroup() { return _openToolGroup; },
    get _outs() { return _outs; }, set _outs(value) { _outs = value; },
    get _replyFiles() { return _replyFiles; },
    get _outAt() { return _outAt; },
    get _pendingSentAt() { return _pendingSentAt; }, set _pendingSentAt(value) { _pendingSentAt = value; },
    get _pendingBaseline() { return _pendingBaseline; }, set _pendingBaseline(value) { _pendingBaseline = value; },
    get _pending() { return _pending; }, set _pending(value) { _pending = value; },
    get _pendingLibraryIds() { return _pendingLibraryIds; }, set _pendingLibraryIds(value) { _pendingLibraryIds = value; },
    get _pendingAttachmentNames() { return _pendingAttachmentNames; }, set _pendingAttachmentNames(value) { _pendingAttachmentNames = value; },
    get _pendingPlugins() { return _pendingPlugins; }, set _pendingPlugins(value) { _pendingPlugins = value; },
    get _pendingProposal() { return _pendingProposal; }, set _pendingProposal(value) { _pendingProposal = value; },
    get _proposalMuted() { return _proposalMuted; }, set _proposalMuted(value) { _proposalMuted = value; },
    get _queueAction() { return _queueAction; },
    get _queueEdit() { return _queueEdit; }, set _queueEdit(value) { _queueEdit = value; },
    get _queueHistoryOpen() { return _queueHistoryOpen; }, set _queueHistoryOpen(value) { _queueHistoryOpen = value; },
    get _acceptanceHistoryAutoExpanded() { return _acceptanceHistoryAutoExpanded; }, set _acceptanceHistoryAutoExpanded(value) { _acceptanceHistoryAutoExpanded = value; },
    get _ref() { return _ref; }, set _ref(value) { _ref = value; },
    get _removeGoal() { return _removeGoal; },
    get _render() { return _render; },
    get _scheduleRender() { return _scheduleRender; },
    get _renderQueue() { return _renderQueue; },
    get _renderTaskStartPrompt() { return _renderTaskStartPrompt; },
    get _retryDraft() { return _retryDraft; }, set _retryDraft(value) { _retryDraft = value; },
    get _pluginAuthorization() { return _pluginAuthorization; }, set _pluginAuthorization(value) { _pluginAuthorization = value; },
    get _openPluginAuthRecovery() { return _openPluginAuthRecovery; },
    get _send() { return _send; },
    get _openHistoryDraft() { return _openHistoryDraft; },
    get _retryRemoteWorkflow() { return _retryRemoteWorkflow; },
    get _sessionId() { return _sessionId; }, set _sessionId(value) { _sessionId = value; },
    get _sessionOpenedAt() { return _sessionOpenedAt; }, set _sessionOpenedAt(value) { _sessionOpenedAt = value; },
    get _sessionOptions() { return _sessionOptions; }, set _sessionOptions(value) { _sessionOptions = value; },
    get _setCollabEntryStatus() { return _setCollabEntryStatus; },
    get _snap() { return _snap; }, set _snap(value) { _snap = value; },
    get _startTask() { return _startTask; },
    get _syncSlowStatusTicker() { return _syncSlowStatusTicker; },
    get _syncThinkingClock() { return _syncThinkingClock; },
    get _taskAttachments() { return _taskAttachments; }, set _taskAttachments(value) { _taskAttachments = value; },
    get _taskOpenError() { return _taskOpenError; }, set _taskOpenError(value) { _taskOpenError = value; },
    get _taskOpenPending() { return _taskOpenPending; }, set _taskOpenPending(value) { _taskOpenPending = value; },
    get _taskOpenSeq() { return _taskOpenSeq; }, set _taskOpenSeq(value) { _taskOpenSeq = value; },
    get _taskSession() { return _taskSession; }, set _taskSession(value) { _taskSession = value; },
    get _taskStartPrompt() { return _taskStartPrompt; }, set _taskStartPrompt(value) { _taskStartPrompt = value; },
    get _thinkingStatusHtml() { return _thinkingStatusHtml; },
    get _viewEpoch() { return _viewEpoch; }, set _viewEpoch(value) { _viewEpoch = value; },
    get _workModel() { return _workModel; },
    get esc() { return esc; },
    get refreshHistory() { return refreshHistory; },
    get reset() { return reset; },
    get sessionInfo() { return sessionInfo; },
  };
  const _readingPosition = global.ChatReadingPosition?.create(context);
  const _workCards = global.ChatWorkCards?.create(context);
  const {
    _dismissHistoryWait, _ensure, _retryOpenChat, _openHistoryDraft, _retryRemoteWorkflow, _send,
    _sendCore, _paintOpening,
  } = global.ChatSessionController.create(context);
  const { _mount } = global.ChatComposerBindings.create(context);
  const {
    _offerReworkDraft, _collabState, _ensureCollabView, _collabAction, _openTaskPicker,
    _selectCollabTask, _loadCollabTask, _clearFinishedAcceptanceContext, _isEmptyStalledSnapshot,
    _collabTerminal, _collabStatus, _collabEntryStatus, _collabEntries, _setCollabEntryStatus,
    _bindCollaborationTask, _restoreCollaboration, _openTask, _renderTaskStartPrompt, _startTask,
    _startTaskCommand, enqueueTask,
  } = global.ChatTaskController.create(context);
  const {
    reset: _resetMessageRenderer, _historyMessageHtml, _historyReviewCards, _commandTimeline,
    _messageFooter, _finalReplyIndexes, rich, _ensureHlCss, _toolHtml, _render, _tokenText,
  } = global.ChatMessageRenderer.create(context);
  const { _renderQueue, _queueAction, _updateQueueOrder, _cancelQueued } = global.ChatSendQueue.create(context);
  const {
    _chatDraftBridge, _workModel, _workConversationContext, _openPluginDebug, _openWorkAction,
    _maybeProposal, _dismissProposal, _proposalAction,
  } = global.ChatWorkIntent.create(context);
  const { firstSendEditState, restoreFirstSendForEdit, _hasConversationDraft, _composerRework, _setComposerRework, _discardComposerRework, _withConversationDraftRestore, _draftKeyForCurrentSession, _draftOwnerScope, _clearConversationDraftScope, _flushConversationDrafts, _rememberConversationText, _rememberConversationDraft, _conversationDraftText, _conversationDraftSkills, _clearConversationDraft, _moveConversationDraft, _restoreConversationDraft, _retainFailedConversationDraft, _restoreRetainedConversationFailure, _restoreRetryDraft, _openPluginAuthRecovery, _restoreFailedDraft } = global.ChatDraftRecovery.create(context);
  let _ref = '';            // Current conversation reference.
  let _sessionId = '';      // Persistent Pi session ID for resuming the same live session.
  let _off = null;          // Event unsubscribe function.
  let _snap = null;         // Latest snapshot.
  let _renderFrame = 0;
  let _busy = false;        // Session initialization is in progress.
  let _goalActionPending = '';
  let _viewEpoch = 0;         // Invalidate pending open operations when switching conversations.
  let _entryRequest = 0;      // An app redirect keeps the live view but supersedes older navigation preflights.
  let _pendingDeviceEntry = null;
  let _openingEpoch = -1;
  let _openingTask = null;
  // Slow archives offer recovery actions; new chat and first-send opens retain their deadline.
  const OPEN_TIMEOUT_MS = 30000;
  let _submitTail = Promise.resolve();
  let _model = null;
  let _composerControls = null;
  const _choices = global.ChatSessionChoices?.create(context);
  let _sessionOptions = {};  // Session capabilities are fixed; model and permission changes apply only to later turns.
  let _pending = '';
  let _pendingSentAt = 0;
  let _pendingBaseline = null;
  let _lastStatus = '';     // Previous frame state used to detect run completion.
  let _stopState = 'idle';  // idle | requested | timeout; scoped to the active turn.
  let _sendState = 'idle';  // idle | sending; scoped to the current submission.
  let _sendStateToken = 0;
  let _sendPreflight = null;
  let _stopTimer = null;
  let _stopRequestToken = 0;
  let _stopReceiptAcknowledged = false;
  let _messageAttachments = null;
  let _messageWindowSize = 80;
  let _pluginMention = null;
  let _mateMention = null;
  let _skillPicker = null;
  let _skillLoadSeq = 0;
  let _pendingPlugins = [];
  let _pluginResolveBusy = false;
  let _pluginResolveSeq = 0;
  let _submissionSeq = 0;
  const _submissionDrafts = new Map();
  const _conversationDrafts = new Map();
  const _failedConversationDrafts = new Map();
  /* Keep the last rendered transcript for a short-lived navigation cache.
     Switching between a local handle and a cloud projection should never
     blank the chat while the main process re-attaches the selected handle.
     This is renderer-only state; the native snapshot remains authoritative
     and replaces it as soon as open() completes. */
  const _conversationSnapshots = new Map();
  const MAX_CONVERSATION_SNAPSHOTS = 12;
  const NAVIGATION_BUDGET = 6 * 1024 * 1024;

  // Estimate IPC payloads without allocating a serialized copy. Bound the walk
  // as well as string storage so a very deep or wide tool result cannot stall a switch.
  function _navigationCost(snapshot) {
    let bytes = 0, nodes = 0;
    function visit(value, depth) {
      if (++nodes > 8192 || depth > 24) return false;
      bytes += 24;
      if (typeof value === 'string') bytes += value.length * 2;
      if (bytes > NAVIGATION_BUDGET) return false;
      if (!value || typeof value !== 'object') return true;
      if (ArrayBuffer.isView(value)) bytes += value.buffer.byteLength;
      else if (value instanceof ArrayBuffer) bytes += value.byteLength;
      else if (Array.isArray(value)) {
        if (value.length > 8192 - nodes) return false;
        for (const item of value) if (!visit(item, depth + 1)) return false;
      } else {
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          bytes += 16 + key.length * 2;
          if (!visit(value[key], depth + 1)) return false;
        }
      }
      return bytes <= NAVIGATION_BUDGET;
    }
    return visit(snapshot, 0) ? bytes : Infinity;
  }

  function _navigationBadge(snapshot, owner, providerId, preview) {
    const selection = snapshot.modelSelection;
    if (!owner || (preview && !snapshot.execution?.canContinueOnDevice)) return null;
    const access = snapshot.execution?.continuationAccess;
    let previewAccessMode;
    if (!preview) previewAccessMode = snapshot.nextAccessPolicy?.mode || snapshot.accessPolicy?.mode;
    else if (access && access.adapterId === snapshot.adapterId) previewAccessMode = access.mode;
    else if (snapshot.devicePage && selection?.name) previewAccessMode = snapshot.previewAccessMode;
    if (!['readonly', 'standard', 'full'].includes(previewAccessMode)) previewAccessMode = undefined;
    return selection?.name || previewAccessMode ? {
      adapterId: snapshot.adapterId, previewAccessMode,
      modelSelection: selection?.name ? { name: selection.name, providerId,
        model: { id: selection.name, label: selection.model?.label || selection.name,
          ...(selection.model?.missing ? { unavailable: true, missing: true } : {}) } } : null,
      messages: [], tools: [], navigationBadge: true
    } : null;
  }

  // Only measure the outgoing snapshot, never every streaming update. Keep
  // recent transcripts that fit and let IPC reload the rest on the next visit.
  function _trimConversationSnapshots() {
    let remaining = NAVIGATION_BUDGET;
    for (const entry of [..._conversationSnapshots.values()].reverse()) {
      if (!entry.snapshot) continue;
      entry.bytes ??= _navigationCost(entry.snapshot);
      if (entry.bytes > remaining) {
        entry.snapshot = _navigationBadge(entry.snapshot, entry.owner, entry.providerId, false);
        entry.bytes = 0;
      }
      remaining -= entry.bytes;
    }
  }

  function _rememberConversationSnapshot(id, snapshot, confirmedHubLabel = false) {
    const key = String(id || '').trim();
    if (!key || !snapshot || typeof snapshot !== 'object') return;
    const owner = _draftOwnerScope(), previous = _conversationSnapshots.get(key), selection = snapshot.modelSelection;
    const providerId = selection?.providerId || selection?.model?.providerId || '';
    let hubLabel = '';
    if (owner && snapshot.execution?.canContinueOnDevice === true && selection?.name && !selection.model?.unavailable && !selection.model?.localOnly) {
      if (confirmedHubLabel) hubLabel = selection.model?.label || '';
      else if (previous?.owner === owner && previous.adapterId === snapshot.adapterId &&
          previous.modelName === selection.name && previous.providerId === providerId) hubLabel = previous.hubLabel;
      // Native history can return only the saved ID. Reuse its verified display
      // name on this renderer snapshot until a successful directory read updates it.
      if (hubLabel && (!selection.model?.label || selection.model.label === selection.name))
        snapshot.modelSelection = { ...selection, model: { ...selection.model, label: hubLabel } };
    }
    // The first text page can lack both fields. Do not evict a more
    // complete badge while the same archive is being resolved.
    if (snapshot.devicePage && !selection?.name && previous?.owner === owner &&
        previous?.adapterId === snapshot.adapterId && previous.snapshot?.modelSelection) return;
    _conversationSnapshots.delete(key);
    const preview = snapshot.localReplica && snapshot.execution?.readOnly;
    _conversationSnapshots.set(key, { owner, adapterId: snapshot.adapterId, modelName: selection?.name, providerId,
      snapshot: preview ? _navigationBadge(snapshot, owner, providerId, true) : snapshot,
      bytes: preview ? 0 : undefined, hubLabel });
    while (_conversationSnapshots.size > MAX_CONVERSATION_SNAPSHOTS) {
      _conversationSnapshots.delete(_conversationSnapshots.keys().next().value);
    }
  }
  function _cachedConversationSnapshot(id) {
    const key = String(id || '').trim();
    const entry = _conversationSnapshots.get(key);
    if (!entry?.snapshot || entry.owner !== _draftOwnerScope()) return null;
    _conversationSnapshots.delete(key);
    _conversationSnapshots.set(key, entry);
    return entry.snapshot;
  }
  /* Associate attachments saved before a new native session existed with the
     session once its durable id is available. Failures remain non-blocking. */
  function _associateDraftLibrarySources(itemIds) {
    if (!_sessionId) return;
    const ids = [...new Set([...(itemIds || []), ...(_messageAttachments?.libraryItems?.() || [])])]
      .filter(Boolean);
    if (!ids.length || !global.SoduWorkAPI?.associateLibrarySource) return;
    const source = { sessionId: _sessionId, conversationTitle: (global.ChatChrome?.sessionTitle || '').trim() };
    void Promise.all(ids.map(id =>
      global.SoduWorkAPI.associateLibrarySource(id, source).catch(() => {})));
  }
  let _draftScopeEpoch = 0;
  const _draftStorageKey = 'soduwork.conversation-drafts.v1';
  let _draftStorageLoaded = false;
  let _draftStorageTimer = 0;
  let _draftKey = 'new';
  let _retryDraft = null;
  let _pluginAuthorization = null;
  let _pendingAttachmentNames = [];
  let _pendingLibraryIds = [];
  let _localQueue = [];
  let _localQueueSeq = 0;
  let _taskAttachments = [];
  let _collaborationTask = null;
  let _collaborationTaskId = '';
  const _collabTasks = new Map();
  let _activeCollabTaskId = '';
  let _collabPicker = { open: false, loading: false, tasks: [] };
  let _collabView = null;
  let _taskSession = null;
  let _taskOpenError = '';
  let _taskOpenPending = false;
  let _taskOpenSeq = 0;
  let _sessionOpenedAt = 0;
  let _boundFromServer = false;
  let _collaborationTrace = null;
  let _taskStartPrompt = null;
  const _collabStarts = new Set();
  let _collabPollTimer = null;
  const _openThink = new Set();
  const _closedThink = new Set();
  const _openTool = new Set();
  const _openToolGroup = new Set();
  let _hotToolBodies = new Set();
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const _chatStatus = global.ChatStatus && typeof global.ChatStatus.createThinking === 'function'
    ? global.ChatStatus.createThinking(() => ({
      snap: _snap, pending: _pending, ref: _ref, sessionId: _sessionId,
      pendingSentAt: _pendingSentAt,
      document: global.document, esc, tokenText: _tokenText, workStatus: _workStatus,
    })) : null;
  let _outs = [];
  let _replyFiles = [];
  let _outAt = '';
  let _outRequest = 0, _outRetryTimer = null;
  function refreshTaskOutputs() {
    const ref = _ref, epoch = _viewEpoch;
    clearTimeout(_outRetryTimer);
    _outRetryTimer = setTimeout(() => {
      if (ref === _ref && epoch === _viewEpoch) void _pullOuts();
    }, 150);
  }
  function paintOutputs(files, replyFiles, partial = false) {
    // Leave unmatched media pending until the remote inventory arrives.
    const key = partial ? '' : JSON.stringify(replyFiles.length ? [files, replyFiles] : files);
    if (partial || key !== _outAt) { _outAt = key; _outs = files.slice(); _replyFiles = replyFiles; _render(); }
  }
  let pluginChanges = 0;
  async function checkInstalled(files, isCurrent) {
    // Catalog workers coalesce concurrent reads. If the user installed or removed a
    // plugin during one, wait for that read to finish before asking for a fresh one.
    let generation, checked;
    do {
      generation = pluginChanges;
      checked = await global.ChatPluginDraftPlacement.withInstallState(files, global.soduWorkAPI?.personalPlugins, global.SoduWorkAPI);
    } while (generation !== pluginChanges && isCurrent());
    return checked;
  }
  async function refreshInstalled(event) {
    if (event.detail?.platformStatusOnly) return;
    pluginChanges++;
    if (!_ref || !_outs.some(file => global.ChatPluginDraftPlacement?.installChecksum(file))) return;
    const files = _outs, epoch = _viewEpoch, ref = _ref;
    const current = () => files === _outs && epoch === _viewEpoch && ref === _ref;
    const checked = await checkInstalled(files, current);
    if (current()) paintOutputs(checked, _replyFiles);
  }
  global.addEventListener?.('soduwork:plugins-changed', refreshInstalled);
  global.addEventListener?.('soduwork:skills-changed', refreshInstalled);
  if (typeof global.addEventListener === 'function') global.addEventListener('soduwork-task-source', event => {
    if (event.detail?.state === 'ready' && _snap?.execution?.requirementPreview && _collabTasks.size) _renderQueue(_mount());
  });
  if (typeof global.addEventListener === 'function') global.addEventListener('soduwork-work-task-change', event => {
    const detail = event.detail || {}, id = String(detail.taskId || '');
    if (!_ref || detail.type !== 'task.updated' || !id) return;
    if (_snap?.localReplica) {
      if (_snap.historyOutputTaskIds?.includes(id)) {
        if (typeof _collabTasks !== 'undefined' && _collabTasks.has(id)) _renderQueue(_mount());
        refreshTaskOutputs();
      }
      return;
    }
    const hasMessageTask = ((_snap || {}).messages || []).some(m => String(m.taskId || '') === id);
    if (!_collabTasks.has(id) && !hasMessageTask) return;
    /*
     * History messages may restore before collaboration bindings. Create an inactive binding
     * rather than dropping events, then fetch current task and approval state.
     */
    const hadBinding = _collabTasks.has(id);
    if (!hadBinding && hasMessageTask && typeof _bindCollaborationTask === 'function') {
      _bindCollaborationTask(id, detail.task?.title || '当前协作需求', { persist: false, activate: false, pendingSend:false });
    }
    /*
     * Task events often contain current server state. Release temporary acceptance context
     * immediately on approval/rejection before users can send another acceptanceOnly message;
     * _loadCollabTask revalidates with the full trace.
     */
    if (typeof _clearFinishedAcceptanceContext === 'function' && detail.task) {
      _clearFinishedAcceptanceContext(id, detail.task, null);
    }
    /*
     * Acceptance, rejection, or confirmation elsewhere changes the same requirement. Refresh
     * task/approval snapshots so stale pending cards disappear; keep output-index refresh on
     * its existing throttled path.
     */
    if (hadBinding && _collabTasks.has(id) && typeof _loadCollabTask === 'function') {
      void Promise.resolve(_loadCollabTask(id)).catch(() => {});
    }
    refreshTaskOutputs();
  });
  async function _pullOuts(retry = 0, live = false) {
    const api = _api(), ref = _ref, epoch = _viewEpoch, request = ++_outRequest;
    if (!ref || !api || !api.outputs) return;
    clearTimeout(_outRetryTimer); _outRetryTimer = null;
    const requirementPreview = _snap?.execution?.requirementPreview === true;
    const firstHistory = _snap?.localReplica === true && !requirementPreview && !_snap.cloudHandoff &&
      !_snap.execution?.cloud && !live && !retry && !_outAt && !_outs.length;
    const isCurrent = () => request === _outRequest && ref === _ref && epoch === _viewEpoch;
    let replyFiles = [];
    let paintedHistory = false;
    const paint = (files, partial = false) => {
      if (!isCurrent()) return;
      if (partial) {
        // Package, receipt and catalog reads can all offer the same early files.
        // Never expose an install action before its checks finish.
        if (!firstHistory || paintedHistory || _outAt) return;
        files = files.filter(file => !file.pluginDraft && !file.matePlugin && !file.pluginRelativePath &&
          !global.ChatOutputLinks?.isPluginDraft?.(file));
        if (!files.length && !replyFiles.length) return;
        paintedHistory = true;
      }
      paintOutputs(files, replyFiles, partial);
    };
    let shouldRetry = false;
    const latestUser = (_snap?.messages || []).findLastIndex(message => message?.role === 'user');
    const currentTurnTools = (_snap?.tools || []).some(tool => {
      if (!tool || tool.state !== 'done' || Number(tool.after || 0) < latestUser) return false;
      const name = String(tool.name || '').toLowerCase();
      return /write|create|edit|patch|save|download|export|generate|image|document|file|bash|shell|command|exec/.test(name);
    });
    // A settled event can arrive immediately after the producer closes its
    // file handle.  Ordinary local sessions have no task id, so the old retry
    // gate skipped them and an initially empty scan permanently hid the card
    // and automatic preview.  Limit this to turns with a file-producing tool
    // or a file journal, then retry only twice within the same render scope.
    const localOutputMayBeLate = Boolean(_snap?.fileChanges || _snap?.execution?.fileChanges || currentTurnTools);
    try {
      const taskIds = _snap?.localReplica ? (_snap.historyOutputTaskIds || []) : [...new Set([
        ..._collabTasks.keys(), _snap?.taskId, _snap?.activeTaskId, ...(_snap?.taskIds || []),
        ...(_snap?.taskBindings || []).map(binding => binding?.taskId),
        ...(_snap?.messages || []).map(message => message.taskId),
      ].filter(Boolean))];
      // Remote attachments can arrive after the task's completion event.
      // A successful local scan is already complete; do not sweep the same
      // workspace twice more whenever a conversation is opened or settles.
      shouldRetry = (taskIds.length > 0 && !_snap?.localReplica) || Boolean(_snap?.cloudHandoff?.taskId ||
        _snap?.snapshot?.cloudHandoff?.taskId || _snap?.execution?.cloud) ||
        (localOutputMayBeLate && (!_snap?.localReplica || _snap.artifactBackupIncomplete));
      let files = global.ChatOutputLinks
        ? await ChatOutputLinks.load(api, ref, taskIds, _outs, global.SoduWorkAPI, {
          conversationId: _sessionId, currentTurnId: latestUser >= 0
            ? _snap.messages[latestUser].submissionId : _snap?.history?.leadingUserSubmissionId,
          historyOnly: Boolean(_snap?.localReplica),
          onReplyFiles: rows => { replyFiles = rows; },
          isCurrent,
          ...(requirementPreview ? {
            requirementDeliveryReceipts: _snap.requirementDeliveryReceipts || {},
            onLocal: files => { if (files.length) paint(files); },
          } : firstHistory ? { onHistoryFiles: files => paint(files, true) } : {}),
        })
        : await api.outputs(ref).then(r => {
          if (!r || r.ok === false) throw Error('成果索引暂时不可用');
          const payload = r && typeof r === 'object' ? r : {};
          return Array.isArray(payload.artifacts) && payload.artifacts.length ? payload.artifacts :
            Array.isArray(payload.deliverables) && payload.deliverables.length ? payload.deliverables :
              Array.isArray(payload.files) ? payload.files : [];
        });
      // A local turn can create a file without adding a delivery artifact.
      // Keep it in the trusted index so its filename opens CodeMirror instead
      // of being interpreted as a web hostname.
      const changeSet = _snap?.fileChanges || _snap?.execution?.fileChanges;
      if (global.ChatOutputLinks?.mergeFileChanges) {
        files = ChatOutputLinks.mergeFileChanges(files, changeSet);
      }
      // Before the Runner's attachments are copied into the private result
      // directory, keep cloud task files out of the native attachment opener.
      // They become ordinary local artifacts on the next settled refresh.
      const cloudTaskId = String(_snap?.cloudHandoff?.taskId ||
        _snap?.snapshot?.cloudHandoff?.taskId ||
        (_snap?.execution?.cloud ? _snap.execution.taskId : '') || '');
      if (cloudTaskId) files = files.map(file => file.taskId === cloudTaskId && !file.remoteMaterialized
        ? { ...file, cloudPending: true } : file);
      if (isCurrent() && files.some(file => global.ChatPluginDraftPlacement?.installChecksum(file))) {
        paint(files, true);
        files = await checkInstalled(files, isCurrent);
      }
      const waitingForHistory = _snap?.localReplica && !live && !requirementPreview && !files.length &&
        (_snap.hasArchivedOutputs || localOutputMayBeLate);
      if (waitingForHistory && retry < 2) shouldRetry = true;
      else paint(files);
    } catch (_) {
      shouldRetry = true;
      // The first history read may fail transiently. Finish its loading state
      // after the last retry, without changing an index that already succeeded.
      if (retry === 2 && _snap?.localReplica && _outAt === '' &&
          request === _outRequest && ref === _ref && epoch === _viewEpoch) {
        _outAt = JSON.stringify(_outs);
        _render();
      }
    }
    finally {
      if (shouldRetry && !live && !requirementPreview && retry < 2 && isCurrent())
        _outRetryTimer = setTimeout(() => {
          if (ref === _ref && epoch === _viewEpoch) void _pullOuts(retry + 1);
        }, retry ? 1800 : 500);
    }
  }
  let _wd = { dir: '', name: '准备工作区' };
  let _mode = 'full';
  let _sessionCaps = [];
  let _sessionInputs = [];
  function _paintBar() {
    const remote = _snap?.cloudHandoff?.phase === 'committed';
    const workspace = remote ? { ..._wd,
      name: _snap.cloudHandoff.target?.runnerKind === 'work-computer' ? '电脑成果' : '云端成果' } : _wd;
    const md = document.getElementById('nchatModeName');
    if (md && !_composerControls) md.textContent = _snap?.accessPolicy?.mode ? WorkComposer.permissionLabel(_snap.accessPolicy.mode)
      : global.WorkComposer?.permissionInfo?.(_snap?.accessControl, remote ? 'cloud' : '')?.label || '权限未确认';
    const ability = document.getElementById('nchatAbilityName');
    if (ability) {
      ability.textContent = _sessionCaps.length ? (_sessionCaps.length + ' 项能力') : '基础对话';
    }
    if (global.ChatChrome) ChatChrome.setWorkspace(workspace);
    if (_composerControls) _composerControls.render();
  }
  function _thinkingStatusHtml(busy) {
    return _chatStatus ? _chatStatus.statusHtml(busy) : '';
  }
  function _stopThinkingClock() {
    if (_chatStatus) _chatStatus.stopThinkingClock();
  }
  function _syncThinkingClock(active) {
    if (_chatStatus) _chatStatus.syncThinkingClock(active);
  }
  function _stopSlowStatusTicker() {
    if (_chatStatus) _chatStatus.stopSlowStatusTicker();
  }
  function _syncSlowStatusTicker(active) {
    if (_chatStatus) _chatStatus.syncSlowStatusTicker(active);
  }
  function _workStatus() {
    const status = global.ChatStatus;
    if (status && typeof status.work === 'function') return status.work(_snap, _pending, _ref, _sendPreflight?.firstStage);
    if (_pending) return '正在发送…';
    return _runtimeBusy() ? '正在处理…' : '正在想…';
  }
  function _runtimeBusy() {
    const execution = (_snap && _snap.execution) || {};
    const quality = execution.quality || {};
    const queue = execution.turnQueue || {};
    const queued = Boolean(execution.queue?.length || _snap?.queue?.length || Number(execution.queued) > 0);
    // A confirmed failed turn can leave an automatic pause without any work.
    // Preserve that pause; only a fresh submission may release it in the runtime.
    const settledFailure = execution.recoveryRequired === false && queue.failure &&
      ['idle', 'unreachable', 'no-output', 'incomplete', 'aborted', 'quota'].includes(_snap?.status) &&
      !queued && !queue.activeQueueId && !queue.activeTaskId;
    return Boolean((_snap && ['streaming', 'queued'].includes(_snap.status)) ||
      execution.running || queue.activeQueueId || queue.activeTaskId || queued ||
      execution.recoveryRequired || queue.paused && !settledFailure || _pending ||
      ['executing', 'implementing', 'reviewing', 'repairing'].includes(quality.phase));
  }
  let _queueEdit = null;
  let _queueHistoryOpen = false;
  let _acceptanceHistoryAutoExpanded = false;
  let _lastProposal = '';
  let _pendingProposal = null;
  let _proposalMuted = false;
  const _api = () => global.soduWorkAPI &&
    (global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession) || null;
  function _rememberSubmission(id, draft) {
    if (!id || !draft) return;
    _submissionDrafts.set(id, draft);
    while (_submissionDrafts.size > 8) {
      const oldest = _submissionDrafts.keys().next().value;
      _submissionDrafts.delete(oldest);
    }
  }
  function _cancelScheduledRender() {
    if (!_renderFrame) return;
    if (typeof global.cancelAnimationFrame === 'function' &&
        typeof global.requestAnimationFrame === 'function') {
      global.cancelAnimationFrame(_renderFrame);
    } else {
      clearTimeout(_renderFrame);
    }
    _renderFrame = 0;
  }
  function _scheduleRender() {
    if (_renderFrame) return;
    const paint = () => {
      _renderFrame = 0;
      _reconcileStopState();
      if (_ref || _snap) _render();
    };
    if (typeof global.requestAnimationFrame === 'function') {
      _renderFrame = global.requestAnimationFrame(paint);
    } else {
      _renderFrame = setTimeout(paint, 16);
    }
  }
  function _stopRoot() {
    if (!global.document) return null;
    return global.document.querySelector('#cpChat .nbox') ||
      global.document.querySelector('.nchat .nbox');
  }
  function _clearStopTimer() {
    if (_stopTimer) { clearTimeout(_stopTimer); _stopTimer = null; }
  }
  function _stopCapable() {
    if (global.PluginDebugCard?.canContinue?.(_ref)) return false;
    if (global.ChatStatus?.canStopGeneration) return global.ChatStatus.canStopGeneration(_snap);
    const execution = _snap?.execution || {}, phase = execution.quality?.phase || '';
    return ['streaming', 'queued'].includes(_snap?.status) || execution.running === true || execution.waitingForStart === true ||
      ['executing', 'implementing', 'reviewing', 'repairing'].includes(phase);
  }
  function _paintActionState() {
    const root = _stopRoot();
    if (!root) return;
    // The submission IPC can stay pending for the whole model turn. Once the
    // runtime reports that the turn is actually stoppable, expose the normal
    // stop action instead of keeping the primary button disabled as "sending".
    if (_sendState === 'sending' && _stopCapable()) _sendState = 'idle';
    root.dataset.stopState = _stopState;
    const sendState = context._sendState;
    root.dataset.sendState = sendState;
    if (global.ChatTools && typeof ChatTools.paintSendButton === 'function') {
      ChatTools.paintSendButton(root, _runtimeBusy(), _messageAttachments, _stopState, _stopCapable(), sendState);
    }
    const model = _snap?.modelSelection?.model || _model;
    if (model?.unavailable && !_stopCapable() && !global.PluginDebugCard?.canContinue?.(_ref) &&
        !global.ChatStatus?.canSendHistoryDraft?.(_snap) && !global.ChatStatus?.needsWorkspaceRelocation?.(_snap)) {
      const send = root.querySelector('#nchatSend');
      if (send) {
        send.disabled = true;
        const reason = model.missing ? '模型不存在' : '暂无可用模型，请检查模型配置后重试';
        send.title = global.SoduWorkI18n?.translateText?.(reason) || reason;
        send.setAttribute('aria-label', send.title);
      }
    }
  }
  function _paintStopState() { _paintActionState(); }
  function _beginSendState() {
    const token = ++_sendStateToken;
    if (_stopState === 'timeout') {
      _stopState = 'idle';
      _stopReceiptAcknowledged = false;
    }
    _sendState = 'sending';
    _paintActionState();
    return token;
  }
  function _finishSendState(token) {
    if (token == null || token !== _sendStateToken) return;
    _sendState = 'idle';
    _paintActionState();
  }
  function _setStopState(value) {
    _stopState = ['requested', 'timeout'].includes(value) ? value : 'idle';
    if (_stopState !== 'requested') _stopReceiptAcknowledged = false;
    _paintStopState();
  }
  function _reconcileStopState() {
    // A Runner can acknowledge cancellation asynchronously, after the IPC
    // returned. Its optimistic 'aborted' state alone is not a stop receipt.
    const runnerSettled = _snap?.status === 'aborted' && _snap.execution?.manualStopPending === false;
    if (_stopState !== 'requested' || !(_stopReceiptAcknowledged || runnerSettled) || _runtimeBusy()) return;
    _clearStopTimer();
    _stopState = 'idle';
    _stopReceiptAcknowledged = false;
    _paintStopState();
  }
  function _fail(text, detail, retryDraft, failure) {
    const quota = global.SoduWorkQuota?.detail(failure || detail);
    if (quota) global.SoduWorkQuotaNotice?.show(quota);
    _taskOpenPending = false;
    const keep = (_snap && _snap.messages) || [];
    const tools = (_snap && _snap.tools) || [];
    if (!keep.some((message) => message.role === 'user') && global.ChatChrome) ChatChrome.cancelPending();
    const draft = retryDraft || (_pending ? {
      text: _pending, files: [], plugins: (_pendingPlugins || []).slice(),
    } : null);
    _pending = '';
    _pendingPlugins = [];
    _pendingAttachmentNames = [];
    _retryDraft = draft;
    _pluginAuthorization = failure && failure.pluginAuthorization ? failure.pluginAuthorization : null;
    const failureKind = failure?.failureKind || '';
    const failurePhase = failure?.phase || '';
    const failureCode = failure?.code || quota?.code || '';
    const diagnosticId = failure?.diagnosticId || '';
    _snap = { ...(_snap || {}), status: quota ? 'quota' : 'unreachable',
              statusText: quota ? '' : text + (detail ? '（' + detail + '）' : ''),
              code: failureCode, quota: quota?.quota || null,
              ...(failureKind ? { failureKind } : {}),
              ...(failurePhase ? { failurePhase } : {}),
              ...(failure?.retrySafe !== undefined ? { retrySafe: failure.retrySafe === true } : {}),
              ...(failure?.notSent !== undefined ? { notSent: failure.notSent === true } : {}),
              ...(diagnosticId ? { diagnosticId } : {}),
              messages: keep, tools, usage: (_snap && _snap.usage) || null, pendingUi: null };
    _render();
    _restoreFailedDraft(draft);
  }
  async function refreshHistory() {
    if (global.WorkspaceShell &&
        typeof WorkspaceShell.refreshConversationHistory === 'function') {
      try { await WorkspaceShell.refreshConversationHistory(); } catch (e) {}
      return;
    }
    const api = _api();
    if (!api || typeof api.history !== 'function') return;
    try {
      const got = await api.history();
      if (got && got.ok && global.WorkspaceShell && typeof WorkspaceShell.setChats === 'function') {
        WorkspaceShell.setChats(got.chats || []);
      }
    } catch (e) { /* An empty sidebar must not block the conversation. */ }
  }
  function _cancel() {
    const api = _api();
    if (!api || !_ref || _stopState === 'requested') return;
    if (_sendPreflight?.followUpGuard) _sendPreflight.followUpGuard.cancelled = true;
    const ref = _ref;
    const beforeStop = _snap;
    const token = ++_stopRequestToken;
    _clearStopTimer();
    _setStopState('requested');
    _stopTimer = setTimeout(() => {
      if (token === _stopRequestToken && _stopState === 'requested') {
        _stopTimer = null;
        _setStopState('timeout');
      }
    }, 8000);
    let result;
    try { result = api.cancel(ref); } catch (_) {
      if (token === _stopRequestToken) _setStopState('timeout');
      return;
    }
    Promise.resolve(result).then(receipt => {
      if (token !== _stopRequestToken || !receipt) return;
      if (receipt.ok === false ||
          (receipt.accepted === false && receipt.stopping !== true)) {
        _clearStopTimer();
        _setStopState('timeout');
        return;
      }
      // A host-side cancellation has no native user echo. Retire only the
      // optimistic bubble owned by the cancelled submission.
      if (receipt.cancelledBeforeDispatch && receipt.cancelledBeforeDispatch === _pendingBaseline?.submissionId) {
        _pending = ''; _pendingBaseline = null; _pendingAttachmentNames = []; _pendingPlugins = [];
      }
      // Apply the authoritative post-request snapshot before repainting. A
      // stale streaming frame must not make the stop button look clickable
      // while a controlled turn is still winding down.
      if (_snap === beforeStop && receipt.snapshot && typeof receipt.snapshot === 'object') {
        _snap = receipt.snapshot;
        _lastStatus = _snap.status || _lastStatus;
      }
      const acknowledged = receipt.stopped === true ||
        ['stopped', 'cancelled', 'canceled', 'aborted'].includes(String(receipt.state || '').toLowerCase());
      if (acknowledged) _stopReceiptAcknowledged = true;
      if (acknowledged && !_runtimeBusy()) {
        _clearStopTimer();
        _setStopState('idle');
      } else {
        _scheduleRender();
      }
    }).catch(() => {
      if (token !== _stopRequestToken) return;
      _clearStopTimer();
      _setStopState('timeout');
    });
  }
  async function _answerUi(method, value, button) {
    const api = _api();
    if (!api || !_ref) return;
    const answerRef = _ref, answerEpoch = _viewEpoch;
    if (method === 'permission' && button?.closest('.access-request')?.dataset.permissionRef !== answerRef) return;
    const failure = button?.closest('.access-question') ? '提交回答失败，请重试' : '权限确认失败，请重试';
    const feedback = reason => global.SoduWorkI18n?.translateText?.(reason || failure) || reason || failure;
    const res = method === 'permission' ? { requestId: button.dataset.permissionRequest,
      policyRevision: Number(button.dataset.permissionRevision), decision: value } : method === 'confirm' ? { confirmed: value === 'yes' }
      : method === 'select' ? { value }
      : { cancelled: true };
    if (button) button.disabled = true;
    try {
      const result = method === 'permission' && global.AccessControls ? await AccessControls.answer(button, api, answerRef) : await api.answerUi(answerRef, res);
      if (answerEpoch !== _viewEpoch || answerRef !== _ref) return;
      if (value === 'full' && result?.snapshot) { _snap = result.snapshot; _scheduleRender(); }
      if (result?.warning && typeof petSay === 'function') petSay(result.warning);
      if (result?.ok === false && !result.cancelled && !result.canceled && typeof petSay === 'function') petSay(feedback(result.reason));
    } catch (error) {
      if (answerEpoch === _viewEpoch && answerRef === _ref && typeof petSay === 'function') petSay(feedback());
    } finally { if (method !== 'permission' && button?.isConnected) button.disabled = false; }
  }
  async function _goalAction(action) {
    if (_goalActionPending) return false;
    const api = _api();
    if (!api || !_ref || typeof api.goalAction !== 'function') return false;
    const actionRef = _ref;
    const actionEpoch = _viewEpoch;
    const pendingToken = String(action || 'pending') + ':' + String(Date.now());
    _goalActionPending = pendingToken;
    _render();
    try {
      const result = await api.goalAction(actionRef, action);
      if (actionEpoch !== _viewEpoch || actionRef !== _ref) return false;
      if (!result || !result.ok) {
        if (typeof petSay === 'function') petSay((result && result.reason) || '这个操作暂时没有完成');
        return false;
      }
      if (result.snapshot) _snap = result.snapshot;
      if (action === 'disable') {
        _sessionOptions = { ..._sessionOptions, intent: '', mode: 'chat', goal: '', acceptance: '' };
      }
      return true;
    } catch (error) {
      if (actionEpoch === _viewEpoch && actionRef === _ref && typeof petSay === 'function') {
        petSay('操作没有完成，请稍后再试');
      }
      return false;
    } finally {
      if (_goalActionPending === pendingToken) {
        _goalActionPending = '';
        if (actionEpoch === _viewEpoch && actionRef === _ref) _render();
      }
    }
  }
  async function _removeGoal() {
    if (!(await _goalAction('disable'))) return;
    _sessionOptions = { ..._sessionOptions, intent: '', mode: 'chat', goal: '', acceptance: '' };
    if (_snap && _snap.execution) {
      _snap = { ..._snap, execution: { ..._snap.execution, visible: false, active: false,
        quality: { ...(_snap.execution.quality || {}), required: false } } };
    }
    _render();
    const input = document.getElementById('nchatInput');
    if (input) input.focus();
  }
  async function enter(first, chatId, options, homeDraft) {
    if (!first && !chatId && !_ref && _sessionId) chatId = _sessionId;
    const launchOptions = { ...(options || {}) };
    const routed = global.WorkspaceNavigation?.consumeApplicationRoute?.(launchOptions.applicationRoute, chatId);
    const deviceRoute = routed && launchOptions.applicationRoute?.deviceHistory === true &&
      launchOptions.passiveHistory && !launchOptions.taskRef && !first && chatId && _api()?.readLocalHistory;
    delete launchOptions.applicationRoute;
    // A repeated sidebar click can share only the current device read. Never
    // reuse a handle across navigation, account changes or distinct intents.
    const ordinary = deviceRoute && !launchOptions.taskSession && !launchOptions.requireTaskBinding &&
      !launchOptions.restoreRef && launchOptions.restoreReadingPosition !== false &&
      !launchOptions.inputFiles?.length && !launchOptions.previewInput && !launchOptions.inputTitle;
    const pending = _pendingDeviceEntry;
    if (ordinary && pending && pending.request === _entryRequest && pending.epoch === _viewEpoch &&
        pending.scope === _draftScopeEpoch && _sessionId === pending.id &&
        pending.id === String(chatId) && pending.owner === _draftOwnerScope()) return pending.task;

    _pendingDeviceEntry = null;
    const entryRequest = ++_entryRequest;
    const device = deviceRoute ? { api: _api() } : null;
    const task = _enterConversation(first, chatId, launchOptions, homeDraft, entryRequest, routed, device);
    if (!device?.read) return task;
    if (ordinary) _pendingDeviceEntry = { request: entryRequest, epoch: _viewEpoch, scope: device.readScope,
      owner: device.readOwner, id: String(chatId), task };
    try { return await task; }
    finally {
      if (_pendingDeviceEntry?.task === task) _pendingDeviceEntry = null;
      // Mounting can fail before the overlapping read hands off its reference.
      if (device.read) void device.read.then(page => page?.ref && device.api.release(page.ref)).catch(() => {});
    }
  }
  async function _enterConversation(first, chatId, launchOptions, homeDraft, entryRequest, routed, device) {
    // Direct device switches synchronously call reset(), which captures the
    // outgoing draft after restoring any pending send. Avoid copying it twice.
    if (!device || !_sessionId || String(chatId) === _sessionId) _rememberConversationDraft();
    const openingHistory = !first && chatId && (!_ref || String(chatId) !== _sessionId);
    if (openingHistory) global.ConversationAttachments?.closeMessagePreview?.();
    const historyBadge = launchOptions.historyBadge;
    delete launchOptions.historyBadge;
    const restoreReading = launchOptions.restoreReadingPosition !== false;
    delete launchOptions.restoreReadingPosition;
    const requestedAt = launchOptions.requestedAt;
    delete launchOptions.requestedAt;
    if (!routed && !first && chatId && !launchOptions.taskRef && !launchOptions.taskSession && !launchOptions.requireTaskBinding && _api()?.openApplication) {
      const capturedEpoch = _viewEpoch;
      const result = await _api().openApplication(String(chatId)).catch(error => ({ ok: false, reason: error.message }));
      if (capturedEpoch !== _viewEpoch || entryRequest !== _entryRequest) return false;
      if (!result?.ok || result.handled) {
        if (!result?.ok) global.petSay?.(result?.reason || '应用会话暂时无法打开');
        return false;
      }
    }

    // Repaint the last known transcript while the native handle is reattached.
    // Local and cloud handles are both re-attachable, so the loading skeleton
    // should only be used when this conversation has never been rendered here.
    // Keep this guard for isolated navigation fixtures that evaluate only the
    // enter() slice; production always provides the renderer LRU above.
    const cachedSnapshot = chatId && typeof _cachedConversationSnapshot === 'function'
      ? _cachedConversationSnapshot(chatId) : null;
    // Keep the saved badge during IPC. Never reuse a live transcript or
    // authorization from a previous view as the new passive device page.
    const showCached = cachedSnapshot && (device
      ? !cachedSnapshot.execution && !cachedSnapshot.messages?.length : !cachedSnapshot.navigationBadge);
    const initialPlugins = Array.isArray(launchOptions.initialPlugins)
      ? launchOptions.initialPlugins.slice() : [];
    const initialSkills = Array.isArray(launchOptions.skills) ? launchOptions.skills.slice() : [];
    const initialInputPreparation = launchOptions.inputPreparation && typeof launchOptions.inputPreparation === 'object'
      ? { ...launchOptions.inputPreparation } : null;
    delete launchOptions.skills; // A picker selection belongs to the first turn, not the session defaults.
    delete launchOptions.initialPlugins;
    delete launchOptions.inputPreparation;
    const libraryItemIds = Array.isArray(launchOptions.libraryItemIds)
      ? launchOptions.libraryItemIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()) : [];
    delete launchOptions.libraryItemIds;
    const inputFiles = Array.isArray(launchOptions.inputFiles) ? launchOptions.inputFiles : [];
    const previewInput = launchOptions.previewInput;
    const inputTitle = launchOptions.inputTitle;
    delete launchOptions.inputFiles; delete launchOptions.previewInput; delete launchOptions.inputTitle;
    const activeDraftKey = _ref || _sessionId
      ? String(_sessionId || _draftKey || _ref).trim()
      : '';
    const nextDraftKey = inputFiles.length ? 'file-input' : String(chatId || launchOptions.sessionId || launchOptions.conversationId ||
      homeDraft?.key || activeDraftKey || 'new').trim() || 'new';
    // An unsent fork owns a transcript and input listeners before it has a native handle.
    if (chatId && (_ref || _sessionId || _busy || _sessionOptions.localForkId) &&
        (String(chatId) !== _sessionId || (_busy && !_ref) ||
          (_snap?.devicePage && (launchOptions.taskRef || launchOptions.requireTaskBinding)))) reset();
    else if (chatId && String(chatId) !== _sessionId) {
      // New navigation invalidates earlier asynchronous history restoration, even from an empty page.
      _pluginMention?.dismissQuestions?.();
      _viewEpoch += 1;
      global.ComposeDraft?.clear();
    }
    _draftKey = nextDraftKey;
    // Navigation must preserve both a live handle and a work-only archive's
    // pending execution choices. Another archive has been reset above.
    const retainedWorkDraft = chatId && String(chatId) === _sessionId && _snap?.workOnly === true &&
      (!device || _workCards?.draftActive?.() !== false);
    // Bind the history target before mounting controls or waiting for its work cards.
    if (chatId) _sessionId = String(chatId);
    if (!_ref && !retainedWorkDraft) {
      _sessionOptions = launchOptions;
      _pendingLibraryIds = chatId ? [] : libraryItemIds;
      _wd = { dir: _sessionOptions.cwd || '', name: _sessionOptions.workspaceLabel || '临时工作区' };
      _mode = _sessionOptions.mode || 'full';
      _sessionCaps = _sessionOptions.capabilities || [];
      _sessionInputs = _sessionOptions.attachments || [];
    }
    _pendingAttachmentNames = _sessionInputs.map((item) => item && (item.name || item.filename)).filter(Boolean);
    if (openingHistory && typeof _choices !== 'undefined') {
      const indexed = device && historyBadge;
      // A sidebar refresh can lag behind a change in the active chat.
      const recent = !indexed || indexed.adapterId === cachedSnapshot?.adapterId ? cachedSnapshot : null;
      _choices?.open(String(chatId), recent ? {
        adapterId: recent.adapterId,
        modelSelection: recent.modelSelection || indexed?.modelSelection,
        previewAccessMode: recent.previewAccessMode || recent.nextAccessPolicy?.mode ||
          recent.accessPolicy?.mode || indexed?.previewAccessMode,
      } : indexed);
    }
    if (showCached && !_ref) _snap = cachedSnapshot;
    if (device && !_ref && !retainedWorkDraft) {
      // Start SQLite/IPC work while the composer and draft are mounted.
      device.began = performance.now();
      device.readScope = _draftScopeEpoch;
      device.readOwner = _draftOwnerScope();
      device.read = device.api.readLocalHistory(String(chatId)).catch(() => null);
    }
    if (first && !global.ChatSessionController?.ordinaryFirstSend?.(context)) _clearConversationDraft(_draftKey);
    const chatRoot = _mount({ sendingStarter: Boolean(first && homeDraft) });
    if (chatRoot?.dataset?.firstSendDraftId) delete chatRoot.dataset.firstSendDraftId;
    if (!first) _restoreConversationDraft(_draftKey);
    if (first && homeDraft?.creation) {
      // Keep the chat's exact selection for its receipt, separate from the starter.
      homeDraft = { ...homeDraft, creation: { ...homeDraft.creation, key: undefined } };
      global.SoduWorkCreation?.resume(context, homeDraft.creation);
    }
    if (inputFiles.length) _messageAttachments?.addReferences(inputFiles);
    if (global.WorkIntent) WorkIntent.showGoal(chatRoot, _sessionOptions, 'nchat');
    if (showCached && launchOptions.chatTitle && global.ChatChrome) ChatChrome.resume(launchOptions.chatTitle);
    // A device badge is already mounted by the composer. There is no
    // transcript to reconcile until its freshly admitted page arrives.
    if (_snap && !device?.read) {
      // Re-selecting a mounted device page paints once below after draft recovery.
      if (!device || !_snap.devicePage) _render();
    }
    else if (chatId) _paintOpening();
    if (chatId) global.WorkspaceShell?.setActiveChat?.(String(chatId));
    const focusLater = () => {
      const previousFocus = document.activeElement;
      setTimeout(() => {
        if (entryRequest !== _entryRequest || document.activeElement !== previousFocus) return;
        if (chatId && document.getElementById('nchatScroll')?.__soduworkScrollFollow?.follow === false) return;
        document.getElementById('nchatInput')?.focus({ preventScroll: true });
      }, 40);
    };
    if (first) {
      // The first turn is sent after the new runtime is opened. Carry the
      // compose-stage attachment references into that send explicitly; the
      // chat composer has a different attachment controller and is empty on
      // first mount, so relying on it drops files when switching to a Runner
      // runtime (Qwen/DeepSeek/Codex) before sending.
      // Focus while the catalog and native receipt are pending, so the next
      // draft can be typed immediately. Do not steal focus when the send settles.
      focusLater();
      const accepted = await _send(first, {
        requestedAt, homeDraft,
        inputPreparation: initialInputPreparation,
        plugins: initialPlugins,
        skills: initialSkills,
        attachments: Array.isArray(_sessionOptions.attachments) ? _sessionOptions.attachments : [],
      });
      return accepted;
    }
    let localRead;
    if (device?.read) {
      const { api, began, readScope, readOwner } = device;
      localRead = await device.read;
      device.read = null;
      // A login can change the draft owner while a device page is being read.
      // Only a newer navigation may replace this reading target.
      if (entryRequest !== _entryRequest || _sessionId !== String(chatId)) {
        if (localRead?.ref) void api.release(localRead.ref).catch(() => {});
        return false;
      }
      if (localRead?.ok) {
        _sessionId = localRead.sessionId;
        _draftKey = _sessionId;
        _ref = localRead.ref;
        _snap = localRead.snapshot;
        global.ChatComposerBindings.beginDeviceAccess(context);
        if (!_snap.workOnly) _rememberConversationSnapshot(_sessionId, _snap);
        _sessionOptions = { passiveHistory: true, adapterId: _snap.adapterId,
          archivedModelName: _snap.modelSelection?.name || '',
          ...(launchOptions.restoreRef ? { restoreRef: launchOptions.restoreRef } : {}),
          modelName: _snap.modelSelection?.name || '', modelProviderId: _snap.modelSelection?.providerId || '' };
        const cards = localRead.workCards;
        const sameOwner = readScope === _draftScopeEpoch && readOwner === _draftOwnerScope();
        if (sameOwner) {
          _choices?.observe(_snap);
          _choices?.restore();
        }
        if (cards?.draftSelection && !sameOwner) {
          delete cards.draftSelection;
          delete cards.draftSelectionRevision;
        }
        _workCards?.showLocalHistory?.(cards);
        global.ChatChrome?.resume?.(localRead.title || launchOptions.chatTitle);
        global.ChatChrome?.identify?.(_sessionId);
        const target = _ref;
        if (localRead.labelsPending && target) void global.ChatComposerBindings.refreshDeviceLabels(context);
        _paintBar();
        _render();
        const painted = () => {
          if (_ref !== target || _entryRequest !== entryRequest) {
            // A repeat click can supersede the callback without replacing the page.
            if (localRead.live) global.ChatComposerBindings.finishDeviceAccess(context, target);
            return;
          }
          const timing = localRead.timing;
          global.performance?.measure?.('soduwork.local-history.readable', {
            start: began, detail: timing && { ...timing, messages: _snap?.messages?.length || 0 },
          });
          // Only an already running turn needs a live subscription while reading.
          if (localRead.live && target && _snap?.devicePage && _snap.execution?.canContinueOnDevice)
            void _ensure(_sessionId, target).finally(() => global.ChatComposerBindings.finishDeviceAccess(context, target));
        };
        global.requestAnimationFrame(() => global.requestAnimationFrame(painted));
      } else if (!localRead?.fallback) {
        _snap = { openBlocked: true, messages: [], tools: [] };
        _fail('打不开对话', localRead?.reason || '本机历史已变化，请重新打开');
        return false;
      }
    }
    const cardEpoch = _viewEpoch;
    const scrollInteraction = () => document.getElementById('nchatScroll')?.__soduworkScrollFollow?.interaction || 0;
    const openingInteraction = openingHistory ? scrollInteraction() : 0;
    let workCards;
    const readingDevice = localRead?.ok || _snap?.devicePage;
    try { workCards = readingDevice ? localRead?.workCards || { workOnly: _snap?.workOnly } : chatId && typeof _workCards !== 'undefined' ? await _workCards?.restore(chatId) : null; }
    catch (error) { workCards = {blocked: true, reason: String(error?.message || error || '')}; }
    if (cardEpoch !== _viewEpoch || workCards?.stale) return false;
    if (workCards?.blocked) {
      // A denied archive is a terminal navigation failure, never a blank new
      // conversation. Do not retain its cached transcript or allow draft send.
      if (typeof _conversationSnapshots !== 'undefined') _conversationSnapshots.delete(String(chatId));
      const failedDraftKey = _draftKey;
      const failedSessionId = String(chatId || _sessionId || '').trim();
      const failedSessionOptions = { ..._sessionOptions };
      reset();
      _readingPosition?.clear?.(failedSessionId, _draftOwnerScope());
      _draftKey = failedDraftKey;
      // Keep the historical identity and its launch options attached to the
      // error state.  reset() normally clears them because navigation to a
      // different chat must start clean, but the retry action needs the same
      // archive id to reopen it instead of creating a new conversation.
      _sessionId = failedSessionId;
      _sessionOptions = failedSessionOptions;
      _mount(); _restoreConversationDraft(_draftKey);
      _snap = {openBlocked: true, sessionOpenCode: 'WORK_CARDS_BLOCKED', sessionNotFound: _snap?.sessionNotFound === true, messages: [], tools: []};
      _taskOpenError = workCards.reason || '工作卡片暂时无法读取，请重新打开这条会话';
      _fail('打不开对话', _taskOpenError);
      return false;
    }
    if (!readingDevice && !workCards?.workOnly && !(await _ensure(chatId))) {
      if (cardEpoch === _viewEpoch && chatId) _readingPosition?.clear?.(String(chatId), _draftOwnerScope());
      return false;
    }
    if (cardEpoch !== _viewEpoch) return false;
    if (!readingDevice && workCards && !workCards.workOnly) {
      // The saved card is already on the timeline. Opening its editor may load
      // teammates and other business details after the transcript is usable.
      Promise.resolve(_workCards?.restoreActive?.()).catch(error => {
        if (entryRequest === _entryRequest && cardEpoch === _viewEpoch)
          global.petSay?.(error?.message || '工作卡片暂时无法展开，请点击卡片重试');
      });
    }
    if (cardEpoch !== _viewEpoch) return false;
    // Restoring a form deliberately skips Agent startup, but its pending
    // requirements still belong to this conversation and must reappear.
    if (!readingDevice && workCards?.workOnly && typeof _restoreCollaboration === 'function') _restoreCollaboration(_sessionId);
    if (!readingDevice && workCards) _workCards?.restoreRequirements?.();
    _restoreRetainedConversationFailure();
    global.SoduWorkQuotaNotice?.modelChanged?.(_snap?.modelSelection?.model || _model,
      _snap?.adapterId || _sessionOptions.adapterId || 'pi', document.querySelector('#cpChat .work-composer'));
    if (!localRead?.ok) _render();
    if (openingHistory && !workCards?.workOnly && !_snap?.cloudHandoff && _readingPosition) {
      const current = () => entryRequest === _entryRequest && cardEpoch === _viewEpoch;
      if (restoreReading) {
        await _readingPosition.resume(String(chatId), _draftOwnerScope(),
          () => current() && openingInteraction === scrollInteraction());
      } else {
        _readingPosition.bind(String(chatId), _draftOwnerScope());
      }
      if (!current()) return false;
    }
    if (inputFiles.length) _rememberConversationDraft(_sessionId);
    if (previewInput) global.ChatWorkbench?.openInput(previewInput);
    if (inputTitle && _sessionId && _api()?.renameHistory) {
      void _api().renameHistory(_sessionId, inputTitle).then(() => refreshHistory()).catch(() => {});
    }
    focusLater();
    return true;
  }
  function reset() {
    _pendingDeviceEntry = null;
    global.LocalChatFork?.closeHistory?.();
    if (_sessionOptions.localForkId) global.LocalChatFork?.finish(_sessionOptions.localForkId);
    _dismissHistoryWait();
    global.ConversationAttachments?.closeMessagePreview?.();
    global.ConversationAttachments?.resetMessageImages?.();
    if (_ref && _sessionId) _readingPosition?.leave?.(_sessionId, _draftOwnerScope());
    _readingPosition?.closeEarlier();
    global.SoduWorkQuotaNotice?.modelChanged?.();
    _workCards?.detach();
    _resetMessageRenderer();
    global.AccessControls?.destroy(document.querySelector('#cpChat .nchat'));
    _sendPreflight?.restoreHistoryDraft?.();
    _rememberConversationDraft();
    _sendPreflight?.releaseStarterDraft?.();
    _flushConversationDrafts();
    // Control teardown must not overwrite the saved draft with an empty attachment tray.
    _withConversationDraftRestore(() => {
    _cancelScheduledRender();
    _viewEpoch += 1;
    clearTimeout(_collabPollTimer); _collabPollTimer = null;
    _stopSlowStatusTicker();
    _stopThinkingClock();
    _busy = false;
    _stopRequestToken += 1;
    _sendStateToken += 1;
    _sendState = 'idle';
    _sendPreflight = null;
    _clearStopTimer();
    _stopState = 'idle';
    _stopReceiptAcknowledged = false;
    _goalActionPending = '';
    _openingEpoch = -1;
    _openingTask = null;
    _submitTail = Promise.resolve();
    const api = _api();
    if (_off) { try { _off(); } catch (e) { /* ignore */ } _off = null; }
    const releasedRef = _ref;
    if (api && releasedRef) {
      if (typeof api.release === 'function') {
        const wasPreview = _snap?.localReplica === true;
        Promise.resolve(api.release(releasedRef)).then(() => { if (!wasPreview) return refreshHistory(); }).catch(() => {});
      }
      else if (typeof api.close === 'function') api.close(releasedRef);
    }
    if (global.PluginDebugCard) PluginDebugCard.close();
    _trimConversationSnapshots();
    _ref = ''; _sessionId = ''; _snap = null; _model = null; _pending = ''; _pendingSentAt = 0; _pendingBaseline = null; _lastProposal = ''; _sessionOptions = {};
    _draftKey = 'new';
    _messageWindowSize = 80;
    if (_composerControls) { _composerControls.destroy(); _composerControls = null; }
    _wd = { dir: '', name: '准备工作区' }; _mode = 'full'; _sessionCaps = []; _sessionInputs = [];
    _pendingProposal = null; _proposalMuted = false;
    clearTimeout(_outRetryTimer); _outRetryTimer = null; _outRequest++;
    _outs = []; _replyFiles = []; _outAt = ''; _lastStatus = '';
    if (_messageAttachments) _messageAttachments.clear();
    _messageAttachments = null;
    _skillPicker = null; // The composer is removed below; do not persist its old input as a new-chat draft.
    _skillLoadSeq += 1;
    _pendingAttachmentNames = [];
    _pendingLibraryIds = [];
    _localQueue = [];
    _taskAttachments = [];
    _collaborationTask = null;
    _collabTasks.clear(); _activeCollabTaskId = ''; _collabPicker = { open: false, loading: false, tasks: [] };
    _collaborationTaskId = '';
    _collaborationTrace = null;
    _taskSession = null;
    _taskOpenError = '';
    _taskOpenPending = false;
    _sessionOpenedAt = 0;
    _boundFromServer = false;
    _taskStartPrompt = null;
    _queueEdit = null;
    _queueHistoryOpen = false;
    _acceptanceHistoryAutoExpanded = false;
    if (_collabView) { _collabView.destroy(); _collabView = null; }
    _pendingPlugins = [];
    _submissionDrafts.clear();
    _retryDraft = null;
    _pluginAuthorization = null;
    const computerGlow = document.getElementById('computerActivityGlow');
    if (computerGlow) computerGlow.remove();
    _pluginResolveSeq += 1;
    _pluginResolveBusy = false;
    _openThink.clear(); _closedThink.clear(); _openTool.clear(); _openToolGroup.clear();
    if (global.WorkEntrySheet && typeof WorkEntrySheet.close === 'function') {
      WorkEntrySheet.close(true, true);
    }
    if (global.ComposeDraft) ComposeDraft.clear();     // Keep cards bound to their conversation rather than carrying them into the next one.
    if (global.ChatWorkbench) ChatWorkbench.reset();
    if (global.ChatWorkbenchAnnotations) ChatWorkbenchAnnotations.detach();
    if (_pluginMention) _pluginMention.destroy();
    _pluginMention = null;
    global.SoduWorkCreation?.reset(context);
    if (global.ChatChrome) ChatChrome.reset();
    const host = document.getElementById('cpChat');
    if (host) host.innerHTML = '';
    });
  }
  function sessionInfo() {
    const rows = _collabEntries();
    const active = rows.find((row) => row.taskId === _activeCollabTaskId) ||
      rows[rows.length - 1] || {};
    const task = active.task || {};
    const context = task.executionContext || ((_snap || {}).execution || {}).executionContext || {};
    const projectId = String(_snap?.requirementContext?.projectId || _sessionOptions.projectId || active.projectId || task.projectId ||
      task.project && task.project.id || '').trim();
    return {
      ref: _ref, sessionId: _sessionId, projectId, ...(_snap?.devicePage ? { devicePage: true } : {}),
      repoId: _snap?.requirementContext?.repoId || _sessionOptions.repoId || active.repoId || '',
      cwd: _wd?.dir || _sessionOptions.cwd || '', model: _workModel(),
      title: global.ChatChrome?.sessionTitle || _sessionOptions.sidebarProjectName || _sessionOptions.workspaceLabel || _wd?.name || '',
      sessionUnavailable: _snap?.sessionNotFound === true,
      cloudHandoff: _snap?.cloudHandoff?.phase === 'committed',
      collaboration: Boolean(rows.length || _sessionOptions.taskRef || _sessionOptions.taskSession),
      taskIds: rows.map((row) => row.taskId),
      adapterId: (_ref && _snap?.adapterId) || _sessionOptions.adapterId || 'pi',
      selectedAgentId: context.agentId || context.agent && context.agent.id || '',
      hasSelectedAgent: Boolean(context.agent || context.agentId || context.agentKind ||
        _sessionOptions.agentId || _sessionOptions.agentKind),
      queueMode: _sessionOptions.queueMode || active.queueMode || 'serial',
      status: active.queueState || context.status || task.status || '',
      acceptanceSession: _sessionOptions.acceptanceSession === true || _sessionOptions.acceptanceExecutionSession === true,
      acceptanceExecutionSession: _sessionOptions.acceptanceExecutionSession === true,
      acceptanceFallbackFrom: _sessionOptions.acceptanceFallbackFrom || '',
      acceptanceTaskId: String(_sessionOptions.taskRef || _activeCollabTaskId || '').trim(),
      acceptanceMode: _sessionOptions.acceptanceMode || _sessionOptions.mode || '',
      acceptanceApprovalId: String(_sessionOptions.approvalId || '').trim(),
    };
  }
  function hasSession() { return !!(_ref || _sessionId); }
  function openLocalFork(row) {
    reset();
    _draftKey = 'local-fork:' + row.id;
    _sessionOptions = { localForkId: row.id, adapterId: 'pi', cwd: row.cwd, mode: 'chat' };
    _wd = { dir: row.cwd, name: row.commit ? '独立 Git 工作树' : row.cwd || '临时工作区' };
    prepare(_sessionOptions);
    _restoreConversationDraft(_draftKey);
    global.ChatChrome?.resume?.(row.title || '聊天分支');
    _render();
    global.LocalChatFork.history(row, context);
    global.LocalChatFork.edit(row, document.getElementById('nchatInput'));
    return true;
  }
  function openFirstSendDraft(row) {
    if (firstSendEditState(row, false) !== 'starter') return false;
    reset();
    if (!restoreFirstSendForEdit(row, false)) return false;
    _draftKey = 'first-send-draft:' + row.intentId;
    _sessionOptions = { ...row.draftOptions };
    _wd = { dir: _sessionOptions.cwd || '', name: _sessionOptions.workspaceLabel || '临时工作区' };
    _mode = _sessionOptions.mode || 'full';
    _sessionCaps = _sessionOptions.capabilities || [];
    prepare(_sessionOptions);
    _mount().dataset.firstSendDraftId = row.intentId;
    _restoreConversationDraft(_draftKey);
    _restoreRetainedConversationFailure();
    global.ChatChrome?.resume?.(row.title || '');
    _render();
    document.getElementById('nchatInput')?.focus();
    return true;
  }
  function prepare(options) {
    // A work form gets its own archive. Only carry the requested mode into
    // it. The first execution confirms access in the context of that archive.
    if (options && !_ref && !_sessionId && !_busy) {
      _sessionOptions = { ..._sessionOptions, adapterId: options.adapterId || 'pi',
        modelName: options.modelName || '', modelLabel: options.modelLabel || options.modelName || '',
        reasoningEffort: options.reasoningEffort || '', thinkingLevel: options.thinkingLevel || '',
        modelProviderId: options.modelProviderId || '' };
      delete _sessionOptions.accessDraftId;
      delete _sessionOptions.accessConsentId;
      if (['standard', 'readonly', 'full'].includes(options.accessMode)) _sessionOptions.accessMode = options.accessMode;
      else delete _sessionOptions.accessMode;
      _model = _sessionOptions.modelName ? { id: _sessionOptions.modelName, label: _sessionOptions.modelLabel } : null;
    }
    _mount();
  }
  function openTaskPicker(options = {}) {
    if (options.host) {
      if (_ref || _sessionId || _busy || _collabPicker.open) return Promise.resolve(false);
      const host = options.host;
      _collabView?.destroy();
      _collabView = global.ChatCollaboration.create({ host, onAction: _collabAction });
      const detach = () => { _collabView?.destroy(); _collabView = null; };
      return _openTaskPicker({ host,
        canConfirm: options.canConfirm,
        context: { ...options.sessionOptions, model: options.sessionOptions?.modelName || '' },
        render: value => _collabView?.render(value),
        onClose: () => { detach(); options.onClose?.(); },
        onConfirm: isCurrent => {
          if (!isCurrent() || options.onConfirm?.(isCurrent) === false || !isCurrent()) return false;
          detach();
          _sessionOptions = { ..._sessionOptions, ...options.sessionOptions };
          _wd = { dir: _sessionOptions.cwd || '', name: _sessionOptions.workspaceLabel || '默认工作区' };
          _mode = _sessionOptions.mode || 'full';
          prepare(options.sessionOptions); _restoreConversationDraft('new');
          return true;
        },
      });
    }
    const newDraft = !_ref && !_sessionId && !_busy && options.sessionOptions;
    if (newDraft) {
      _sessionOptions = { ..._sessionOptions, ...options.sessionOptions };
      _wd = { dir: _sessionOptions.cwd || '', name: _sessionOptions.workspaceLabel || '默认工作区' };
      _mode = _sessionOptions.mode || 'full';
    }
    prepare(options.sessionOptions);
    if (newDraft) _restoreConversationDraft('new');
    return _openTaskPicker({ onClose: options.onClose });
  }
  if (global.addEventListener) {
    global.addEventListener('soduwork-data-scope-changed', _dismissHistoryWait);
    global.addEventListener('soduwork-data-scope-changed', _clearConversationDraftScope);
    global.addEventListener('soduwork-data-scope-changed', () => { _conversationSnapshots.clear(); _choices?.reset(); });
    global.addEventListener('soduwork-data-scope-changed', () => _workCards?.clearScope());
    global.addEventListener('beforeunload', () => { _workCards?.capture(); void _workCards?.flush(); });
    global.addEventListener('pagehide', _flushConversationDrafts);
    global.addEventListener('beforeunload', _flushConversationDrafts);
    const flushWhenHidden = () => {
      if (global.document && global.document.visibilityState === 'hidden') _flushConversationDrafts();
    };
    global.addEventListener('visibilitychange', flushWhenHidden);
    if (global.document && global.document.addEventListener) {
      global.document.addEventListener('visibilitychange', flushWhenHidden);
    }
  }
  global.NativeChat = {
    creationReceipt(ref, kind) {
      const creator = global.SoduWorkCreation;
      const state = creator?.current(context);
      if (ref !== _ref || state?.kind !== kind) return;
      return () => {
        if (ref === _ref && state === creator.current(context)) creator.exit(context, state, true);
      };
    },
    async focusApproval(taskId, approvalId) {
      const id = String(taskId || '');
      await _loadCollabTask(id);
      const block = [...document.querySelectorAll('[data-task-confirmation]')]
        .find(el => el.dataset.taskConfirmation === id);
      const card = block && [...block.querySelectorAll('[data-tfd-approval-id]')]
        .find(el => !approvalId || el.dataset.tfdApprovalId === String(approvalId));
      if (!card) return false;
      card.scrollIntoView({block: 'center'});
      card.setAttribute('tabindex', '-1');
      card.focus({preventScroll: true});
      return true;
    },
    enqueueTask,
    enter, reset, send: _send, openWorkAction: _openWorkAction,
    openAppMention: options => _mateMention?.open(options) || {ok:false,reason:'同事发送卡片尚未就绪，请稍后重试'},
    runAppAutomation: (params,authorize)=>_workCards.runAutomation(params,authorize),
    bindTask: _bindCollaborationTask, openTask: _openTask, openTaskPicker,
    closeTaskPicker: host => { if (_collabPicker.host === host) _collabAction('picker-close'); },
    refreshWorkflowComposer(ref) { if (ref && ref === _ref) _scheduleRender(); },
    isBusy: _runtimeBusy,
    hasSession, sessionInfo, refreshHistory, prepare,
    localForkSelection(id) {
      if (!_ref || _sessionId !== id || !_snap?.execution?.canContinueOnDevice) return;
      const opts = _sessionOptions;
      const adapterId = _snap.adapterId || opts.adapterId;
      const original = _snap.execution.continuationAccess;
      const effort = adapterId === 'codex' || globalThis.SoduWorkModelChoice?.parseVendorModelRef?.(opts.modelName);
      return { ref: _ref, adapterId, name: opts.modelName || '', providerId: opts.modelProviderId || '',
        thinkingLevel: (effort ? opts.reasoningEffort : opts.thinkingLevel) ?? _snap.thinking?.level,
        mode: opts.accessMode || (original?.adapterId === adapterId ? original.mode : undefined) };
    },
    readingPosition: () => _readingPosition?.capture(),
    restoreReadingPosition: (reading, isCurrent) => _readingPosition?.restore(reading, isCurrent),
    revealSearchMatch: (query, isCurrent, hit) => _readingPosition?.revealSearchMatch(query, isCurrent, hit),
    rememberDraft: (key, text, skills) => _rememberConversationText(key, text, skills),
    rememberComposerDraft: _rememberConversationDraft,
    restoreComposerDraft: _restoreConversationDraft,
    withDraftRestore: _withConversationDraftRestore,
    firstSendEditState, restoreFirstSendForEdit, openFirstSendDraft, openLocalFork,
    getDraft: (key) => _conversationDraftText(key),
    getDraftSkills: (key) => _conversationDraftSkills(key),
    clearDraft: (key) => _clearConversationDraft(key),
  };
})(window);
