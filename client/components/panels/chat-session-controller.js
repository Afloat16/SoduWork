/* Renderer behavior extracted without copying its owner's state. */
(function (global) {
  'use strict';
  function create(ctx) {
  function _syncRunnerTaskGoal(snapshot = ctx._snap) {
    const adapter = snapshot?.adapterId || ctx._sessionOptions?.adapterId;
    const goal = snapshot?.taskGoal;
    if (!adapter || adapter === 'pi' || !goal ||
        !['working', 'reviewing', 'completed', 'paused', 'blocked', 'disabled'].includes(goal.status)) return;
    ctx._sessionOptions = goal.status === 'disabled'
      ? { ...ctx._sessionOptions, intent: '', mode: 'chat', goal: '', acceptance: '' }
      : { ...ctx._sessionOptions, intent: 'goal', mode: 'goal',
        goal: goal.objective || ctx._sessionOptions?.goal || '',
        acceptance: goal.acceptance ?? ctx._sessionOptions?.acceptance ?? '',
        budgetMinutes: goal.budgetMs / 60000, maxSteps: goal.maxSteps };
  }
  function _awaitBounded(promise, timeoutMs, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(label);
        error.code = 'SODUWORK_OPEN_TIMEOUT';
        reject(error);
      }, timeoutMs);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  let historyWait = null;
  const abandonedHistoryOpen = Symbol();

  function _dismissHistoryWait() {
    historyWait?.dismiss();
    historyWait = null;
  }

  // Option controls replace top-level selections. Compare their snapshot without
  // copying attachment bytes or serializing structured-cloneable IPC values.
  function sameArchiveOptions(snapshot, options = {}) {
    const keys = Object.keys(snapshot);
    return keys.length === Object.keys(options).length &&
      keys.every(key => Object.hasOwn(options, key) && Object.is(snapshot[key], options[key]));
  }

  function _openHistory(api, options, owner, current, previewRef, onPreviewDeferred) {
    _dismissHistoryWait();
    return new Promise((resolve, reject) => {
      let generation = 0, timer, notice;
      const originalOptions = { ...ctx._sessionOptions };
      const wait = { chatId: options.chatId, owner, pending: true, held: new Set(), dismiss };
      historyWait = wait;
      // A slow activation may outlast the selected model or access mode. In that
      // case keep the current selection and unsent draft on the original preview.
      function dismissIfStale() {
        if (current() && (!previewRef || ctx._ref === previewRef)) {
          if (!previewRef || sameArchiveOptions(originalOptions, ctx._sessionOptions)) return false;
          // Model labels may arrive after the text page. A read-only preview
          // does not depend on those labels, but must respect user selections.
          if (options.previewOnly && !ctx._sessionOptions.deviceModelSelected && !ctx._sessionOptions.deviceRuntimeSelected) {
            const { archivedModelName, modelName, modelProviderId } = ctx._sessionOptions;
            if (sameArchiveOptions({ ...originalOptions, archivedModelName, modelName, modelProviderId }, ctx._sessionOptions)) return false;
          }
          if (!options.previewOnly) {
            const message = '会话设置已变化，请重新发送';
            global.petSay?.(global.SoduWorkI18n?.translateText?.(message) || message);
          }
        }
        if (options.previewOnly) onPreviewDeferred?.();
        dismiss();
        return true;
      }

      function release(ref) {
        if (ref) Promise.resolve().then(() => {
          if (ref !== ctx._ref) return api.release?.(ref);
        }).catch(() => {});
      }
      function discard(reply) {
        if (!reply?.ok || !reply.ref || reply.ref === ctx._ref) return;
        const next = historyWait;
        // A retried IPC can receive the same main-process view handle. Let its
        // current consumer claim the handle before releasing obsolete replies.
        if (next?.owner === owner && next.chatId === options.chatId) {
          if (next.pending) { next.held.add(reply.ref); return; }
          if (reply.ref === next.acceptedRef) return;
        }
        release(reply.ref);
      }
      function finish(acceptedRef) {
        wait.pending = false;
        wait.acceptedRef = acceptedRef;
        clearTimeout(timer);
        for (const ref of wait.held) if (ref !== acceptedRef) release(ref);
        wait.held.clear();
        notice?.remove();
        notice = null;
      }
      function dismiss() {
        finish();
        resolve(abandonedHistoryOpen);
      }
      function cancel() {
        if (historyWait !== wait || !current()) return;
        dismiss();
        // A cancelled activation leaves the existing preview and its composer usable.
        if (previewRef) return;
        ctx._snap = { ...ctx._snap, openBlocked: true };
        show(true);
        notice?.querySelector('[data-history-open-retry]')?.focus();
      }
      function show(cancelled) {
        const panel = ctx._mount?.();
        const list = panel?.querySelector('#nchatList');
        if (!list?.ownerDocument) return;
        const doc = list.ownerDocument;
        list.querySelector('.nchat-opening')?.remove();
        const setLabel = (element, source, key = source) => {
          element.setAttribute('data-i18n', key);
          element.setAttribute('data-i18n-source', source);
          element.textContent = global.SoduWorkI18n?.t?.(key, source) || source;
        };
        const label = cancelled ? '已取消打开对话' : '仍在打开对话…';
        if (notice) { setLabel(notice.querySelector('[role=status]'), label); return; }
        notice = doc.createElement('div');
        notice.className = 'nchat-opening-status nchat-opening-actions';
        notice.setAttribute('data-history-open-wait', '');
        const status = doc.createElement('span');
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        const button = (attribute, label, action) => {
          const element = doc.createElement('button');
          element.type = 'button'; element.setAttribute(attribute, '');
          setLabel(element, label); element.onclick = action;
          notice.append(element);
        };
        setLabel(status, label);
        notice.append(status);
        if (!cancelled) button('data-history-open-cancel', '取消', cancel);
        button('data-history-open-retry', '重试', () => {
          if (historyWait !== wait || owner !== (ctx._draftOwnerScope?.() || '')) return;
          if (!cancelled && dismissIfStale()) return;
          if (cancelled || !sameArchiveOptions(originalOptions, ctx._sessionOptions)) {
            if (ctx._sessionId === options.chatId) void ctx.enter('', options.chatId, {...ctx._sessionOptions});
          } else if (current()) {
            request();
            setLabel(status, '正在打开对话…', 'chat.opening');
          }
        });
        (panel.querySelector('.nchat-content-area') || list).before(notice);
      }
      function request() {
        const turn = ++generation;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!wait.pending) return;
          if (options.previewOnly) { onPreviewDeferred?.('retry'); dismiss(); }
          else if (current()) show(false);
        }, ctx.OPEN_TIMEOUT_MS);
        Promise.resolve().then(() => api.open(options)).then(reply => {
          if (!wait.pending || turn !== generation) { discard(reply); return; }
          if (dismissIfStale()) { discard(reply); return; }
          if (reply?.ok === false && reply.code === 'WORKSPACE_RELOCATION_CANCELLED') { cancel(); return; }
          finish(reply?.ok && reply.ref);
          resolve(reply);
        }, error => {
          if (!wait.pending || turn !== generation) return;
          if (dismissIfStale()) return;
          finish(); reject(error);
        });
      }
      request();
    });
  }

  async function _ensure(chatId, previewRef = '', firstIntentId = '', firstAttemptId = firstIntentId, { previewOnly = false, onPreviewDeferred } = {}) {
    const detailsOnly = previewOnly && ctx._snap?.historyRecovery?.bodyMissing;
    if (previewOnly && (!previewRef || firstIntentId || !ctx._snap?.devicePage || ctx._snap.workOnly ||
        (ctx._snap.deviceLive && !detailsOnly))) return false;
    if (previewOnly && (ctx._openingTask || ctx._busy || ctx._sendPreflight || ctx._taskOpenPending ||
        global.WorkEntrySheet?.active?.())) {
      onPreviewDeferred?.();
      return false;
    }
    // Form-only conversations have persistent archives; the first ordinary message continues that session.
    chatId = chatId || ctx._sessionId || undefined;
    if (previewRef) {
      // A title-only page may read the original archive, never activate it.
      const relocating = ctx._sessionOptions?.relocateWorkspace && ctx._snap?.historyRecovery?.reasonCode === 'WORKSPACE_RELOCATION_REQUIRED';
      if (previewRef !== ctx._ref || chatId !== ctx._sessionId ||
          (!detailsOnly && !relocating && ctx._snap?.execution?.canContinueOnDevice !== true)) return false;
    } else if (ctx._ref) {
      if (chatId && String(chatId) !== String(ctx._sessionId)) return false;
      return true;
    }
    const epoch = ctx._viewEpoch;
    const owner = ctx._draftOwnerScope?.() || '';
    const scope = ctx._draftScopeEpoch;
    let task;
    const current = () => epoch === ctx._viewEpoch && owner === (ctx._draftOwnerScope?.() || '') &&
      (!previewOnly || scope === ctx._draftScopeEpoch) && (!task || ctx._openingTask === task);
    if (ctx._openingTask && ctx._openingEpoch === epoch && ctx._openingTask.ownerScope === owner &&
        ctx._openingTask.archiveTarget === (chatId || '') && (!chatId || sameArchiveOptions(ctx._openingTask.archiveOptions, ctx._sessionOptions)) &&
        ctx._openingTask.previewRef === previewRef && ctx._openingTask.firstIntentId === firstIntentId &&
        ctx._openingTask.firstAttemptId === firstAttemptId && ctx._openingTask.previewOnly === previewOnly) return ctx._openingTask;
    // Retain the requested archive even when its native handle cannot open.
    // A failed resume must never turn a later composer send into a fresh chat.
    if (chatId) {
      ctx._sessionId = String(chatId);
      if (!ctx._draftKey || ctx._draftKey === 'new' || ctx._draftKey === 'file-input') ctx._draftKey = String(chatId);
    }
    // Recovery must use this attempt's structured result, never a prior error.
    if (!previewOnly && ctx._snap) { delete ctx._snap.sessionOpenCode; delete ctx._snap.sessionNotFound; }
    if (!previewOnly) ctx._busy = true;
    ctx._openingEpoch = epoch;
    task = (async () => {
      if (ctx._snap?.workOnly && ctx._workCards?.ensureDraftSelectionSaved) {
        // Models can change while plugins or attachments are being prepared.
        // Confirm the latest draft choice immediately before opening its Agent.
        const draftId = ctx._sessionId;
        // A newly created task receipt is normally debounced. Persist it before
        // the main process verifies the draft's first task binding.
        if (ctx._sessionOptions.taskRef) {
          const saved = await ctx._workCards.flush?.({sessionId:draftId, taskId:ctx._sessionOptions.taskRef});
          if (saved?.stale || !current() || draftId !== ctx._sessionId) return false;
          if (saved?.ok === false) {
            ctx._fail('需求回执尚未保存', saved.reason || '工作卡片尚未确认写入会话，请重试');
            return false;
          }
        }
        if (!await ctx._workCards.ensureDraftSelectionSaved() || !current() || draftId !== ctx._sessionId) return false;
      }
      return _ensureOnce(chatId, epoch, owner, current, previewRef, firstIntentId, firstAttemptId, previewOnly, onPreviewDeferred);
    })();
    task.archiveTarget = chatId || ''; task.ownerScope = owner;
    task.previewRef = previewRef; task.firstIntentId = firstIntentId; task.firstAttemptId = firstAttemptId;
    task.previewOnly = previewOnly;
    if (chatId) task.archiveOptions = { ...ctx._sessionOptions };
    ctx._openingTask = task;
    try { return await task; }
    catch (error) {
      /* A native open can reject before it returns a structured {ok:false}
         reply (for example when IPC or a runner adapter fails).  The loading
         skeleton must never be the terminal state in that case.  Keep stale
         opens silent after a navigation, but turn a current failure into the
         same explicit, retryable UI used by structured open errors. */
      if (current() && !previewOnly) {
        const reason = String((error && error.message) || error || '');
        if (chatId && !previewRef) {
          const previousSnapshot = ctx._snap || {};
          ctx._snap = { ...previousSnapshot, openBlocked: true, sessionNotFound: false,
            sessionOpenCode: typeof error?.code === 'string' ? error.code : '',
            execution: previousSnapshot.execution ? { ...previousSnapshot.execution, modelRecovery: null } : previousSnapshot.execution };
        }
        ctx._fail('打不开对话', reason, null, error);
      }
      return false;
    }
    finally {
      if (ctx._openingTask === task) {
        ctx._openingTask = null;
        if (ctx._openingEpoch === epoch) {
          if (!previewOnly) ctx._busy = false;
          ctx._openingEpoch = -1;
        }
      }
    }
  }

  const recheckHistory = code => code === 'HISTORY_INCOMPLETE' || code === 'HISTORY_CONCURRENT_UPDATE';
  const staleHistory = code => recheckHistory(code) || code === 'HISTORY_PENDING_USER_TAIL_CHANGED';
  function retirePendingHistory(ref, api, reason, code = 'HISTORY_PENDING_USER_TAIL_CHANGED') {
    // Release the stale handle, keeping the historical identity and the editable
    // draft for the normal reopen action. The caller has checked its view and owner.
    ctx._off?.(); ctx._off = null; ctx._ref = '';
    void Promise.resolve().then(() => api?.release?.(ref)).catch(() => {});
    ctx._snap = { ...ctx._snap, openBlocked: true, sessionOpenCode: code,
      ...(staleHistory(code)
        ? { historyRecovery: { mode: 'device-history', reasonCode: code, reason } } : {}),
      execution: { ...ctx._snap?.execution, canContinueOnDevice: false } };
  }

  async function _ensureOnce(chatId, epoch, ownerScope = ctx._draftOwnerScope?.() || '', isCurrent, previewRef = '', firstIntentId = '', firstAttemptId = firstIntentId, previewOnly = false, onPreviewDeferred) {
    const current = () => epoch === ctx._viewEpoch && ownerScope === (ctx._draftOwnerScope?.() || '') && (!isCurrent || isCurrent());
    const previewSnapshot = previewRef && ctx._snap, previousListener = ctx._off;
    // A requirement editor can add a card without changing the conversation id.
    const cardState = () => JSON.stringify(ctx._workCards?.timeline?.(ctx._snap?.messages));
    const cards = previewOnly && cardState(), taskSeq = ctx._taskOpenSeq, taskSession = ctx._taskSession;
    const draftModel = ctx._historyDraftModel;
    if (draftModel && (draftModel.chatId !== chatId || draftModel.epoch !== epoch || draftModel.owner !== ownerScope))
      ctx._historyDraftModel = null;
    let attachedRef = '';
    const failOpen = (title, reason, failure) => {
      const failedRef = chatId ? attachedRef : ''; attachedRef = '';
      if (failedRef && typeof api?.release === 'function')
        void Promise.resolve().then(() => api.release(failedRef)).catch(() => {});
      if (!current()) return false;
      if (previewRef) {
        if (previewOnly && ctx._ref === previewRef) {
          if (failure?.retryable === true || failure?.code === 'HISTORY_CONCURRENT_UPDATE')
            onPreviewDeferred?.('retry');
          return false;
        }
        if (ctx._off !== previousListener) ctx._off?.();
        ctx._ref = previewRef; ctx._off = previousListener; ctx._snap = previewSnapshot;
        if (previewOnly) return false;
        // A newer archive check invalidates the preview's permission to continue.
        // Keep the transcript and unsent draft for the explicit reopen action.
        if (recheckHistory(failure?.code) && previewSnapshot.modelSelection?.name && !previewSnapshot.execution?.requirementPreview) {
          ctx._historyDraftModel = { chatId, epoch, owner: ownerScope, adapterId: ctx._sessionOptions.adapterId,
            selection: previewSnapshot.modelSelection };
        }
        if (previewSnapshot.execution?.canForkOnDevice && !previewSnapshot.cloudHandoff &&
            ['NATIVE_HISTORY_UNAVAILABLE', 'NATIVE_HISTORY_CHANGED', 'NATIVE_HISTORY_DIVERGED',
              'HISTORY_UNRESOLVED_TOOLS', 'HISTORY_INCOMPLETE', 'HISTORY_TOO_LARGE'].includes(failure?.code)) {
          // Preserve the attached preview and draft. Only another explicit
          // send may start a fresh chat after the native continuation failed.
          ctx._snap = { ...previewSnapshot, execution: { ...previewSnapshot.execution, canContinueOnDevice: false },
            historyRecovery: { mode: 'device-history', incomplete: true, reasonCode: 'HISTORY_INCOMPLETE', reason } };
        } else if (staleHistory(failure?.code))
          retirePendingHistory(previewRef, api, reason, failure.code);
      } else if (chatId) {
        const previousSnapshot = ctx._snap || {};
        ctx._ref = ''; ctx._sessionId = String(chatId);
        ctx._snap = { ...previousSnapshot, openBlocked: true,
          sessionNotFound: failure?.ok === false && failure.notFound === true,
          sessionOpenCode: typeof failure?.code === 'string' ? failure.code : '',
          execution: previousSnapshot.execution ? { ...previousSnapshot.execution, modelRecovery: null } : previousSnapshot.execution };
      }
      ctx._fail(title, reason, null, failure);
      return false;
    };
    const api = ctx._api();
    if (!api) return failOpen('这个版本的客户端还没接上本机 AI 内核');
    try {
      // Opening validates the selected runtime and permissions in the main
      // process. A separate serial probe delays model/policy preparation and
      // repeats CLI discovery; use the authoritative open result instead.
      const resumeAsOrdinary = ctx._sessionOptions.resumeAsOrdinary === true;
      const selected = ctx._sessionOptions;
      const pendingTail = previewSnapshot?.historyRecovery?.reasonCode === 'HISTORY_UNDISPATCHED_USER_TAIL';
      const expectedPendingUserDigest = pendingTail && previewSnapshot.historyRecovery.pendingUserDigest;
      if (pendingTail && !expectedPendingUserDigest) return failOpen('无法继续会话', '最后一条消息的发送状态已变化，请重新打开会话后确认。', {
        code: 'HISTORY_PENDING_USER_TAIL_CHANGED' });
      const requirementActivation = previewRef && previewSnapshot.execution?.requirementPreview === true;
      const passiveOpen = chatId && !previewRef && selected.passiveHistory && !ctx._snap?.workOnly &&
        !selected.taskRef && !selected.attachTask && !selected.requireTaskBinding && !selected.relocateWorkspace;
      // A private preview has labels only. Reopen the original under the
      // current account, never send its labels as portable session options.
      const activatingOwner = previewSnapshot?.execution?.ownerHistoryPreview === true;
      const readingDevice = previewSnapshot?.devicePage === true || activatingOwner;
      const replacement = activatingOwner && selected.ownerModelPick;
      const openOptions = previewOnly ? { chatId, historyIntent: 'view', previewOnly: true }
        : previewRef && selected.relocateWorkspace
        ? { chatId, relocateWorkspace: true }
        : readingDevice
        ? { chatId, historyIntent: 'view',
          ...(replacement ? { ownerModelRef: previewRef, modelName: replacement.name, modelProviderId: replacement.providerId } : {}),
          ...(selected.restoreRef ? { restoreRef: selected.restoreRef } : {}) }
        : requirementActivation
        ? { ...selected, chatId, taskSession: true, requireTaskBinding: Boolean(selected.taskRef) }
        : passiveOpen ? { chatId, historyIntent: 'view', ...(selected.restoreRef ? { restoreRef: selected.restoreRef } : {}) }
        : previewRef
        ? { chatId, historyIntent: 'continue', adapterId: selected.adapterId, modelName: selected.modelName,
          ...(selected.modelProviderId ? { modelProviderId: selected.modelProviderId } : {}),
          ...(expectedPendingUserDigest ? { expectedPendingUserDigest } : {}),
          ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
          ...(selected.thinkingLevel ? { thinkingLevel: selected.thinkingLevel } : {}),
          accessMode: selected.accessMode || 'standard' }
        : chatId
        ? { ...selected, chatId, ...(!ctx._snap?.workOnly && !selected.relocateWorkspace && !selected.attachTask && !selected.taskRef ? { historyIntent: 'view' } : {}),
          requireTaskBinding: !resumeAsOrdinary && Boolean(selected.taskRef) }
        : { ...ctx._sessionOptions };
      delete openOptions.passiveHistory;
      // A task attached after the form was opened has its own confirmation
      // scope. A new-chat receipt is valid only for an ordinary first send.
      if (ctx._snap?.workOnly && (openOptions.taskRef || openOptions.taskSession || openOptions.automationId)) {
        delete openOptions.accessDraftId;
        delete openOptions.accessConsentId;
      }
      let got;
      if (chatId && !firstIntentId) {
        got = await _openHistory(api, openOptions, ownerScope, current, previewRef, onPreviewDeferred);
        if (got === abandonedHistoryOpen) return false;
      } else {
        let openTimedOut = false;
        const openPromise = Promise.resolve().then(() => firstIntentId ? api.attachFirstSend(firstIntentId, firstAttemptId) : api.open(openOptions));
        // If the main process eventually finishes after the renderer has shown a
        // timeout, release the late handle instead of leaking a detached runtime.
        openPromise.then((late) => {
          if (!openTimedOut || !late || !late.ok || !late.ref || late.ref === ctx._ref || typeof api.release !== 'function') return;
          Promise.resolve(api.release(late.ref)).catch(() => {});
        }).catch(() => {});
        try {
          got = await _awaitBounded(openPromise, openOptions.accessMode === 'full' ? 10 * 60 * 1000 : ctx.OPEN_TIMEOUT_MS, '执行底座响应超时');
        } catch (error) {
          openTimedOut = error && error.code === 'SODUWORK_OPEN_TIMEOUT';
          if (openTimedOut) {
            return failOpen('打开对话超时', '执行底座超过 30 秒没有响应，请重试', error);
          }
          throw error;
        }
      }
      if (!current()) {
        if (got && got.ok && got.ref && got.ref !== ctx._ref && typeof api.release === 'function') await api.release(got.ref);
        return false;
      }
      if (got?.applicationOpened) return false; // Foreground navigation returned to the owning app.
      if (!got || !got.ok) {
        const reason = String(got && got.reason || '');
        const missing = Boolean(got && got.notFound === true);
        if (chatId && missing && !previewRef) {
          // A deleted archive must not remain as a clickable stale sidebar row,
          // and its requirement bindings must not hijack the next open attempt.
          if (global.WorkspaceShell && typeof WorkspaceShell.removeChat === 'function') {
            WorkspaceShell.removeChat(chatId);
          }
          if (global.ChatCollaborationStore) {
            const boundTaskId = String(ctx._sessionOptions.taskRef || '').trim();
            if (boundTaskId && typeof ChatCollaborationStore.removeTask === 'function') {
              ChatCollaborationStore.removeTask(chatId, boundTaskId);
            } else if (typeof ChatCollaborationStore.remove === 'function') {
              ChatCollaborationStore.remove(chatId);
            }
          }
        }
        return failOpen('\u5f00\u4e0d\u4e86\u5bf9\u8bdd', reason, got);
      }
      const openedRef = String(got.ref || '').trim();
      const openedSessionId = String(got.sessionId || chatId || '').trim();
      // Keep the authorized owner's preview when the saved model cannot
      // start. A new picker choice can retry the native open without copying
      // permissions from the preview or submitting the pending message.
      if (activatingOwner && got.modelUnavailable && got.localReplica && openedSessionId === chatId) {
        if (openedRef && openedRef !== previewRef) await api.release?.(openedRef);
        if (!current() || ctx._ref !== previewRef) return false;
        ctx._sessionOptions.ownerModelUnavailable = true;
        ctx._render();
        global.petSay?.(global.SoduWorkI18n?.translateText?.('当前模型不可用，请选择可用模型。') || '当前模型不可用，请选择可用模型。');
        return false;
      }
      // A failed or late preview must not erase the readable page, move the
      // user back to the latest turn, or take over an explicit send.
      const scroll = previewOnly && ctx._mount?.()?.querySelector?.('#nchatScroll');
      const follow = scroll?.__soduworkScrollFollow?.follow;
      const deferred = previewOnly && (follow === false || (follow !== true && scroll?.querySelector?.('.nchat-archive')) ||
          !ctx._snap?.devicePage || ctx._snap.messages !== previewSnapshot.messages || ctx._sessionId !== chatId ||
          ctx._sendPreflight || ctx._busy || ctx._taskOpenPending || global.WorkEntrySheet?.active?.() ||
          ctx._taskOpenSeq !== taskSeq || ctx._taskSession !== taskSession || cardState() !== cards);
      if (previewOnly && (deferred || got.localReplica !== true || got.snapshot?.execution?.readOnly !== true ||
          !got.snapshot?.messages?.length || got.snapshot.historyRecovery?.bodyMissing)) {
        if (deferred) onPreviewDeferred?.();
        else if (got.snapshot?.historyRecovery?.retryable === true) onPreviewDeferred?.('retry');
        if (openedRef && openedRef !== previewRef) await api.release?.(openedRef);
        return false;
      }
      if (previewRef && (openedRef === previewRef || openedSessionId !== chatId || !got.sessionId ||
          (activatingOwner && got.snapshot?.execution?.canContinueOnDevice) ||
          (!readingDevice && (got.localReplica || got.snapshot?.execution?.readOnly)))) {
        if (openedRef && openedRef !== previewRef) await api.release?.(openedRef);
        return failOpen('无法继续会话', got.snapshot?.historyRecovery?.reason || '这条历史当前仅可查看');
      }
      if (!openedRef || !openedSessionId) {
        if (openedRef && typeof api.release === 'function') await api.release(openedRef);
        return failOpen('开不了对话', '执行底座没有返回有效的会话标识', {code:'INVALID_SESSION_REPLY'});
      }
      ctx._ref = openedRef;
      attachedRef = openedRef;
      ctx._sessionId = openedSessionId;
      if (chatId) global.LocalChatFork?.reopen(openedSessionId, ctx);
      if (ctx._draftKey === 'new' || ctx._draftKey === 'file-input' || !ctx._draftKey) ctx._draftKey = openedSessionId;
      if (!chatId) {
        const draftIds = Array.isArray(ctx._pendingLibraryIds) ? ctx._pendingLibraryIds.slice() : [];
        ctx._pendingLibraryIds = [];
        if (draftIds.length && typeof ctx._associateDraftLibrarySources === 'function') {
          ctx._associateDraftLibrarySources(draftIds);
        }
      }
      /* Associate project-created conversations immediately with that project. */
      if (!firstIntentId && !chatId && ctx._sessionOptions.sidebarProjectId && global.WorkspaceShell?.fileChatInProject) {
        try {
          WorkspaceShell.fileChatInProject(openedSessionId, String(ctx._sessionOptions.sidebarProjectId),
            { id: openedSessionId });
        } catch (_) { /* Sidebar grouping failure must not invalidate the conversation. */ }
      }
      if (global.ChatWorkbenchAnnotations) ChatWorkbenchAnnotations.render();
      if (global.PluginDebugCard) PluginDebugCard.restore({ ref: ctx._ref });
      // A failed historical task attach can still return persisted task bindings.
      // A user clicking “重新打开会话” asked to continue the transcript as an
      // ordinary chat; do not silently reactivate those bindings on this retry.
      const expectedTaskId = resumeAsOrdinary ? '' : String(ctx._sessionOptions.taskRef || '').trim();
      // A task badge on a shared transcript describes past work. It must not
      // restore a cached queue or an earlier user's review when the chat opens.
      const ordinaryHistory = resumeAsOrdinary || got.sharedOnDevice === true;
      const serverTaskRows = ordinaryHistory ? [] : (Array.isArray(got.taskBindings) ? got.taskBindings :
        (Array.isArray(got.taskIds) ? got.taskIds.map((taskId) => ({ taskId })) :
          (got.taskId ? [{ taskId: got.taskId, title: got.taskTitle }] : [])));
      const serverTaskIds = new Set(serverTaskRows.map((row) =>
        String(row && (row.taskId || row.id) || '').trim()).filter(Boolean));
      if (expectedTaskId && chatId && !serverTaskIds.has(expectedTaskId) && !ctx._sessionOptions.attachTask) {
        attachedRef = '';
        if (got.ref && typeof api.release === 'function') await api.release(got.ref);
        const reason = '\u627e\u5230\u7684\u4f1a\u8bdd\u6ca1\u6709\u7ed1\u5b9a\u8fd9\u9879\u4efb\u52a1';
        ctx._taskOpenError = reason;
        // _paintOpening() has already replaced the transcript while an archive
        // is being resumed. Always switch that placeholder to a terminal error;
        // returning here without a snapshot leaves the UI loading forever.
        return failOpen('\u6253\u5f00\u4e0d\u4e86\u5bf9\u8bdd', reason, {code:'TASK_BINDING_MISMATCH'});
      }
      let openedSnapshot = { ...(got.snapshot || {}), ...(got.requirementContext ? {requirementContext: got.requirementContext} : {}) };
      if (chatId && ctx._isEmptyStalledSnapshot(openedSnapshot)) {
        attachedRef = '';
        if (got.ref && typeof api.release === 'function') await api.release(got.ref);
        const reason = '\u539f\u534f\u4f5c\u4f1a\u8bdd\u5df2\u5931\u53bb\u54cd\u5e94';
        ctx._taskOpenError = reason;
        // A stale task archive can return an empty running snapshot. Do not
        // leave the opening skeleton mounted after releasing the runtime.
        return failOpen('\u6253\u5f00\u4e0d\u4e86\u5bf9\u8bdd', reason, {code:'SESSION_STALLED'});
      }
      ctx._boundFromServer = expectedTaskId ? serverTaskIds.has(expectedTaskId) : serverTaskIds.size > 0;
      ctx._model = got.model;
      ctx._snap = openedSnapshot;
      if (chatId && !firstIntentId) global.ChatWorkbench?.restoreConversation?.(openedSnapshot, Boolean(previewRef));
      global.SoduWorkQuotaNotice?.modelChanged?.(openedSnapshot.modelSelection?.model || got.model,
        got.adapterId || openedSnapshot.adapterId || ctx._sessionOptions.adapterId || 'pi', ctx._mount?.());
      ctx._rememberConversationSnapshot(ctx._sessionId || chatId, ctx._snap);
      if (chatId && String(chatId) !== String(ctx._sessionId || '')) ctx._rememberConversationSnapshot(chatId, ctx._snap);
      if (got.goal) ctx._sessionOptions = { ...ctx._sessionOptions, ...got.goal };
      if (ctx._snap?.taskGoal) _syncRunnerTaskGoal();
      // Restore the session purpose persisted by the main process rather than reverting acceptance sessions to execution mode.
      ctx._sessionOptions = { ...ctx._sessionOptions, acceptanceSession: Boolean(got.acceptanceSession),
        /*
         * Same-person acceptance temporarily borrows an execution session without persisting it as
         * a dedicated acceptance session. Clear the temporary marker once a fallback session
         * receives persistent acceptance context.
         */
        acceptanceExecutionSession: got.acceptanceSession ? false : ctx._sessionOptions.acceptanceExecutionSession === true,
        acceptanceMode: got.acceptanceSession?.acceptanceMode || ctx._sessionOptions.acceptanceMode || 'manual',
        approvalId: got.acceptanceSession?.approvalId || ctx._sessionOptions.approvalId || '',
        acceptanceAttachmentIds: got.acceptanceSession?.acceptanceAttachmentIds
          ? got.acceptanceSession.acceptanceAttachmentIds.slice()
          : (ctx._sessionOptions.acceptanceExecutionSession ? (ctx._sessionOptions.acceptanceAttachmentIds || []).slice() : []) };
      if (got.snapshot?.cloudHandoff?.phase === 'committed') ctx._sessionOptions = { ...ctx._sessionOptions, intent: '', goal: '' };
      ctx._sessionOptions = { ...ctx._sessionOptions, adapterId: got.adapterId || openedSnapshot.adapterId || ctx._sessionOptions.adapterId || 'pi',
        displayName: got.displayName || openedSnapshot.displayName || '', accessControl: got.accessControl || openedSnapshot.accessControl };
      if (openedSnapshot.execution?.canContinueOnDevice === true) {
        // Use only choices confirmed by this preview; discard options from the previous chat.
        const taskOptions = openedSnapshot.execution.requirementPreview ? {
          taskSession: serverTaskIds.size > 0,
          projectId: got.requirementContext?.projectId || '', repoId: got.requirementContext?.repoId || '',
          acceptanceSession: Boolean(got.acceptanceSession), acceptanceMode: got.acceptanceSession?.acceptanceMode,
          approvalId: got.acceptanceSession?.approvalId || '', acceptanceAttachmentIds: got.acceptanceSession?.acceptanceAttachmentIds || [],
        } : {};
        // Keep the unsent draft's model on this preview only. The main process
        // validates its provider again when the user explicitly sends.
        const keepModel = passiveOpen && resumeAsOrdinary && ctx._historyDraftModel === draftModel && draftModel?.chatId === openedSessionId &&
          draftModel.adapterId === ctx._sessionOptions.adapterId && !openedSnapshot.execution.requirementPreview;
        const modelSelection = keepModel ? draftModel.selection : openedSnapshot.modelSelection;
        if (keepModel) ctx._snap = { ...ctx._snap, modelSelection };
        ctx._historyDraftModel = null;
        const effort = openedSnapshot.thinking?.level;
        ctx._sessionOptions = { ...taskOptions,
          // A passive recheck may retain a restriction, never a previous grant.
          ...(passiveOpen && resumeAsOrdinary && selected.accessMode === 'readonly' ? { accessMode: 'readonly' } : {}),
          adapterId: ctx._sessionOptions.adapterId,
          archivedModelName: openedSnapshot.modelSelection?.name || '',
          modelName: modelSelection?.name || '',
          modelLabel: modelSelection?.model?.label || '',
          modelProviderId: modelSelection?.providerId || modelSelection?.model?.providerId || '',
          ...(effort && ctx._sessionOptions.adapterId === 'codex' ? { reasoningEffort: effort } : {}) };
      }
      const activatedPreview = readingDevice && openedSnapshot.execution?.canContinueOnDevice;
      const passiveDeviceSnapshot = activatedPreview && (openedSnapshot.devicePage === true || openedSnapshot.localReplica === true);
      if (passiveDeviceSnapshot && !openedSnapshot.execution.requirementPreview && !openedSnapshot.execution.ownerHistoryPreview) {
        // Only carry choices made in this composer. A device badge can
        // preserve a restriction, never grant additional access.
        const draft = ctx._sessionOptions;
        if (selected.deviceRuntimeSelected) {
          draft.adapterId = selected.adapterId;
          draft.archivedModelName = '';
          if (passiveDeviceSnapshot || !ctx._snap?.adapterId)
            ctx._snap = { ...ctx._snap, adapterId: draft.adapterId };
          if ((passiveDeviceSnapshot || !ctx._snap?.displayName) && selected.displayName)
            ctx._snap = { ...ctx._snap, displayName: selected.displayName };
        }
        if (selected.adapterId === draft.adapterId) {
          if (selected.deviceModelSelected) draft.deviceModelSelected = true;
          if (selected.deviceRuntimeSelected || selected.deviceModelSelected) {
            draft.modelName = selected.modelName || '';
            draft.modelLabel = selected.modelLabel || '';
            draft.modelProviderId = selected.modelProviderId || '';
            if ((passiveDeviceSnapshot || !ctx._snap?.modelSelection?.name) && previewSnapshot.modelSelection) {
              ctx._model = previewSnapshot.modelSelection.model || null;
              ctx._snap = { ...ctx._snap, modelSelection: previewSnapshot.modelSelection };
            }
            delete draft.reasoningEffort;
          }
          for (const name of ['reasoningEffort', 'thinkingLevel'])
            if (selected[name]) draft[name] = selected[name];
        }
        const permission = openedSnapshot.execution.continuationAccess;
        if (selected.accessMode === 'readonly' ||
            (permission?.adapterId === draft.adapterId && permission.mode === 'readonly')) draft.accessMode = 'readonly';
        else if (selected.accessMode === 'standard') draft.accessMode = 'standard';
        else if (previewSnapshot.previewAccessMode === 'readonly') draft.accessMode = 'readonly';
      } else if (readingDevice) {
        // An owner preview can arrive after a picker change on the text page.
        // Attach the verified details, but keep the draft separate from the
        // archive's execution settings until a user action reopens the runtime.
        if (previewOnly && openedSnapshot.execution?.ownerHistoryPreview &&
            (selected.deviceModelSelected || selected.deviceRuntimeSelected || selected.accessMode)) {
          ctx._sessionOptions.ownerPendingChoice = {
            adapterId: selected.adapterId, displayName: selected.displayName,
            deviceRuntimeSelected: selected.deviceRuntimeSelected,
            deviceModelSelected: selected.deviceModelSelected,
            modelName: selected.modelName, modelProviderId: selected.modelProviderId || '',
            selection: previewSnapshot.modelSelection,
            accessMode: ['readonly', 'standard'].includes(selected.accessMode) ? selected.accessMode : '',
          };
        } else {
          if (activatingOwner && selected.ownerPendingChoice && !openedSnapshot.localReplica) {
            // Opening a picker can activate the native handle before Send.
            // Dismissing that picker does not confirm a different permission.
            ctx._pendingOwnerCheck = { ref: openedRef, epoch, owner: ownerScope, requested: selected.ownerPendingChoice };
          }
          if ((replacement || selected.ownerPendingChoice) && !openedSnapshot.localReplica) ctx._choices?.clear();
          delete ctx._sessionOptions.ownerPendingChoice;
        }
        delete ctx._sessionOptions.ownerModelUnavailable;
        delete ctx._sessionOptions.ownerModelPick;
        delete ctx._sessionOptions.deviceRuntimeSelected;
        delete ctx._sessionOptions.deviceModelSelected;
        delete ctx._sessionOptions.accessMode;
      }
      if (chatId && openedSnapshot.execution?.canContinueOnDevice) {
        if (!readingDevice && !draftModel) ctx._choices?.restore();
      } else if (chatId && !openedSnapshot.localReplica && !openedSnapshot.execution?.readOnly &&
          (selected.deviceModelSelected || selected.accessMode) && !readingDevice && previewRef) {
        ctx._choices?.clear();
      }
      if (ordinaryHistory) {
        // The marker is renderer-only and must never leak into the persisted
        // goal/task session options after the ordinary archive is reopened.
        const ordinaryOptions = { ...ctx._sessionOptions };
        delete ordinaryOptions.resumeAsOrdinary;
        delete ordinaryOptions.taskSession;
        delete ordinaryOptions.taskRef;
        delete ordinaryOptions.taskTitle;
        delete ordinaryOptions.requireTaskBinding;
        if (got.sharedOnDevice) {
          for (const field of ['projectId', 'repoId', 'task', 'acceptanceSession', 'acceptanceExecutionSession',
            'approvalId', 'acceptanceAttachmentIds', 'acceptanceMode']) delete ordinaryOptions[field];
        }
        ctx._sessionOptions = ordinaryOptions;
      }
      ctx._wd = { dir: got.cwd || '', name: got.workspaceName || ctx._sessionOptions.workspaceLabel || '工作区' };
      ctx._mode = got.mode || ctx._mode;
      ctx._sessionCaps = got.capabilities || ctx._sessionCaps;
      ctx._sessionInputs = got.inputAttachments || ctx._sessionInputs;
      const taskPreview = openedSnapshot.execution?.requirementPreview === true;
      const savedTasks = taskPreview && global.ChatCollaborationStore?.get?.(ctx._sessionId);
      const savedById = new Map((savedTasks?.tasks || []).map(task => [task.taskId, task]));
      const removedIds = new Set(savedTasks?.removedQueueTaskIds || []);
      serverTaskRows.forEach((row) => {
        const id = String(row && (row.taskId || row.id) || '').trim();
        if (!id) return;
        const cached = savedById.get(id);
        const label = row.title || row.taskTitle || cached?.title || (id === expectedTaskId ? ctx._sessionOptions.taskTitle : '当前协作需求');
        ctx._bindCollaborationTask(id, label, { persist: false, passive: true,
          ...(taskPreview ? {preview:true, queueRemoved:removedIds.has(id), taskMeta:{...cached, ...row, taskId:id}} : {}) });
      });
      const serverActive = ordinaryHistory ? '' : String(got.activeTaskId || expectedTaskId || got.taskId || '').trim();
      if (serverActive && ctx._collabTasks.has(serverActive)) ctx._selectCollabTask(serverActive, { keepPicker: true, preview:taskPreview });
      const shouldRestoreCollaboration = !ordinaryHistory && Boolean(
        ctx._sessionOptions.taskSession || expectedTaskId || serverTaskIds.size || serverActive,
      );
      if (shouldRestoreCollaboration && !openedSnapshot.localReplica)
        ctx._restoreCollaboration(ctx._sessionId, expectedTaskId || serverActive);
      const activeRef = ctx._ref;
      const readingRecent = passiveOpen && !selected.restoreRef && api.settledHistoryCopy && global.WorkspaceHost?.open;
      const composerInput = () => ctx._mount?.()?.querySelector?.('#nchatInput');
      const initialInput = readingRecent ? composerInput() : null;
      const initialEdit = initialInput?.dataset?.editRevision;
      let checkedSettledCopy = false;
      function openSettledCopy() {
        if (!initialInput || checkedSettledCopy) return;
        const canNavigate = () => epoch === ctx._viewEpoch && ownerScope === (ctx._draftOwnerScope?.() || '') &&
          ctx._ref === activeRef && ctx._sessionId === openedSessionId && composerInput() === initialInput &&
          initialInput.checkVisibility?.() !== false &&
          ctx._snap?.cloudHandoff?.workflow === true && ctx._snap.cloudHandoff.canOpenHistoryCopy === true &&
          !ctx._snap.deliveryPending && !ctx._snap.cloudHandoff.pendingApprovals && !ctx._snap.cloudHandoff.pendingMessages &&
          !initialInput?.value && initialInput?.dataset?.editRevision === initialEdit &&
          !ctx._messageAttachments?.has?.() && ctx._sendState !== 'sending';
        if (!canNavigate()) return;
        checkedSettledCopy = true;
        // Keep a formal task entry on its live receipt. From Recent, open the
        // ordinary chat only after the main process has captured that exact run.
        void Promise.resolve().then(() => api.settledHistoryCopy(activeRef)).then(reply => {
          if (reply?.ok && reply.chatId && canNavigate())
            return global.WorkspaceHost.open('create', { tab: 'chat', chatId: reply.chatId, chatTitle: got.title || '' });
        }).catch(() => {});
      }
      if (global.ChatChrome) {
        if (got.title) ChatChrome.resume(got.title);
        else if (ctx._pending && !firstIntentId) ChatChrome.begin(ctx._pending);
      }
      if (global.ChatChrome) ChatChrome.identify(got.sessionId);
      if (global.WorkIntent) WorkIntent.showGoal(ctx._mount(), got.goal || ctx._sessionOptions, 'nchat');
      ctx._paintBar();
      let liveScanPending = false, liveScanDirty = false;
      function refreshLiveOutputs() {
        if (liveScanPending) { liveScanDirty = true; return; }
        liveScanPending = true;
        setTimeout(async () => {
          const current = () => activeRef === ctx._ref && epoch === ctx._viewEpoch &&
            (ctx._snap?.status === 'streaming' || ctx._snap?.execution?.running);
          liveScanDirty = false;
          try { if (current()) await ctx._pullOuts(0, true); }
          finally {
            liveScanPending = false;
            if (liveScanDirty && current()) refreshLiveOutputs();
          }
        }, 150);
      }
      // The session listener outlives the composer. Only retain a flag.
      const followUpGuard = firstIntentId && ctx._sendPreflight?.followUpGuard;
      const handleEvent = (p, effects) => {
        if (!p || p.ref !== activeRef || activeRef !== ctx._ref || epoch !== ctx._viewEpoch) return;
        if (Array.isArray(p?.events)) {
          const batchEffects = { before: ctx._snap };
          for (const event of p.events) {
            try { handleEvent({ ...p, ...event, events: undefined }, batchEffects); } catch (_) {}
          }
          if (batchEffects.proposal) ctx._maybeProposal(ctx._snap);
          if (batchEffects.outputs) ctx._pullOuts();
          else if (batchEffects.liveOutputs) refreshLiveOutputs();
          if (batchEffects.history) ctx.refreshHistory();
          return;
        }
        if (followUpGuard && p.submissionId === firstAttemptId &&
            (p.kind === 'error' || p.kind === 'turn-queue-cancelled')) followUpGuard.cancelled = true;
        const eventTaskId = String(p.taskId || p.task_id || (p.scope || {}).taskId || '').trim();
        let eventEntry = eventTaskId ? ctx._collabTasks.get(eventTaskId) : null;
        if (eventTaskId && !eventEntry) {
          ctx._bindCollaborationTask(eventTaskId, p.taskTitle || '当前协作需求', { persist: false, pendingSend:false });
          eventEntry = ctx._collabTasks.get(eventTaskId);
        }
        const eventController = eventEntry && eventEntry.controller;
        if (eventController && !eventEntry.nativeTurn) {
          eventController.applyEvent(Object.assign({}, p, {
            conversationId: ctx._sessionId, taskId: eventTaskId,
            runId: p.runId || p.run_id || (ctx._snap && ctx._snap.execution &&
              (ctx._snap.execution.runId || ctx._snap.execution.run_id)),
          }));
          const taskState = eventController.snapshot ? eventController.snapshot() : {};
          const taskStatus = ctx._collabStatus(taskState.status || (taskState.execution || {}).status);
          if (eventEntry && ctx._collabTerminal.has(taskStatus)) {
            ctx._setCollabEntryStatus(eventEntry, taskStatus, taskStatus === 'completed' ? 'complete' : 'failed');
          }
        }
        if (p.kind === 'artifact-capture-error') {
          const warning = p.snapshot?.artifactCaptureWarning || p.reason || '部分成果尚未保存到会话档案，请保留原工作目录';
          global.petSay?.(global.SoduWorkI18n?.translateText?.(warning) || warning);
          if (effects) effects.outputs = true; else ctx._pullOuts();
        }
        if (!p.snapshot) return;
        if (p.kind === 'media-artifact-error') {
          if (typeof petSay === 'function') {
            petSay('视频已由模型生成，但保存到本机失败：' + String(p.reason || '请稍后重试'));
          }
          if (effects) effects.outputs = true; else ctx._pullOuts();
        }
        if (p.kind === 'error') {
          if (p.snapshot) {
            ctx._snap = ctx._choices?.merge(p.snapshot) || p.snapshot;
            if (ctx._snap?.taskGoal) _syncRunnerTaskGoal();
            ctx._rememberConversationSnapshot(ctx._sessionId, ctx._snap);
          }
          if (eventEntry) ctx._setCollabEntryStatus(eventEntry, 'failed', 'failed');
          const canRestore = p.retrySafe === true || Boolean(global.SoduWorkQuota?.detail(p)) || global.ChatPluginMention &&
            ChatPluginMention.retryableGrantFailure(p);
          const submittedDraft = ctx._submissionDrafts.get(p.submissionId);
          const permanentPluginAuthorization = Boolean(p.pluginAuthorization &&
            ['missing', 'readOnlyConflicts', 'unsupported'].some(key =>
              Array.isArray(p.pluginAuthorization[key]) && p.pluginAuthorization[key].length));
          const retryDraft = canRestore || submittedDraft?.requirement || permanentPluginAuthorization
            ? (submittedDraft || null) : null;
          if (retryDraft?.requirement) {
            retryDraft.requirement.deliveryState = 'failed';
            ctx._retainFailedConversationDraft(ctx._draftKeyForCurrentSession(), retryDraft, p.reason || '需求执行失败');
          } else if (retryDraft?.firstSendRetry && (p.notSent === true || p.retrySafe === true &&
              ['plugin-validation', 'plugin-grant', 'skill-selection', 'image-input'].includes(p.failureKind))) {
            ctx._retainFailedConversationDraft(ctx._draftKeyForCurrentSession(), retryDraft, p.reason);
          }
          if (p.submissionId) ctx._submissionDrafts.delete(p.submissionId);
          ctx._fail('这一轮没跑成', p.reason || '执行底座返回错误', retryDraft, p);
          if (p.snapshot.execution?.turnQueue?.failure?.checkedDrafts?.length) {
            if (effects) effects.outputs = true; else ctx._pullOuts();
          }
          if (effects) effects.history = true; else ctx.refreshHistory();
          return;
        }
        if (p.submissionId && (p.kind === 'settled' || p.kind === 'turn-queue-cancelled')) {
          ctx._submissionDrafts.delete(p.submissionId);
        }
        const before = ctx._snap;
        const was = ctx._lastStatus;
        ctx._snap = ctx._choices?.merge(p.snapshot) || p.snapshot;
        if (ctx._snap?.taskGoal) _syncRunnerTaskGoal();
        openSettledCopy();
        ctx._rememberConversationSnapshot(ctx._sessionId, ctx._snap);
        ctx._lastStatus = ctx._snap && ctx._snap.status;
        if (p.kind === 'settled' || was === 'streaming' && ctx._lastStatus === 'idle') {
          global.ChatDeliveries?.settled(ctx._ref);
          if (ctx._lastStatus === 'idle' && !ctx._snap.execution?.turnQueue?.failure) global.SoduWorkQuotaNotice?.refreshIfBlocked();
        }
        if (ctx._snap.execution && ctx._snap.execution.visible === false) {
          ctx._sessionOptions = { ...ctx._sessionOptions, intent: '', mode: 'chat', goal: '', acceptance: '' };
        }
        ctx._scheduleRender();
        if (effects) effects.proposal = true; else ctx._maybeProposal(ctx._snap);
        if (global.ChatOutputLinks ? ChatOutputLinks.shouldRefresh(p, before) :
            was === 'streaming' && ctx._lastStatus !== 'streaming') {
          if (effects) { effects.outputs = true; effects.history = true; }
          else { ctx._pullOuts(); ctx.refreshHistory(); }
        } else if (global.ChatOutputLinks?.liveFilesChanged?.(p, effects?.before || before)) {
          if (effects) effects.liveOutputs = true; else refreshLiveOutputs();
        }
      };
      ctx._off = (api.onEventBatch || api.onEvent)(handleEvent);
      ctx._render();
      openSettledCopy();
      if (!activatedPreview && !openedSnapshot.execution?.requirementPreview && typeof api.snapshot === 'function') {
        const initialSnapshot = ctx._snap;
        (async () => {
          try {
            const latest = await api.snapshot(activeRef);
            if (epoch !== ctx._viewEpoch || ownerScope !== (ctx._draftOwnerScope?.() || '') ||
                activeRef !== ctx._ref || ctx._snap !== initialSnapshot) return;
            if (latest && latest.ok && latest.snapshot) {
              ctx._snap = ctx._choices?.merge(latest.snapshot) || latest.snapshot;
              openSettledCopy();
              if (chatId && !firstIntentId && !ctx._pending && !openedSnapshot.messages?.length && !openedSnapshot.history?.totalMessages)
                global.ChatWorkbench?.restoreConversation?.(ctx._snap, Boolean(previewRef));
              if (ctx._snap?.taskGoal) _syncRunnerTaskGoal();
              ctx._rememberConversationSnapshot(ctx._sessionId, ctx._snap);
              ctx._render();
              // The turn can settle between opening the handle and subscribing.
              // The opening scan may already have returned an empty workspace.
              if (global.ChatOutputLinks?.shouldRefresh?.({ kind: 'snapshot', snapshot: ctx._snap }, initialSnapshot))
                void ctx._pullOuts();
            }
          } catch (e) { /* Live events continue; a failed refresh must not hide history. */ }
        })();
      }
      if ((got.capabilityWarnings || []).length && typeof petSay === 'function') {
        petSay(got.capabilityWarnings[0]);
      }
      if ((got.attachmentWarnings || []).length && typeof petSay === 'function') {
        petSay(got.attachmentWarnings[0]);
      }
      ctx._pullOuts();                      // Restore files created earlier in a resumed conversation.
      if (!got.localReplica) ctx.refreshHistory();
      if (previewRef) {
        try { previousListener?.(); } catch (_) { /* The completed switch no longer needs the preview listener. */ }
        if (previewRef !== openedRef) void Promise.resolve(api.release?.(previewRef)).catch(() => {});
      }
      if ((!chatId || previewRef) && !ctx._snap?.cloudHandoff) ctx._bindHistoryReading?.(ctx._sessionId, ownerScope);
      return true;
    } catch (e) {
      if (previewOnly && !e?.code && current()) onPreviewDeferred?.('retry');
      return failOpen('开对话时出错', String((e && e.message) || e), e);
    }
  }

  /* Retry a historical archive after a failed attach.  The archive is still
   * readable, but a stale taskRef/requireTaskBinding from the original entry can
   * block opening the ordinary conversation on the current device.  Retrying as
   * a normal chat keeps the persisted transcript and never dispatches the task;
   * any later task execution still goes through the normal server-side checks. */
  async function _retryOpenChat() {
    const chatId = String(ctx._sessionId || '').trim();
    if (!chatId || (ctx._ref && !global.ChatStatus?.canReopenHistory?.(ctx._snap))) return Boolean(ctx._ref);
    if (ctx._openingTask) return Boolean(await ctx._openingTask);
    // Keep a verified transcript attached when the user cancels folder selection.
    const relocationPreview = ctx._ref && ctx._snap.historyRecovery.reasonCode === 'WORKSPACE_RELOCATION_REQUIRED';
    if (ctx._ref && !relocationPreview) retirePendingHistory(ctx._ref, ctx._api(), ctx._snap.historyRecovery.reason, 'HISTORY_INCOMPLETE');
    const previous = ctx._sessionOptions || {};
    // An unreadable archive may still be a work-only draft. Restore its cards
    // and saved selection before deciding whether an Agent needs to open.
    if (ctx._snap?.sessionOpenCode === 'WORK_CARDS_BLOCKED') {
      return Boolean(await ctx.enter('', chatId, { ...previous }));
    }
    if (ctx._snap?.sessionOpenCode === 'WORKSPACE_RECORD_UNAVAILABLE')
      return Boolean(await _ensure(chatId));
    if (relocationPreview || ctx._snap?.sessionOpenCode === 'WORKSPACE_RELOCATION_REQUIRED') {
      // Keep the original task binding and unsent draft while opening the
      // authenticated native session through its workspace resolver.
      const epoch = ctx._viewEpoch;
      ctx._sessionOptions = { ...previous, relocateWorkspace: true };
      try { return Boolean(await _ensure(chatId, ctx._ref)); }
      finally {
        if (ctx._viewEpoch === epoch && ctx._sessionId === chatId) delete ctx._sessionOptions.relocateWorkspace;
      }
    }
    const options = ['HISTORY_INCOMPLETE', 'HISTORY_CONCURRENT_UPDATE'].includes(ctx._snap?.sessionOpenCode)
      ? { passiveHistory: true, resumeAsOrdinary: true, ...(previous.accessMode === 'readonly' ? { accessMode: 'readonly' } : {}) }
      : { ...previous, resumeAsOrdinary: true };
    delete options.taskSession;
    delete options.taskRef; delete options.taskTitle; delete options.requireTaskBinding;
    ctx._sessionOptions = options;
    ctx._discardComposerRework?.();
    // Prevent a stale collaboration selection from turning the first follow-up
    // message into an unauthorized task execution after the archive is reopened.
    ctx._activeCollabTaskId = '';
    ctx._collaborationTaskId = '';
    ctx._collaborationTask = null;
    ctx._taskSession = null;
    if (ctx._snap) {
      ctx._snap = { ...ctx._snap, status: 'starting', statusText: '', openBlocked: false,
        sessionOpenCode: '', sessionNotFound: false };
      ctx._render?.();
    }
    const opened = await _ensure(chatId);
    if (opened) {
      ctx._taskOpenError = '';
      ctx._render?.();
      return true;
    }
    return false;
  }

  async function _openHistoryDraft({ button, submit = false } = {}) {
    const snapshot = ctx._snap;
    const reason = snapshot?.historyRecovery?.reasonCode;
    const textContinuation = global.ChatStatus?.canSendHistoryDraft?.(snapshot) === true;
    const replicaDraft = textContinuation && (submit || reason !== 'HISTORY_TOO_LARGE') ||
      snapshot?.localReplica && reason === 'NATIVE_SEGMENT_UNAVAILABLE';
    if (snapshot?.sessionOpenCode !== 'HISTORY_TOO_LARGE' &&
        !(snapshot?.localReplica && reason === 'HISTORY_TOO_LARGE') && !replicaDraft) return false;
    if (button?.disabled || (submit && ctx._sendState === 'sending')) return false;
    const input = ctx._mount()?.querySelector('#nchatInput');
    const text = input?.value || '';
    if (submit && (!text.trim() || !textContinuation)) return false;
    const { _ref: ref, _viewEpoch: view, _draftScopeEpoch: scope } = ctx;
    const owner = ctx._draftOwnerScope();
    const revision = input?.dataset?.editRevision;
    const current = () => ref === ctx._ref && view === ctx._viewEpoch && scope === ctx._draftScopeEpoch &&
      owner === ctx._draftOwnerScope();
    const currentDraft = () => current() && input?.value === text && input?.dataset?.editRevision === revision &&
      ctx._snap?.historyRecovery?.reasonCode === reason && global.ChatStatus?.canSendHistoryDraft?.(ctx._snap) === true;
    const token = submit ? ctx._beginSendState?.() : null;
    if (button) button.disabled = true;
    try {
      // Keep explicit workspace drafts and verified Pi references on their
      // existing path. Other device chats only carry displayed dialogue.
      const dialogueOnly = submit && textContinuation && !snapshot.cloudHandoff &&
        snapshot.execution?.canForkOnDevice === true && reason !== 'HISTORY_UNRESOLVED_TOOLS';
      const folder = ref ? await ctx._api()?.newChatWorkdir?.(ref, dialogueOnly) : null;
      if (submit ? !currentDraft() : !current()) return false;
      if ((ref || replicaDraft) && !folder?.ok) throw Error(folder?.reason || '会话已变化，请重新打开');

      const draft = { newSession: true, tab: 'chat' };
      if (dialogueOnly) {
        draft.historyDraftText = text;
        if (folder.contextPrompt) draft.contextPrompts = [folder.contextPrompt];
      } else if (reason === 'HISTORY_CACHED_TASK_COPY') {
        const continuation = folder?.continuation;
        if (!continuation?.adapterId || !continuation.contextPrompt?.trim()) throw Error('这条需求记录已变化，请重新打开会话');
        draft.historyAdapterId = continuation.adapterId;
        // Entry context is limited to 16k code units per entry. A device handover
        // is bounded to 24 KiB and its terminal receipts can extend past the first entry.
        const context = continuation.contextPrompt;
        const split = context.length > 16000 ? context.lastIndexOf('\n', 16000) : -1;
        draft.contextPrompts = split > 0 ? [context.slice(0, split), context.slice(split + 1)] : [context];
        draft.historyDraftText = text;
      } else if (folder?.reference) {
        const tr = value => global.SoduWorkI18n?.translateText?.(value) || value;
        const info = folder.reference;
        const lines = [tr('历史参考（可编辑草稿）')];
        if (info.title) lines.push(tr('原对话') + ' · ' + JSON.stringify(info.title));
        lines.push(tr('历史消息数') + ' · ' + info.messageCount, tr('结果未确认的工具调用数') + ' · ' + info.unknownTools);
        if (info.files.length) lines.push(tr('原对话中可查看的文件') + ' · ' + info.files.map(name => JSON.stringify(name)).join(', '));
        if (folder.cwd) lines.push(tr('工作目录') + ' · ' + JSON.stringify(folder.cwd));
        draft.historyDraftText = [text, lines.join('\n')].filter(Boolean).join('\n\n');
      } else if (replicaDraft) draft.historyDraftText = text;
      else if (!ref) draft.historyDraftText = '';
      if (!dialogueOnly && reason !== 'HISTORY_CACHED_TASK_COPY' && folder?.cwd) draft.cwd = folder.cwd;

      const opened = submit
        ? typeof global.submitHistoryContinuation === 'function' && await global.submitHistoryContinuation(draft, currentDraft)
        : typeof global.WorkspaceHost?.open === 'function' && await global.WorkspaceHost.open('create', draft);
      if (opened === false) throw Error('新建会话入口暂不可用，请重试');
      return true;
    } catch (error) {
      if (current()) global.petSay?.(String(error?.message || error));
      return false;
    } finally {
      if (button?.isConnected) button.disabled = false;
      if (submit) ctx._finishSendState?.(token);
    }
  }

  async function _retryRemoteWorkflow({ withoutText = false } = {}) {
    const recovery = ctx._snap?.cloudHandoff?.workflowRecovery;
    const api = global.SoduWorkAPI;
    if (!recovery?.canRetry || !recovery.runId || !recovery.nodeKey || !recovery.ref ||
        typeof api?.retryTaskPluginGate !== 'function' || ctx._sendState === 'sending') return false;
    const input = ctx._mount()?.querySelector('#nchatInput');
    const text = input?.value || '';
    const instruction = text.trim();
    if (!instruction && !withoutText) return false;
    if (instruction.length > 5000) {
      global.petSay?.(global.SoduWorkI18n?.translateText?.('补充说明最多 5000 字') || '补充说明最多 5000 字');
      return false;
    }
    const { _ref: ref, _viewEpoch: view, _draftScopeEpoch: scope } = ctx;
    const owner = ctx._draftOwnerScope();
    const revision = input?.dataset?.editRevision;
    const current = () => ref === ctx._ref && view === ctx._viewEpoch && scope === ctx._draftScopeEpoch &&
      owner === ctx._draftOwnerScope();
    const token = ctx._beginSendState?.();
    try {
      const markSent = global.WorkspaceShell?.captureChatSend?.(ctx._sessionId);
      const result = await api.retryTaskPluginGate(recovery.runId, recovery.nodeKey, undefined,
        { sourceRef: recovery.ref, instruction });
      if (result?.ok !== true) throw Error(result?.reason || '未能重试远程执行，请重试');
      markSent?.();
      if (current()) {
        if (input && input.value === text && input.dataset?.editRevision === revision) {
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (ctx._snap?.cloudHandoff?.workflowRecovery === recovery) {
          ctx._snap = { ...ctx._snap, status: 'queued', statusText: '',
            cloudHandoff: { ...ctx._snap.cloudHandoff, workflowRecovery: { ...recovery, canRetry: false, reason: '' } } };
          ctx._retryDraft = null;
          ctx._render?.();
        }
      }
      return true;
    } catch (error) {
      if (current()) global.petSay?.(String(error?.message || error));
      return false;
    } finally {
      ctx._finishSendState?.(token);
    }
  }

  async function _sendPausedWorkflow(input, options) {
    const text = String(input?.value || '');
    const api = ctx._api();
    if (!text.trim() || !api?.send || ctx._sendState === 'sending') return false;
    const say = reason => global.petSay?.(global.SoduWorkI18n?.translateText?.(reason) || reason);
    if (ctx._messageAttachments?.names?.().length || ctx._skillPicker?.selected?.().length ||
        ctx._pluginMention?.selected?.().length || options?.annotationBatch?.notes?.length ||
        options?.attachments?.length || options?.skills?.length || options?.plugins?.length) {
      say('请只发送「继续」，当前草稿和附件已保留');
      return false;
    }

    const { _ref: ref, _viewEpoch: view, _draftScopeEpoch: scope } = ctx;
    const owner = ctx._draftOwnerScope();
    const revision = input.dataset?.editRevision;
    const snapshot = ctx._snap;
    const current = () => ref === ctx._ref && view === ctx._viewEpoch &&
      scope === ctx._draftScopeEpoch && owner === ctx._draftOwnerScope();
    const submissionId = 'ui-' + Date.now().toString(36) + '-' + (++ctx._submissionSeq).toString(36);
    const token = ctx._beginSendState?.();
    try {
      const markSent = global.WorkspaceShell?.captureChatSend?.(ctx._sessionId);
      const result = await api.send(ref, text, [], { submissionId, workflowContinuation: true });
      if (result?.ok && result.workflowContinuation) markSent?.();
      if (!current()) return result?.ok === true && Boolean(result.workflowContinuation);
      if (!result?.ok || !result.workflowContinuation) {
        say(result?.reason || '当前工作流暂时无法继续，请重试');
        return false;
      }
      if (input.value === text && input.dataset?.editRevision === revision) {
        input.value = '';
        input.style.height = 'auto';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (result.snapshot && ctx._snap === snapshot) ctx._snap = result.snapshot;
      void global.PluginDebugCard?.open?.({ ref, mode: 'conversation' });
      return true;
    } catch (error) {
      if (current()) say(String(error?.message || error));
      return false;
    } finally {
      ctx._finishSendState?.(token);
      if (current()) ctx._render?.();
    }
  }

  // While the starter has no writable handle, reserve only an explicit send of
  // the visible second draft. Editing it revokes that request, even if retyped.
  function starterFollowUp(input, el, preflight) {
    let draft;
    const guard = { cancelled: false };
    preflight.followUpGuard = guard;
    const current = () => !guard.cancelled && preflight.view === ctx._viewEpoch &&
      preflight.scope === ctx._draftScopeEpoch && preflight.owner === ctx._draftOwnerScope() &&
      el.querySelector('#nchatInput') === input && !input.disabled && ctx._stopState !== 'requested';
    const plain = () => input.value.trim() && !ctx._messageAttachments?.names?.().length &&
      !ctx._skillPicker?.selected?.().length && !ctx._pluginMention?.selected?.().length &&
      !Number(el.dataset.annotationCount) && !ctx._activeCollabTaskId && !ctx._snap?.cloudHandoff;
    const matches = () => draft && draft.text === input.value && draft.revision === input.dataset.editRevision;
    return {
      state: () => guard.cancelled || !input.value.trim() ? '' : matches() ? 'waiting-follow-up' : 'follow-up',
      reserve() {
        if (!current() || matches() || !input.value.trim()) return false;
        if (!plain()) {
          global.petSay?.('请等会话就绪后再发送附件、技能或插件');
          return false;
        }
        draft = { text: input.value, revision: input.dataset.editRevision, requestedAt: Date.now() };
        ctx._paintActionState?.();
        global.petSay?.('下一条已排队，编辑可取消');
        return true;
      },
      release(sessionId) {
        ctx._paintActionState?.();
        if (!matches() || !current()) return;
        const ref = ctx._ref;
        const ready = () => current() && matches() && plain() && ref && ref === ctx._ref &&
          sessionId && sessionId === ctx._sessionId && !ctx._snap?.execution?.turnQueue?.failure &&
          !ctx._snap?.execution?.turnQueue?.paused && !ctx._snap?.openBlocked &&
          !['unreachable', 'quota', 'aborted', 'incomplete', 'no-output'].includes(ctx._snap?.status);
        if (!ready()) {
          global.petSay?.('下一条尚未发送，输入已保留');
          return;
        }
        // Use normal permission checks and native FIFO admission. The first
        // receipt must never wait for the next turn or inherit its failure.
        void _sendCore(undefined, { requestedAt: draft.requestedAt, afterStarter: ready, followUpGuard: guard })
          .catch(() => { if (current()) global.petSay?.('下一条未能发送，请检查会话状态'); });
      },
    };
  }

  async function _send(textOverride, sendOptions) {
    if (textOverride == null && !sendOptions?.taskId && !sendOptions?.taskExecution &&
        ctx._pluginMention?.focusPendingQuestions?.()) return false;
    if (global.ChatStatus?.needsWorkspaceRelocation?.(ctx._snap)) return false;
    if ((textOverride === null || textOverride === undefined) && !sendOptions?.taskId && ctx._sendPreflight?.followUp)
      return ctx._sendPreflight.followUp.reserve();
    if ((textOverride === null || textOverride === undefined) && global.ChatStatus?.canSendHistoryDraft?.(ctx._snap)) {
      return _openHistoryDraft({ submit: true });
    }
    if ((textOverride === null || textOverride === undefined) && ctx._snap?.cloudHandoff?.workflow === true) return _retryRemoteWorkflow();
    const options = {...sendOptions, requestedAt:sendOptions?.requestedAt ?? Date.now()};
    if ((textOverride === null || textOverride === undefined) && global.ChatWorkbenchAnnotations) {
      return ChatWorkbenchAnnotations.submit(batch => _sendCore(textOverride, {
        ...options, annotationBatch: batch,
      }));
    }
    return _sendCore(textOverride, options);
  }

  async function _sendCore(textOverride, sendOptions) {
    // A refused archive may have no native id yet. Never turn its retained
    // input into a new conversation; reopen it after resolving the error.
    if (ctx._snap?.openBlocked || ctx._snap?.cloudHandoff?.workflow === true ||
        ctx._snap?.cloudHandoff?.canSend === false ||
        ctx._snap?.localReplica && ctx._snap.execution?.canContinueOnDevice !== true) return false;
    const el = ctx._mount();
    if (!el) return false;
    const input = el.querySelector('#nchatInput');
    if ((textOverride === null || textOverride === undefined) && !sendOptions?.taskId && !sendOptions?.taskExecution &&
        global.SoduWorkCreationDialogue?.active(ctx)) {
      if (sendOptions?.annotationBatch?.notes?.length) {
        global.petSay?.('请先取消当前操作，再发送批注');
        return false;
      }
      return global.SoduWorkCreationDialogue.reply(ctx, input);
    }
    if (global.ConnectorSecretFile?.marked(textOverride ?? input?.value)) {
      global.petSay?.(global.ConnectorSecretFile.warning);
      return false;
    }
    if ((textOverride === null || textOverride === undefined) && !sendOptions?.taskId && !sendOptions?.taskExecution &&
        global.PluginDebugCard?.canContinue?.(ctx._ref)) return _sendPausedWorkflow(input, sendOptions);
    function choiceChanged(requested, verified, snapshot) {
      const selection = snapshot?.modelSelection;
      const name = selection?.name || selection?.model?.id || '';
      const provider = selection?.providerId || selection?.model?.providerId || '';
      const policy = snapshot?.nextAccessPolicy || snapshot?.accessPolicy;
      const access = policy?.mode || snapshot?.execution?.continuationAccess?.mode || '';
      const expected = verified?.continuationAccess?.mode;
      return (requested.deviceRuntimeSelected && requested.adapterId !== snapshot?.adapterId) ||
        (requested.deviceModelSelected && (requested.modelName !== name || requested.modelProviderId !== provider)) ||
        (['standard', 'readonly', 'full'].includes(requested.accessMode) && requested.accessMode !== access) ||
        (verified?.legacyAccess ? Boolean(access) : expected && expected !== access);
    }
    if (ctx._pendingOwnerCheck && !ctx._snap?.localReplica) {
      const check = ctx._pendingOwnerCheck;
      ctx._pendingOwnerCheck = null;
      if (check.ref === ctx._ref && check.epoch === ctx._viewEpoch && check.owner === ctx._draftOwnerScope?.() &&
          choiceChanged(check.requested, null, ctx._snap)) {
        global.petSay?.('会话执行选项已变化，请确认后重新发送');
        return false;
      }
    }
    // Keyboard and shortcut submissions follow the same catalog gate as the button.
    // Programmatic tasks still use the authoritative preflight below.
    const catalog = ctx._composerControls?.modelCatalogState?.();
    if ((textOverride === null || textOverride === undefined) && catalog?.blocked) {
      global.petSay?.(catalog.reason);
      return false;
    }
    const entryInput = input?.value, entryRevision = input?.dataset?.editRevision;
    const pluginSelection = () => JSON.stringify((ctx._pluginMention?.selected?.() || []).map(item => item.pluginId));
    const composerSend = textOverride === null || textOverride === undefined;
    const entryPlugins = composerSend && !sendOptions?.taskId ? pluginSelection() : null;
    const samePlugins = () => entryPlugins === null || entryPlugins === pluginSelection();
    const accessEpoch = ctx._viewEpoch, sendScopeEpoch = ctx._draftScopeEpoch, sendOwnerScope = ctx._draftOwnerScope();
    const previousPreflight = ctx._sendPreflight;
    const ordinaryFirst = global.ChatSessionController?.ordinaryFirstSend?.(ctx, sendOptions);
    if (ctx._sessionOptions.localForkId && !ctx._sessionId && !ordinaryFirst) return false;
    const composerPreflight = (textOverride === null || textOverride === undefined) || ordinaryFirst ? { view: accessEpoch, scope: sendScopeEpoch, owner: sendOwnerScope } : null;
    if (composerPreflight && previousPreflight?.view === accessEpoch &&
        previousPreflight.scope === sendScopeEpoch && previousPreflight.owner === sendOwnerScope) return false;
    if (composerPreflight) {
      composerPreflight.followUpGuard = sendOptions?.followUpGuard;
      ctx._sendPreflight = composerPreflight;
    }
    const releasePreflight = () => {
      if (!composerPreflight || ctx._sendPreflight !== composerPreflight) return;
      composerPreflight.restoreHistoryDraft?.();
      ctx._sendPreflight = null;
      if (composerPreflight.historyMessage) {
        ctx._finishSendState?.(composerPreflight.token);
        if (!ctx._pending && accessEpoch === ctx._viewEpoch && sendScopeEpoch === ctx._draftScopeEpoch &&
            sendOwnerScope === ctx._draftOwnerScope()) ctx._render();
      }
      composerPreflight.followUp?.release(composerPreflight.attachedSession);
    };
    try {
    // Do not activate a passive archive as ordinary chat while review activation is in flight.
    const reopening = (textOverride === null || textOverride === undefined) && ctx._reviewReopen;
    if (reopening) {
      const session = ctx._sessionId;
      if (!await reopening || session !== ctx._sessionId || accessEpoch !== ctx._viewEpoch ||
          sendScopeEpoch !== ctx._draftScopeEpoch || sendOwnerScope !== ctx._draftOwnerScope() ||
          ctx._sendPreflight !== composerPreflight || ctx._reviewReopen ||
          input !== ctx._mount()?.querySelector('#nchatInput') || input?.value !== entryInput ||
          input?.dataset?.editRevision !== entryRevision || ctx._sessionOptions.acceptanceMode !== 'auto' ||
          !(ctx._sessionOptions.acceptanceSession || ctx._sessionOptions.acceptanceExecutionSession)) return false;
    }
    const starter = textOverride && (ordinaryFirst || sendOptions?.homeDraft?.readyCapabilities)
      ? sendOptions?.homeDraft : null;
    const allowFollowUp = () => {
      if (ordinaryFirst && input && !composerPreflight.followUp &&
          !String(ctx._sessionOptions.adapterId || '').startsWith('runner:'))
        composerPreflight.followUp = starterFollowUp(input, el, composerPreflight);
    };
    if (starter && ordinaryFirst) {
      composerPreflight.firstStage = 'checking';
      allowFollowUp();
    }
    const ownerPreview = ctx._snap?.execution?.ownerHistoryPreview && ctx._snap.execution;
    const deviceRef = (ctx._snap?.devicePage || ownerPreview) && ctx._ref;
    if (deviceRef || ctx._composerControls?.waitForAccess || starter?.readyCapabilities) {
      // Preflight can fetch the model directory before any message is admitted.
      // Keep the draft intact and show the same bounded submission state here.
      const accessToken = ctx._beginSendState?.();
      // A starter prompt has already left the home composer. Use the same
      // transient row as history reattachment, never the native transcript.
      // Skip this render entirely if preflight completes in the same tick.
      const preview = starter && composerPreflight && setTimeout(() => {
        if (ctx._sendPreflight !== composerPreflight || accessEpoch !== ctx._viewEpoch ||
            sendScopeEpoch !== ctx._draftScopeEpoch || sendOwnerScope !== ctx._draftOwnerScope()) return;
        composerPreflight.historyMessage = { text: textOverride, sentAt: sendOptions.requestedAt,
          attachments: ctx._pendingAttachmentNames.slice(), plugins: sendOptions.plugins || [] };
        if (!ctx._snap) ctx._snap = { status: 'idle', messages: [], tools: [] };
        ctx._render();
      }, 0);
      try {
        if (starter?.readyCapabilities) {
          const capabilities = await starter.readyCapabilities();
          if (accessEpoch !== ctx._viewEpoch || sendScopeEpoch !== ctx._draftScopeEpoch ||
              sendOwnerScope !== ctx._draftOwnerScope()) return false;
          if (!capabilities || ctx._sessionOptions.adapterId !== starter.adapterId)
            throw Error('执行选项尚未确认，请稍候重试；输入已保留。');
          ctx._sessionCaps = ctx._sessionOptions.capabilities = capabilities;
        }
        // The local page has no execution authority. Resolve the normal
        // account preview before checking the model, permissions and task.
        let unchanged;
        if (deviceRef) {
          const id = ctx._sessionId, composer = (textOverride === null || textOverride === undefined) || sendOptions?.useComposer;
          const fileIdentity = global.ConversationAttachments?.fileIdentity || (file => file);
          const files = () => ctx._messageAttachments?.files?.().map(fileIdentity) || [];
          const plugins = () => ctx._pluginMention?.selected?.().map(item => item.pluginId) || [];
          const originalFiles = files(), originalPlugins = plugins();
          // An empty Enter must not discover and submit a restored task brief.
          if ((textOverride === null || textOverride === undefined) && !sendOptions?.taskId && !String(entryInput || '').trim() &&
              !originalFiles.length && !sendOptions?.annotationBatch?.notes?.length) return false;
          const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
          unchanged = () => id === ctx._sessionId && accessEpoch === ctx._viewEpoch &&
            sendScopeEpoch === ctx._draftScopeEpoch && sendOwnerScope === ctx._draftOwnerScope() &&
            (!composer || (input === ctx._mount()?.querySelector('#nchatInput') && input?.value === entryInput &&
              input?.dataset?.editRevision === entryRevision && same(files(), originalFiles) && same(plugins(), originalPlugins)));
          if (ctx._composerControls?.waitForSelection && !await ctx._composerControls.waitForSelection()) return false;
          if (!unchanged() || ctx._ref !== deviceRef) return false;
          const selected = ctx._sessionOptions;
          if (!await _ensure(id, deviceRef) || !unchanged() || ctx._ref === deviceRef ||
              (ctx._snap?.localReplica && (ownerPreview || !ctx._snap.execution?.canContinueOnDevice))) return false;
          ctx._pendingOwnerCheck = null;
          const requested = ownerPreview && selected.ownerPendingChoice || selected;
          if (choiceChanged(requested, ownerPreview, ctx._snap)) {
            global.petSay?.('会话执行选项已变化，请确认后重新发送');
            return false;
          }
        }
        if (ctx._composerControls?.waitForAccess && !await ctx._composerControls.waitForAccess()) return false;
        if (unchanged && !unchanged()) return false;
      } catch (error) {
        if (accessEpoch === ctx._viewEpoch && sendScopeEpoch === ctx._draftScopeEpoch &&
            sendOwnerScope === ctx._draftOwnerScope()) {
          const reason = String(error?.message || '发送前检查失败，请重试');
          const preflightFailure = error && typeof error === 'object' ? error : Error(reason);
          preflightFailure.notSent = true;
          preflightFailure.phase = preflightFailure.phase ||
            (String(preflightFailure.code || '').startsWith('MODEL_CATALOG') ? 'catalog' : 'preflight');
          if (!preflightFailure.failureKind && String(preflightFailure.code || '').startsWith('MODEL_CATALOG'))
            preflightFailure.failureKind = 'model-catalog';
          sendOptions?.onRefusal?.(error?.detail);
          if (ctx._runtimeBusy()) global.petSay?.(reason);
          else ctx._fail('这一轮没发出去', reason, starter ? { text: starter.text, files: starter.files || [],
            skills: sendOptions.skills || [], plugins: starter.plugins || sendOptions.plugins || [] } : null, preflightFailure);
        }
        return false;
      } finally {
        if (preview) clearTimeout(preview);
        ctx._finishSendState?.(accessToken);
      }
    }
    // The prior receipt decides whether a one-turn creator is still selected.
    // Wait before resolving the next draft, then recheck the view and input.
    if (composerPreflight && ['skill', 'plugin'].includes(global.SoduWorkCreation?.current?.(ctx)?.kind)) await ctx._submitTail;
    if (accessEpoch !== ctx._viewEpoch || sendScopeEpoch !== ctx._draftScopeEpoch || sendOwnerScope !== ctx._draftOwnerScope()) return false;
    // While the check was in flight the user may have kept typing. Never
    // submit their newer text (even a retyped identical draft) on the old click.
    if ((textOverride === null || textOverride === undefined) && (entryInput !== input?.value || entryRevision !== input?.dataset?.editRevision)) return false;
    if (sendOptions?.afterStarter && !sendOptions.afterStarter()) return false;
    if ((ctx._snap?.modelSelection?.model || ctx._model)?.unavailable) {
      const reason = '原本地模型已删除或不可用，请主动选择可用模型后继续发送';
      sendOptions?.onRefusal?.(reason);
      ctx._fail(reason);
      return false;
    }
    const useComposer = (textOverride === null || textOverride === undefined) || sendOptions?.useComposer === true;
    const draftRework = ctx._composerRework?.(useComposer);
    const matchingReworkTask = () => {
      const active = ctx._activeCollabTaskId;
      if (sendOptions?.taskId && sendOptions.taskId !== draftRework.taskId ||
          active && active !== draftRework.taskId ||
          ctx._sessionOptions.resumeAsOrdinary || sendOptions?.taskExecution?.acceptanceOnly) return false;
      return Boolean(active || (ctx._ref && draftRework.owner && draftRework.requestId));
    };
    const unchangedRework = (value, revision) => {
      const current = ctx._composerRework?.(useComposer);
      return current?.taskId === draftRework.taskId && current?.requestId === draftRework.requestId && current?.owner === draftRework.owner && matchingReworkTask() &&
        input?.value === value && input?.dataset?.editRevision === revision;
    };
    const capturedInput = input?.value, capturedRevision = input?.dataset?.editRevision;
    if (draftRework) {
      if (!matchingReworkTask()) {
        global.petSay?.('返修草稿已保留，请切换到原需求，或退出返修后发送。');
        return false;
      }
      let task;
      try { task = await global.SoduWorkAPI?.getTask?.(draftRework.taskId); } catch (_) { /* Keep the draft available. */ }
      if (accessEpoch !== ctx._viewEpoch || sendScopeEpoch !== ctx._draftScopeEpoch ||
          sendOwnerScope !== ctx._draftOwnerScope() || !unchangedRework(capturedInput, capturedRevision)) return false;
      const pending = task?.workRouting?.reworkPending;
      if (task?.id !== draftRework.taskId || task.readOnly || task.canContinueExecution !== true ||
          (draftRework.requestId ? pending?.requestId !== draftRework.requestId : !task.reviewRejected && !pending)) {
        global.petSay?.('暂时无法确认返修轮次，草稿已保留，请从原需求重新选择继续修正。');
        return false;
      }
    }
    const homeDraft = sendOptions?.homeDraft;
    const acceptanceSession = ctx._sessionOptions?.acceptanceSession === true || ctx._sessionOptions?.acceptanceExecutionSession === true;
    const reworkTaskId = draftRework?.taskId, reworkRequestId = draftRework?.requestId;
    const reworkSession = Boolean(reworkTaskId && matchingReworkTask() &&
      (useComposer || sendOptions?.taskId === reworkTaskId));
    const taskEntry = acceptanceSession || Boolean(ctx._snap?.cloudHandoff);
    const requestedTaskId = sendOptions?.taskId || (reworkSession && reworkTaskId) || (taskEntry && ctx._activeCollabTaskId) || '';
    const pendingTask = requestedTaskId && ctx._collabTasks?.get(requestedTaskId);
    const pendingBrief = pendingTask && !pendingTask.queueRemoved && (!pendingTask.nativeTurn || pendingTask.queueState === 'failed') &&
      pendingTask.task?.status === 'todo' ? pendingTask.task.note || pendingTask.task.description || pendingTask.task.title : '';
    const composerInput = String(input?.value || ''), composerRevision = input?.dataset?.editRevision;
    const originalText = useComposer
      ? ctx._messageAttachments?.submissionText?.(composerInput) ?? composerInput : '';
    let typed = String(useComposer ? originalText || textOverride || (!draftRework && pendingBrief) || '' : textOverride || '');
    const selectedSkills = useComposer ? ctx._skillPicker?.selected() || [] : sendOptions?.skills || [];
    const skillSubmission = global.ComposeSkills?.submission?.(typed, selectedSkills) || { text: typed, skills: selectedSkills };
    typed = skillSubmission.text;
    let composerText = typed;
    const annotations = sendOptions && sendOptions.annotationBatch && sendOptions.annotationBatch.notes || [];
    if (annotations.length) typed = [typed, ChatWorkbenchAnnotations.format(annotations)].filter(Boolean).join('\n\n');
    const fromComposer = useComposer && ctx._messageAttachments, wasRunning = ctx._runtimeBusy();
    let retainedRef = String(ctx._ref || '').trim(), retainedApi = retainedRef ? ctx._api() : null;
    const appAttachments = !useComposer && Array.isArray(sendOptions?.attachments) ? sendOptions.attachments : [];
    const attachmentNames = fromComposer ? ctx._messageAttachments.names() : appAttachments.length ? appAttachments.map(file => file.name) : ctx._pendingAttachmentNames.slice();
    if (fromComposer && !samePlugins()) return false;
    const creators = global.SoduWorkCreation;
    const pluginOnly = !typed.trim() && !attachmentNames.length;
    if (pluginOnly) {
      // Only an explicit ordinary chat send can supply a plugin-only turn.
      if (!fromComposer || !composerSend || requestedTaskId || sendOptions?.taskExecution ||
          sendOptions?.plugins?.length || draftRework || taskEntry || creators?.restricted?.(ctx) ||
          ctx._sessionOptions.executionLocation === 'cloud' || ctx._snap?.execution?.cloud ||
          ctx._sessionOptions.mode === 'goal' || ctx._sessionOptions.reworkSession) return false;
      typed = ctx._pluginMention?.pluginOnlyText?.();
      if (!typed) return false;
    }
    const checkCreation = fromComposer && !requestedTaskId && !annotations.length && creators;
    // Annotations and task replies bypass creator selection but still carry user input.
    const sensitive = global.CreationCredentials?.sensitiveSubmission;
    if (sensitive && ((!checkCreation && useComposer && sensitive(originalText)) || annotations.some(note => sensitive(note?.text)))) {
      global.petSay?.('请先移除凭据或敏感文件，授权时再安全填写');
      return false;
    }
    const creation = checkCreation
      ? creators?.prepare(ctx, originalText, ctx._messageAttachments.files(),
        !draftRework && originalText === composerInput && !sendOptions?.inputPreparation && !sendOptions?.plugins?.length) : undefined;
    if (creation === false || (pluginOnly && creation?.kind)) return false;
    if (checkCreation && !pluginOnly) {
      const message = creators.submission?.(creation, typed) ?? typed;
      if (message === false) return false;
      typed = composerText = message;
    }
    const creatorCurrent = homeDraft?.creatorCurrent || creators?.guard?.(creation);
    const checkCreator = () => {
      if (creatorCurrent && !creatorCurrent()) throw Error('创建助手不可用，内容已保留，请重试');
    };
    if (fromComposer && !draftRework && !annotations.length && global.ChatWorkActions && typeof ChatWorkActions.route === 'function') {
      const routed = await ChatWorkActions.route({
        text: typed, requestedAt:sendOptions?.requestedAt, attachmentNames, attachments: ctx._messageAttachments,
        input, mention: ctx._pluginMention,
        isCurrent: () => accessEpoch === ctx._viewEpoch && sendScopeEpoch === ctx._draftScopeEpoch && sendOwnerScope === ctx._draftOwnerScope(),
      }, { open: ctx._openWorkAction, model: ctx._workModel,
        conversationContext: ctx._workConversationContext });
      if (routed.handled) return routed.accepted;
    }
    if (accessEpoch !== ctx._viewEpoch || sendScopeEpoch !== ctx._draftScopeEpoch || sendOwnerScope !== ctx._draftOwnerScope() || ctx._pluginResolveBusy) return false;
    const sameComposer = () => input === el.querySelector('#nchatInput') &&
      (!input?.ownerDocument || input.ownerDocument.getElementById('nchatInput') === input);
    const sameInput = () => sameComposer() &&
      input?.value === composerInput && input?.dataset?.editRevision === composerRevision;
    if (fromComposer && !creation?.kind && (!sameInput() || !samePlugins())) return false;
    let checkHistorySelection;
    if (ctx._snap?.execution?.canContinueOnDevice === true) {
      const previewRef = ctx._ref;
      if (!previewRef || !ctx._sessionId || (useComposer && !sameInput())) return false;
      const fileIdentity = global.ConversationAttachments?.fileIdentity || (file => file);
      const previewFiles = fromComposer ? ctx._messageAttachments.files().slice() : [];
      const selectedFiles = previewFiles.map(fileIdentity);
      const previewPlugins = ctx._pluginMention?.selected?.().slice() || [];
      if (fromComposer) {
        // The file tray and plugin resolver read live selections. Recheck
        // after both asynchronous steps, before using or consuming them.
        checkHistorySelection = () => {
          const files = ctx._messageAttachments.files();
          const plugins = previewPlugins.length ? ctx._pluginMention.selected() : [];
          if (files.length === selectedFiles.length && files.every((file, i) => fileIdentity(file) === selectedFiles[i]) &&
              plugins.length === previewPlugins.length && plugins.every((p, i) => p.pluginId === previewPlugins[i].pluginId)) return true;
          if (!sameInput() && input?.value) ctx._fail('这一轮没发出去');
          return false;
        };
      }
      if (composerPreflight && !wasRunning) {
        // Reopening verifies the archived turn and its permissions. Keep the
        // new message in the view only until the writable session is ready.
        composerPreflight.historyMessage = { text: typed.trim() ? typed : '请查看并处理我附上的文件。',
          attachments: attachmentNames, plugins: previewPlugins, sentAt: Date.now() };
        // Review and rework text must stay bound to its original task until
        // the reopened session confirms the binding and the unchanged input.
        const key = useComposer && ctx._draftKeyForCurrentSession();
        if (input && useComposer && !draftRework && !ctx._conversationDrafts?.get(key)?.review) {
          // The temporary bubble owns this text. Further edits, including a
          // second identical message, belong to the next turn.
          const draft = { text: composerText, files: previewFiles,
            plugins: ctx._pluginMention?.draft?.() || composerPreflight.historyMessage.plugins,
            skills: selectedSkills.slice() };
          composerPreflight.restoreHistoryDraft = () => {
            if (accessEpoch !== ctx._viewEpoch || sendScopeEpoch !== ctx._draftScopeEpoch ||
                sendOwnerScope !== ctx._draftOwnerScope() || key !== ctx._draftKeyForCurrentSession() ||
                !sameComposer()) return;
            if (!input.value && input.dataset?.editRevision === composerRevision) {
              input.value = composerInput;
              ctx._rememberConversationDraft();
            } else {
              ctx._retryDraft = draft;
              ctx._retainFailedConversationDraft(key, draft, ctx._snap?.statusText || '这一轮没发出去');
            }
          };
          input.value = '';
          input.style.height = 'auto';
        }
        composerPreflight.token = ctx._beginSendState?.();
        ctx._render();
      }
      if (!await _ensure(ctx._sessionId, previewRef) || ctx._ref === previewRef ||
          ctx._snap?.localReplica || accessEpoch !== ctx._viewEpoch ||
          sendScopeEpoch !== ctx._draftScopeEpoch || sendOwnerScope !== ctx._draftOwnerScope()) return false;
      if (fromComposer && ((!composerPreflight?.restoreHistoryDraft && !sameInput()) || !checkHistorySelection())) return false;
      retainedRef = ctx._ref;
      retainedApi = ctx._api();
    }
    const sendEpoch = ctx._viewEpoch, resolveSeq = ++ctx._pluginResolveSeq;
    let sendDraftKey = ctx._draftKeyForCurrentSession();
    const sendProjectId = ctx._sessionOptions.projectId || '';
    // Attachment preparation and the submit queue may outlive this view.
    // Keep task ownership with the retained session, not the newly active tab.
    const sendTaskId = requestedTaskId;
    const sendTaskExecution = draftRework ? { ...sendOptions?.taskExecution, reuseConversation: true,
      followUp: false, reworkSession: true,
      ...(draftRework.requestId ? { expectedReworkRequestId: draftRework.requestId } : {}) } :
      sendOptions?.taskExecution ||
      ((ctx._sessionOptions?.acceptanceSession === true || ctx._sessionOptions?.acceptanceExecutionSession === true) && sendTaskId ? { acceptanceOnly: true,
        acceptanceMode: ctx._sessionOptions.acceptanceMode, approvalId: ctx._sessionOptions.approvalId,
        ...(ctx._sessionOptions.acceptanceArtifactVersionId ? {acceptanceArtifactVersionId:ctx._sessionOptions.acceptanceArtifactVersionId} : {}),
        ...(typeof ctx._sessionOptions.acceptanceDraft === 'string' ? {acceptanceDraft:ctx._sessionOptions.acceptanceDraft} : {}),
        ...(typeof ctx._sessionOptions.acceptanceInstruction === 'string' ? {acceptanceInstruction:ctx._sessionOptions.acceptanceInstruction} : {}),
        ...(ctx._sessionOptions?.acceptanceExecutionSession === true ? {acceptanceExecutionSession: true} : {}),
        ...(ctx._sessionOptions.acceptanceAttachmentIds ? {acceptanceAttachmentIds: ctx._sessionOptions.acceptanceAttachmentIds.slice()} : {}) } :
        sendTaskId ? { reuseConversation: true, followUp: !pendingBrief && !reworkSession,
          ...(reworkSession ? { reworkSession: true, ...(reworkRequestId ? { expectedReworkRequestId: reworkRequestId } : {}) } : {}) } : undefined);
    const review = useComposer && ctx._conversationDrafts?.get(sendDraftKey)?.review;
    if (review && (review.owner !== sendOwnerScope || review.taskId !== sendTaskId ||
        !sendTaskExecution?.acceptanceOnly || sendTaskExecution.acceptanceMode !== 'auto' ||
        review.approvalId !== (sendTaskExecution.approvalId || '') ||
        review.version !== sendTaskExecution.acceptanceArtifactVersionId)) {
      global.petSay?.('请重新打开验收草稿，或先清空输入框再输入普通消息。');
      return false;
    }
    const selectedPlugins = fromComposer && ctx._pluginMention
      ? composerPreflight?.historyMessage?.plugins ?? ctx._pluginMention.selected() : [];
    let resolvedPlugins = Array.isArray(sendOptions && sendOptions.plugins) ? sendOptions.plugins.slice() : [];
    try {
      if (creation?.kind && !resolvedPlugins.length) {
        ctx._pluginResolveBusy = true;
        const item = await creators.resolve(ctx, creation, typed, attachmentNames);
        if (!item) return false;
        resolvedPlugins = [item];
      } else if (!resolvedPlugins.length && selectedPlugins.length) {
        ctx._pluginResolveBusy = true;
        const prepared = await ctx._pluginMention.resolve(
          ctx._sessionId || ctx._ref, ctx._sessionOptions.projectId || '', typed, {
            attachmentNames, inputText: sendTaskId ? typed : originalText,
          });
        if (!prepared) return false;
        resolvedPlugins = prepared.items;
        typed = prepared.text || typed;
      }
    } catch (error) {
      if (sendEpoch === ctx._viewEpoch && sendOwnerScope === ctx._draftOwnerScope() && typeof petSay === 'function') petSay(String((error && error.message) || error));
      return false;
    } finally {
      if (resolveSeq === ctx._pluginResolveSeq) ctx._pluginResolveBusy = false;
    }
    if (sendEpoch !== ctx._viewEpoch || sendScopeEpoch !== ctx._draftScopeEpoch || sendOwnerScope !== ctx._draftOwnerScope() ||
        draftRework && !unchangedRework(capturedInput, capturedRevision)) return false;
    if (sendOptions?.afterStarter && !sendOptions.afterStarter()) return false;
    const historyInputTaken = Boolean(composerPreflight?.restoreHistoryDraft);
    if (useComposer && !(historyInputTaken ? sameComposer() : sameInput())) return false;
    if (pluginOnly && !resolvedPlugins.length) return false;
    if (fromComposer && !checkHistorySelection && !creation?.kind && !samePlugins()) return false;
    if (checkHistorySelection && !checkHistorySelection()) return false;
    if (reworkSession) {
      const current = ctx._composerRework(useComposer);
      if (current?.taskId !== reworkTaskId || current.requestId !== reworkRequestId || !matchingReworkTask()) return false;
    }
    const text = typed.trim() ? typed : '请查看并处理我附上的文件。';
    const sentAt = Date.now();
    const markSent = global.WorkspaceShell?.captureChatSend?.(ctx._sessionId, sentAt);
    // Retrying a blank plugin prompt must not infer a field from a generated skill or attachment label.
    const blankPluginDraft = fromComposer && !sendTaskId && resolvedPlugins.length && !originalText.trim();
    const visibleDraft = annotations.length || composerText.trim() ? composerText : text;
    const draftText = blankPluginDraft ? originalText : visibleDraft;
    const retrySource = useComposer && !sendTaskId && ctx._conversationDrafts?.get(sendDraftKey)?.firstSendRetry;
    const sentFiles = fromComposer ? ctx._messageAttachments.files() : []; const attachmentRefsPromise = fromComposer ? ctx._messageAttachments.refs(retainedApi || ctx._api()) : Promise.resolve(appAttachments);
    const pluginDraft = fromComposer ? (ctx._pluginMention?.draft?.() || selectedPlugins) : homeDraft?.plugins || [];
    const failedDraft = { text: homeDraft?.text ?? draftText, files: (homeDraft?.files || sentFiles).slice(), skills: skillSubmission.skills.slice(), plugins: resolvedPlugins.map(item =>
      ({ ...item, ...pluginDraft.find(draft => draft.pluginId === item.pluginId) })) };
    if (sendOptions?.taskId || draftRework || (sendTaskId && (pendingBrief || reworkSession))) failedDraft.requirement = {
      taskId: String(sendTaskId), taskExecution: JSON.parse(JSON.stringify(sendTaskExecution || {})),
      conversationId: String(ctx._sessionId || retainedRef || ''), ownerScope: sendOwnerScope,
      submissionId: '', deliveryState: 'not-sent',
    };
    const priorFailure = ctx._failedConversationDrafts.get(sendDraftKey);
    const currentSendScope = () => sendScopeEpoch === ctx._draftScopeEpoch && sendOwnerScope === ctx._draftOwnerScope();
    const retainFailure = reason => { if (currentSendScope()) ctx._retainFailedConversationDraft(sendDraftKey, failedDraft, reason); };
    const currentSendView = () => currentSendScope() && sendEpoch === ctx._viewEpoch && (!retainedRef || retainedRef === ctx._ref);
    if (ordinaryFirst && !retainedRef && !ctx._sessionId && !sendTaskId) {
      const api = ctx._api(), attemptId = 'first-' + global.crypto.randomUUID();
      const intentId = retrySource?.intentId || attemptId;
      const open = { ...ctx._sessionOptions };
      delete open.attachments;
      const turn = { inputPreparation: sendOptions?.inputPreparation || {
        userText: composerText, ...(!composerText.trim() && attachmentNames.length ? { fallback: true } : {}) },
        plugins: resolvedPlugins, skills: skillSubmission.skills, sentAt, requestedAt: sendOptions?.requestedAt, projectId: sendProjectId };
      const token = ctx._beginSendState?.();
      const submittedInput = useComposer ? composerInput : entryInput;
      const submitted = useComposer || entryInput === homeDraft?.text || homeDraft?.matchesInput?.(entryInput);
      const inputRevision = useComposer ? composerRevision : entryRevision;
      const recoveryKey = 'first-send-draft:' + intentId;
      let saved = false, refusedBeforeOpen = false;
      // The native ID is assigned later. Give next-turn edits their own key before
      // invoking IPC so navigation during admission cannot move them into a new chat.
      ctx._draftKey = intentId;
      const releaseStarterDraft = () => {
        if (ctx._draftKey === intentId && sendDraftKey !== intentId) {
          ctx._clearConversationDraft(sendDraftKey, { preserveRequirement: true });
        }
      };
      composerPreflight.releaseStarterDraft = releaseStarterDraft;
      // The original draft stays in its starter slot until saved or the user explicitly
      // leaves. The visible controls now own the next turn, including edits made in flight.
      if (input && submitted &&
          input.value === submittedInput && input.dataset?.editRevision === inputRevision) {
        input.value = ''; input.style.height = 'auto';
      }
      if (fromComposer) {
        ctx._messageAttachments.clear();
        ctx._pluginMention?.consume?.(resolvedPlugins); ctx._skillPicker?.consume?.(selectedSkills);
      }
      // Edits for the next turn may already be waiting under the intent ID.
      if (retrySource && sendDraftKey === recoveryKey) ctx._restoreConversationDraft(intentId);
      else ctx._rememberConversationDraft();
      allowFollowUp();
      // Paint the submitted turn while the main process stages its durable receipt.
      composerPreflight.firstStage = 'saving';
      delete composerPreflight.historyMessage;
      ctx._pending = text; ctx._pendingSentAt = sentAt;
      ctx._pendingAttachmentNames = attachmentNames; ctx._pendingPlugins = resolvedPlugins;
      ctx._pendingBaseline = { messageCount: 0, submissionId: attemptId };
      if (!ctx._snap) ctx._snap = { status: 'idle', messages: [], tools: [] };
      ctx._render();
      try {
        const files = await attachmentRefsPromise;
        if (!currentSendScope()) return false;
        checkCreator();
        creators?.bindSubmission?.(creation || homeDraft?.creation, attemptId, sentAt);
        const admission = await api.startFirstSend({ intentId, open, turn, text, attachments: files,
          sidebarProjectId: open.sidebarProjectId, ...(retrySource ? { retryAttempt: { expected: retrySource.attemptId, next: attemptId } } : {}) });
        if (admission?.ok || admission?.row?.attemptId === attemptId) failedDraft.firstSendRetry = { intentId, attemptId };
        else if (retrySource) failedDraft.firstSendRetry = retrySource;
        refusedBeforeOpen = admission?.row?.status === 'failed' && !admission.row.sessionId && admission.row.attemptId === attemptId;
        if (!admission?.ok) throw Error(admission?.reason || '首条消息未保存');
        saved = true;
        if (open.localForkId) global.LocalChatFork?.finish(open.localForkId);
        if (currentSendView()) {
          composerPreflight.firstStage = 'opening';
          if (admission.attachmentWarnings?.length) global.petSay?.(admission.attachmentWarnings[0]);
          releaseStarterDraft();
          if (admission.attachmentWarnings?.length) ctx._pendingAttachmentNames = admission.row.attachmentNames;
          ctx._rememberSubmission(attemptId, failedDraft);
          global.ChatChrome?.resume?.(admission.row.title); ctx._render();
        }
        const result = await api.waitFirstSend(intentId);
        refusedBeforeOpen = result?.row?.status === 'failed' && !result.row.sessionId && result.row.attemptId === attemptId;
        if (!result?.ok || (result.row.attemptId && result.row.attemptId !== attemptId) ||
            (result.row.status !== 'accepted' && !result.row.canAttachFailed))
          throw Error(result?.row?.reason || result?.reason || '请在侧栏查看首条消息的状态');
        if (!currentSendScope()) return false;
        if (result.row.sessionId) {
          if (result.row.status === 'accepted') markSent?.(result.row.sessionId, open.sidebarProjectId);
          ctx._moveConversationDraft(intentId, result.row.sessionId);
          if (currentSendView() && ctx._draftKey === intentId) {
            ctx._draftKey = result.row.sessionId;
            if (el.dataset.firstSendDraftId === intentId) delete el.dataset.firstSendDraftId;
          }
          if (result.row.status === 'failed' && result.row.canAttachFailed && failedDraft.firstSendRetry)
            ctx._retainFailedConversationDraft(result.row.sessionId, failedDraft, result.row.reason);
        }
        // The workspace files the session in its sidebar project after the native receipt.
        // Queue admission can still end in a pre-dispatch refusal.
        if (!currentSendView()) {
          if (result.row.canAttachFailed) void ctx.refreshHistory();
          return true;
        }
        if (!await _ensure(undefined, '', intentId, attemptId)) return true;
        // Completion may have arrived before this renderer subscribed to the handle.
        let accepted = result.row.status === 'accepted' && !result.workflowRun;
        if (currentSendView() && ctx._submissionDrafts?.has(attemptId)) {
          const latest = await api.waitFirstSend(intentId);
          accepted = accepted && latest?.ok && latest.row?.status === 'accepted' &&
            latest.row.sessionId === result.row.sessionId && (!latest.row.attemptId || latest.row.attemptId === attemptId);
          if (currentSendView() && latest?.row?.status === 'failed' && latest.row.attemptId === attemptId &&
              ctx._submissionDrafts.delete(attemptId)) {
            if (latest.row.canAttachFailed) ctx._retainFailedConversationDraft(result.row.sessionId, failedDraft, latest.row.reason);
            ctx._fail('这一轮没跑成', latest.row.reason, failedDraft);
          }
        }
        if (accepted && currentSendView()) {
          composerPreflight.attachedSession = result.row.sessionId;
          creators?.sent?.(ctx, creation || homeDraft?.creation);
        }
        if (currentSendView() && result.workflowRun && global.PluginDebugCard) void PluginDebugCard.open({ ref: ctx._ref, mode: 'conversation' });
        if (currentSendView()) void ctx.refreshHistory();
        return true;
      } catch (error) {
        const retained = refusedBeforeOpen && failedDraft.firstSendRetry && currentSendScope();
        if (retained) {
          if (currentSendView()) releaseStarterDraft();
          ctx._retainFailedConversationDraft(recoveryKey, failedDraft, String(error.message || error));
          if (currentSendView() && !ctx._hasConversationDraft(intentId)) ctx._draftKey = recoveryKey;
          if (!currentSendView()) void ctx.refreshHistory();
        }
        if (currentSendView()) {
          if (!retained && !saved && ctx._draftKey === intentId && sendDraftKey !== intentId) {
            releaseStarterDraft();
            ctx._moveConversationDraft(intentId, sendDraftKey);
            ctx._draftKey = sendDraftKey;
          }
          ctx._pending = ''; ctx._pendingBaseline = null;
          // Unconfirmed delivery stays with its own sidebar record.
          const keepNewInput = retained && ctx._draftKey !== recoveryKey;
          ctx._fail(saved && !refusedBeforeOpen ? '请在侧栏查看这条首发请求' : '这一轮没发出去',
            String(error.message || error), !keepNewInput && (refusedBeforeOpen || !saved) ? failedDraft : null);
        }
        return false;
      } finally { ctx._finishSendState?.(token); }
    }
    const waitForPrior = ctx._submitTail; let releaseSubmit;
    // A failed preparation releases its own slot without bypassing earlier admissions.
    ctx._submitTail = Promise.all([waitForPrior,
      new Promise((resolve) => { releaseSubmit = resolve; })]).then(() => {});
    let localQueue = null, sendToken = null;
    try {
    ctx._dismissProposal(true);
    ctx._workCards?.capture();
    if (global.ComposeDraft) ComposeDraft.clear({ preserveCreatedRequirement: true });
    if (global.ChatChrome && !wasRunning) ChatChrome.begin(text);
    if (wasRunning) {
      localQueue = {
        id: 'local-' + (++ctx._localQueueSeq), text,
        taskId: sendTaskId || '', taskTitle: sendOptions && sendOptions.taskTitle || '',
        attachments: attachmentNames.slice(), cancelled: false, serverId: '', visible: false,
      };
      ctx._localQueue.push(localQueue);
    } else {
      const baselineMessages = Array.isArray(ctx._snap?.messages) ? ctx._snap.messages : [];
      ctx._pendingBaseline = {
        messageCount: baselineMessages.length,
        historyTotal: Number.isFinite(Number(ctx._snap?.history?.totalMessages))
          ? Number(ctx._snap.history.totalMessages) : null,
      };
      ctx._pending = text;
      ctx._pendingSentAt = sentAt;
      ctx._pendingAttachmentNames = attachmentNames;
      ctx._pendingPlugins = resolvedPlugins.map((item) => ({
        pluginId: item.pluginId, name: item.name, version: item.version, scopeLabel: item.scopeLabel,
      }));
    }
    if (fromComposer) ctx._messageAttachments.clear();
    if (historyInputTaken) delete composerPreflight.restoreHistoryDraft;
    else if (input && useComposer) { input.value = ''; input.style.height = 'auto'; }
    if (useComposer) {
      // The submitted turn owns this intent. A new draft can be typed before its receipt arrives.
      ctx._discardComposerRework();
      ctx._clearConversationDraft(undefined, { preserveRequirement: true });
    }
    // Once this draft has been consumed, a new composer message may queue
    // while attachments or the previous send acknowledgement are pending.
    releasePreflight();
    sendToken = typeof ctx._beginSendState === 'function' ? ctx._beginSendState() : null;
    // Consume the sent draft only; snapshots never refill it from runtime state.
    if (fromComposer) ctx._pluginMention?.consume?.(resolvedPlugins);
    if (fromComposer) ctx._skillPicker?.consume(selectedSkills);
    if (historyInputTaken) ctx._rememberConversationDraft();
    if (!ctx._snap) ctx._snap = { status: 'idle', statusText: '', messages: [], tools: [], usage: null, pendingUi: null };
    ctx._render();
      const attachmentRefs = await attachmentRefsPromise;
      if (!currentSendScope()) return false;
      if (!retainedRef && !currentSendView()) { retainFailure('会话已切换，这一轮尚未发送'); return false; }
      const ready = retainedRef ? true : await _ensure(); if (ready && !retainedRef && ctx._ref) { retainedRef = String(ctx._ref).trim(); retainedApi = ctx._api(); }
      const allocatedId = currentSendView() ? ctx._sessionId : undefined;
      if (currentSendView()) sendDraftKey = ctx._draftKeyForCurrentSession();
      if (!ready || (localQueue && localQueue.cancelled)) {
        if (!ready && ctx._snap?.sessionNotFound === true) sendOptions?.onAdmission?.({ notSent: true, code: 'SESSION_NOT_FOUND' });
        if (!ready) { retainFailure('会话尚未打开，这一轮未发送'); if (currentSendView()) ctx._restoreFailedDraft(failedDraft);
          // Remove the optimistic bubble when no send occurred.
          if (currentSendView()) { ctx._pending = ''; ctx._pendingAttachmentNames = []; ctx._pendingPlugins = []; ctx._pendingBaseline = null; }
        }
        if (currentSendView() && localQueue && localQueue.cancelled && fromComposer && sentFiles.length) ctx._messageAttachments?.add(sentFiles, 'retry');
        return false;
      }
      await waitForPrior;
      if (!currentSendScope() || (!retainedRef && sendEpoch !== ctx._viewEpoch) || (localQueue && localQueue.cancelled)) return false;
      const api = retainedApi || ctx._api();
      const submissionId = sendOptions?.taskId && /^[a-zA-Z0-9_-]{1,64}$/.test(sendOptions.submissionId || '')
        ? sendOptions.submissionId : retrySource ? 'ui-' + global.crypto.randomUUID()
          : 'ui-' + Date.now().toString(36) + '-' + (++ctx._submissionSeq).toString(36);
      if (!wasRunning && ctx._pendingBaseline) ctx._pendingBaseline.submissionId = submissionId;
      if (failedDraft.requirement) {
        failedDraft.requirement.submissionId = submissionId;
        if (!failedDraft.requirement.conversationId && currentSendView())
          failedDraft.requirement.conversationId = String(ctx._sessionId || retainedRef || '');
      }
      if (localQueue) localQueue.submissionId = submissionId;
      if (retrySource) failedDraft.firstSendRetry = { intentId: retrySource.intentId, attemptId: submissionId };
      if (currentSendView()) {
        ctx._retryDraft = null;
        const displayPlugins = selectedPlugins.length ? selectedPlugins : resolvedPlugins;
        ctx._rememberSubmission(submissionId, {
          ...failedDraft,
          files: sentFiles.slice(),
          // A queued requirement may need its confirmed inputs after acknowledgement.
          plugins: retrySource || sendTaskExecution?.assignmentPluginId ? failedDraft.plugins : displayPlugins.map(item => ({
            pluginId: item.pluginId, name: item.name, version: item.version, scopeLabel: item.scopeLabel,
          })),
        });
      }
      const submissionRef = retainedRef || ctx._ref; if (!api || !submissionRef) return false;
      const submissionSnapshot = ctx._snap;
      if (failedDraft.requirement) failedDraft.requirement.deliveryState = 'uncertain';
      const turnOptions = {
        plugins: resolvedPlugins,
        sentAt,
        projectId: sendProjectId,
        requestedAt: sendOptions?.requestedAt,
        ...(creation?.exit && !resolvedPlugins.length ? { clearPluginSelection: true } : {}),
        inputPreparation: sendOptions?.inputPreparation || {
          userText: composerText,
          ...( !composerText.trim() && attachmentRefs.length ? { fallback: true } : {}),
        },
        submissionId,
        // Only an explicit requirement action can create a task receipt.
        taskId: sendTaskId,
        taskExecution: sendTaskExecution,
        retry: Boolean(sendOptions && sendOptions.retry),
        skills: skillSubmission.skills.slice(),
      };
      checkCreator();
      creators?.bindSubmission?.(creation || homeDraft?.creation, submissionId, sentAt);
      const r = retrySource
        ? await api.retryFirstSendInPlace(retrySource.intentId, retrySource.attemptId, submissionRef, text, attachmentRefs, turnOptions)
        : await api.send(submissionRef, text, attachmentRefs, turnOptions);
      if (r?.ok === false && r.notSent === true && r.code === 'SESSION_NOT_FOUND' && !r.uncertain)
        sendOptions?.onAdmission?.({ notSent: true, code: r.code });
      // Do not show an optimistic queue row while a normal send is still
      // being acknowledged. The runtime can accept the turn immediately
      // even when the renderer briefly classified the previous snapshot as
      // busy; only a confirmed queued receipt should enter the queue UI.
      if (localQueue && r?.queued === true) {
        localQueue.visible = true;
        localQueue.serverId = r.queueId || localQueue.serverId;
      }
      if (failedDraft.requirement && r) failedDraft.requirement.deliveryState = r.ok ? 'accepted' : 'rejected';
      if (!currentSendScope()) return false;
      if (r?.ok && !localQueue?.cancelled) markSent?.(allocatedId);
      if (r?.ok === false) sendOptions?.onRefusal?.(r.reason);
      if (r?.ok && currentSendView()) creators?.sent?.(ctx, creation || homeDraft?.creation);
      if (r?.ok && priorFailure?.draft.text === draftText &&
          (priorFailure.draft.requirement?.taskId || '') === (failedDraft.requirement?.taskId || '') &&
          ctx._failedConversationDrafts.get(sendDraftKey) === priorFailure) ctx._failedConversationDrafts.delete(sendDraftKey);
      if (sendEpoch !== ctx._viewEpoch || submissionRef !== ctx._ref) {
        if (!r?.ok) retainFailure(r?.reason || '发送未能确认，请重试');
        return Boolean(r && r.ok);
      }
      if (localQueue && r && r.queueId) localQueue.serverId = r.queueId;
      if (localQueue && localQueue.cancelled && r && r.queueId && typeof api.cancelQueued === 'function') {
        await api.cancelQueued(submissionRef, r.queueId);
        if (!currentSendView()) return false;
      }
      if (r?.ok && r.workflowRun && global.PluginDebugCard) void PluginDebugCard.open({ ref: submissionRef, mode: 'conversation' });
      if (retrySource && r?.attachmentWarnings?.length) global.petSay?.(r.attachmentWarnings[0]);
      if (r && r.snapshot && ctx._snap === submissionSnapshot) ctx._snap = r.snapshot;
      /*
       * The main process rewrites task messages with requirements or rework feedback, so
       * transcript text cannot reliably match optimistic text. Remove the optimistic bubble once
       * send is accepted and let server queue/transcript rows take over.
       */
      // Cloud ACKs can precede the transcript poll. Keep the submitted text
      // visible until its authoritative echo arrives; cloud sends do not
      // rewrite the user's text like requirement/workflow submissions do.
      const cloudEchoPending = submissionSnapshot?.cloudHandoff?.phase === 'committed' && !r?.workflowRun;
      if ((sendTaskId || r?.workflowRun) && r && r.ok && !cloudEchoPending) {
        ctx._pending = ''; ctx._pendingAttachmentNames = []; ctx._pendingPlugins = []; ctx._pendingBaseline = null;
      }
      if (!r || !r.ok) {
        retainFailure(r && r.reason || '发送未能确认，请重试');
        ctx._submissionDrafts.delete(submissionId);
        if (r?.code === 'WORKFLOW_CONTINUATION_NOT_SENT') {
          if (ctx._pendingBaseline?.submissionId === submissionId) {
            ctx._pending = ''; ctx._pendingAttachmentNames = []; ctx._pendingPlugins = []; ctx._pendingBaseline = null;
          }
          if (useComposer && input && input.dataset?.editRevision === entryRevision && !input.value &&
              ctx._conversationDraftText(sendDraftKey) === draftText) {
            ctx._restoreConversationDraft(sendDraftKey);
            ctx._failedConversationDrafts.delete(sendDraftKey);
          }
          global.petSay?.(global.SoduWorkI18n?.translateText?.(r.reason) || r.reason);
          void global.PluginDebugCard?.open?.({ ref: submissionRef, mode: 'conversation' });
        } else if (r?.notSent === true && r.accepted === false && ['HISTORY_PENDING_USER_TAIL_CHANGED', 'WORKSPACE_RELOCATION_REQUIRED'].includes(r.code)) {
          ctx._localQueue = ctx._localQueue.filter(row => row !== localQueue);
          retirePendingHistory(submissionRef, api, r.reason, r.code);
          ctx._fail('这一轮没发出去', r.reason, failedDraft, r);
        } else if (!wasRunning) ctx._fail('这一轮没发出去', r && r.reason, failedDraft, r);
        else if (!global.SoduWorkQuotaNotice?.show(r) && typeof petSay === 'function') petSay((r && r.reason) || '排队消息没有发出去');
      } else {
        // A late receipt must preserve new text/skills typed after this send.
        ctx._rememberConversationDraft();
        if (fromComposer) ctx._taskAttachments.push(...sentFiles);
        if (global.ChatChrome && !r.queued) ChatChrome.confirmHistory(ctx.refreshHistory);
      }
      return Boolean(r && r.ok && !(localQueue && localQueue.cancelled));
    } catch (error) {
      // Preparation may reject after an earlier synchronous UI hook has failed.
      void Promise.resolve(attachmentRefsPromise).catch(() => {});
      retainFailure(String(error && error.message || error));
      if (!currentSendView()) return false;
      sendOptions?.onRefusal?.(error?.detail);
      if (!wasRunning) ctx._fail('这一轮没发出去', String((error && error.message) || error), failedDraft, error);
      else if (!global.SoduWorkQuotaNotice?.show(error) && typeof petSay === 'function') petSay('排队消息没有发出去');
      return false;
    } finally {
      releaseSubmit();
      if (typeof ctx._finishSendState === 'function') ctx._finishSendState(sendToken);
      if (currentSendView()) ctx._localQueue = ctx._localQueue.filter((row) => row !== localQueue);
      if (currentSendView() && ctx._snap) ctx._render();
    }
    } finally { releasePreflight(); }
  }

  function _paintOpening() {
    const el = ctx._mount();
    const list = el && el.querySelector('#nchatList');
    if (!list || list.childElementCount) return;   // Preserve existing user input.
    const label = global.SoduWorkI18n
      ? global.SoduWorkI18n.html('chat.opening', '正在打开对话…')
      : '<span>正在打开对话…</span>';
    list.innerHTML =
      '<div class="nchat-opening">' +
        '<div class="nchat-opening-status" role="status" aria-live="polite" aria-atomic="true">' +
          '<span class="nchat-opening-spinner" aria-hidden="true"></span>' + label + '</div>' +
        '<div class="nchat-opening-preview" aria-hidden="true">' +
          '<div class="nchat-opening-prompt"></div><div class="nchat-opening-reply">' +
            '<span class="nchat-opening-line"></span><span class="nchat-opening-line"></span>' +
            '<span class="nchat-opening-line"></span></div></div></div>';
  }
  return { _dismissHistoryWait, _ensureOnce, _ensure, _retryOpenChat, _openHistoryDraft, _retryRemoteWorkflow, _awaitBounded, _send, _sendCore, _paintOpening, _syncRunnerTaskGoal };
  }
  function ordinaryFirstSend(ctx, turn = {}) {
    const options = ctx._sessionOptions || {};
    return !ctx._ref && !ctx._sessionId && !ctx._openingTask && (!options.intent || options.intent === 'chat') &&
      options.mode !== 'goal' && !options.pluginEditId &&
      !ctx._pendingLibraryIds?.length && !ctx._messageAttachments?.libraryItems?.()?.length &&
      !ctx._activeCollabTaskId && !turn.taskId && !options.taskRef &&
      !options.taskSession && !options.acceptanceSession && !options.automationId && !options.appRequestId &&
      !options.nativeRelay && global.__deskPanel !== 'chatbar' && Boolean(ctx._api()?.startFirstSend);
  }
  global.ChatSessionController = { create, ordinaryFirstSend };
})(window);
