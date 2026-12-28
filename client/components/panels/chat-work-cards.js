/* Work forms belong to the conversation. Persist structured fields and original attachments, never DOM nodes or callbacks. */
(function (global) {
  'use strict';
  const WORK_CARD_READ_TIMEOUT_MS = 30000;
  const supported = id => ['work.requirement.create', 'work.task.create', 'work.automation.create'].includes(id);
  const json = value => JSON.parse(JSON.stringify(value));
  const actionId = id => id === 'work.task.create' ? 'work.requirement.create' : id;
  const selectionFields = ['adapterId', 'modelName', 'modelLabel', 'reasoningEffort', 'thinkingLevel'];
  const validMode = mode => ['standard', 'readonly', 'full'].includes(mode);
  function selectionOf(value) {
    const selected = Object.fromEntries(selectionFields.map(name => [name,
      typeof value?.[name] === 'string' ? value[name] : (name === 'adapterId' ? 'pi' : '')]));
    if (value?.modelProviderId) selected.modelProviderId = value.modelProviderId;
    // This is the requested mode for a future first send. Neither an access
    // policy nor a one-time consent is serializable as a draft choice.
    const mode = value?.requestedAccessMode || value?.accessMode;
    if (validMode(mode)) selected.requestedAccessMode = mode;
    return selected;
  }
  const validSelection = value => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(name => selectionFields.includes(name) || (name === 'modelProviderId' && typeof value[name] === 'string') ||
      (name === 'requestedAccessMode' && validMode(value[name]))) &&
    selectionFields.every(name => typeof value[name] === 'string');
  const savedLabels = {
    title: '标题', note: '说明', pendingChange: '补充要求', check: '验收标准', checklist: '验收标准',
    acceptance: '验收标准', acceptanceCriteria: '验收标准', tags: '标签', priority: '优先级', due: '截止日期',
    kind: '类型', visibility: '可见范围', triageStage: '需求阶段', who: '执行人', assigneeName: '负责人',
    every: '重复周期', runAt: '运行时间', onceAt: '运行时间', atHour: '小时', atMinute: '分钟', weekday: '星期',
    weekdays: '星期', monthDays: '每月日期', monthDayPolicy: '月末处理', startDate: '开始日期', endDate: '结束日期',
    customRule: '自定义规则', timeZone: '时区', retryLimit: '重试次数', retryDelayMinutes: '重试间隔（分钟）',
    enabled: '启用', flow: '工作流', status: '状态', result: '处理结果', warn: '提示',
  };
  const savedValues = {
    priority: { urgent: '紧急', critical: '紧急', high: '高', normal: '普通', low: '低' },
    kind: { requirement: '需求', task: '任务', bug: '缺陷', other: '其它' },
    visibility: { related: '仅相关人可见', team: '团队可见' },
    status: { todo: '待办', doing: '进行中', done: '已完成', cancelled: '已取消' },
    every: { once: '仅一次', hourly: '每小时', daily: '每天', weekly: '每周', monthly: '每月', custom: '自定义' },
    triageStage: { intake: '待整理', clarifying: '待澄清', ready: '可执行' },
    monthDayPolicy: { last_day: '当月最后一天', skip: '跳过' },
  };
  function create(ctx) {
    const sessions = new Map(), fileBytes = new WeakMap(), draftSelections = new Map();
    const pageSlots = new WeakMap();
    // Independent of the current account. An authorized editor is a separate
    // record and cannot be carried across a change of the operation scope.
    let localView = null;
    let active = null, viewSession = '', sharedView = false, reserve = null, scopeEpoch = 0, navigation = 0;
    const scope = () => String(global.SoduWorkAPI?.taskStorageKey?.('ops') || '');
    const key = (owner, sessionId) => owner + '\n' + sessionId;
    const rows = (owner, sessionId) => {
      const name = key(owner, sessionId);
      if (!sessions.has(name)) sessions.set(name, new Map());
      return sessions.get(name);
    };
    const owned = record => record.owner === scope() && record.scopeEpoch === scopeEpoch;
    const current = record => record.sessionId === String(ctx._sessionId || '') &&
      (record.historyOnly ? localView?.records.get(record.id) === record : owned(record));
    const displayed = () => localView?.records || rows(scope(), viewSession);
    const tell = message => global.petSay?.(message);
    const isRequirement = record => record.actionId === 'work.requirement.create';
    const isInline = record => isRequirement(record) || record.actionId === 'work.automation.create';
    const messageOwner = (index, snapshot = ctx._snap) => snapshot?.history?.messageIndices?.[index] ??
      ((Number(snapshot?.history?.messageStart) || 0) + index);
    function transcriptAnchor() {
      const messages = ctx._snap?.messages || [], last = messages.at(-1);
      return { after: messages.length ? messageOwner(messages.length - 1) : -1,
        messageKey: String(last?.taskOutputKey || ''), at: Date.now() };
    }
    function timeline(messages = [], start = 0, snapshot = ctx._snap) {
      if (!viewSession || viewSession !== String(ctx._sessionId)) return [];
      const positions = [];
      for (const record of displayed().values()) {
        if (!isInline(record) && !record.historyOnly) continue;
        const anchor = record.seed?.transcriptAnchor;
        let index = -1;
        if (anchor && Number.isSafeInteger(anchor.after) && anchor.after >= -1) {
          const matched = anchor.messageKey ? messages.findIndex(m => m.taskOutputKey === anchor.messageKey) : -1;
          index = matched >= 0 ? matched + 1 : messages.findIndex((_, i) => messageOwner(i, snapshot) > anchor.after);
          if (index < 0) index = messages.length;
          // An anchor preceding the loaded native window belongs in older history.
          if (matched < 0 && index === 0 && messageOwner(0, snapshot) > anchor.after + 1) continue;
        } else {
          const created = Number(record.createdAt) || 0;
          index = created ? messages.findIndex(m => (Number(m.sentAt || m.completedAt) || 0) > created) : 0;
          if (index < 0) index = messages.length;
          if (index === 0 && messageOwner(0, snapshot) > 0) continue;
        }
        if (index >= start) positions.push({ id: record.id, index });
      }
      return positions;
    }
    function mountedSlot(record) {
      const saved = pageSlots.get(record)?.deref();
      if (saved?.isConnected) return saved;
      const list = ctx._mount?.()?.querySelector('#nchatList');
      return list && [...list.children].find(node => node.dataset.workCardSlot === record.id) || null;
    }
    const cardHost = record => current(record) ? mountedSlot(record) : null;
    function hasCreatedTask(taskId, sessionId = ctx._sessionId) {
      if (!taskId || !sessionId || String(sessionId) !== String(ctx._sessionId)) return false;
      return [...rows(scope(), String(sessionId)).values()].some(record => current(record) && !record.sharedOnDevice && isRequirement(record) &&
        record.state?.phase === 'succeeded' && String(record.state.receipt?.id || '') === String(taskId) &&
        !record.state.receipt.gone && (!record.state.ownerScope || record.state.ownerScope === scope()));
    }
    const ownsDraft = record => owned(record) && draftSelections.get(key(record.owner, record.sessionId)) === record;
    function activeDraft() {
      if (ctx._ref || ctx._snap?.workOnly !== true || !ctx._sessionId || (localView && !localView.draft)) return null;
      const record = draftSelections.get(key(scope(), String(ctx._sessionId)));
      return localView && localView.draft !== record ? null : record;
    }
    const draftActive = () => Boolean(activeDraft());
    function draftRecord(sessionId, selection, revision = 0, dirty = false) {
      const record = {owner:scope(), scopeEpoch, sessionId:String(sessionId), selection:selectionOf(selection),
        revision, dirty, version:0, pending:null, error:''};
      draftSelections.set(key(record.owner, record.sessionId), record); return record;
    }
    function applyDraftSelection(record) {
      const { requestedAccessMode, ...selection } = record.selection;
      const options = ctx._sessionOptions;
      if (options.accessMode !== requestedAccessMode || options.adapterId !== selection.adapterId) {
        delete options.accessConsentId;
        delete options.accessDraftId;
      }
      if (requestedAccessMode) options.accessMode = requestedAccessMode;
      else delete options.accessMode;
      Object.assign(options, {modelProviderId:''}, selection);
      ctx._model = selection.modelName ? {id:selection.modelName, label:selection.modelLabel || selection.modelName} : null;
      ctx._snap = { ...ctx._snap, adapterId:selection.adapterId,
        modelSelection:{name:selection.modelName, providerId:selection.modelProviderId || '', model:ctx._model} };
    }
    function captureSelection() {
      const record = activeDraft();
      if (!record) return null;
      const selected = selectionOf(ctx._sessionOptions);
      if (JSON.stringify(selected) !== JSON.stringify(record.selection)) {
        record.selection = selected; record.version++; record.dirty = true;
      }
      return record;
    }
    async function persistSelection(record) {
      if (!ownsDraft(record)) return false;
      if (record.pending) {
        await record.pending;
        if (record.pending || (record.dirty && !record.error)) return persistSelection(record);
        return !record.error && !record.dirty && ownsDraft(record);
      }
      if (!record.dirty) return !record.error;
      const version = record.version;
      record.writing = {selection:{...record.selection}, revision:record.revision};
      record.pending = (async () => {
        try {
          const api = ctx._api();
          if (!api?.saveWorkDraftSelection) throw Error('当前客户端无法保存会话模型选择，请重新启动更新后的客户端');
          const result = await api.saveWorkDraftSelection(record.sessionId, record.writing);
          if (!ownsDraft(record)) return;
          if (!result?.ok || !validSelection(result.draftSelection) || !Number.isSafeInteger(result.draftSelectionRevision) ||
              result.draftSelectionRevision <= record.revision)
            throw Object.assign(Error(result?.reason || '会话模型选择没有确认写入'), {code:result?.code});
          record.revision = result.draftSelectionRevision; record.error = ''; record.errorCode = '';
          record.dirty = record.version !== version;
        } catch (error) {
          if (!ownsDraft(record)) return;
          record.error = String(error?.message || error); record.errorCode = error?.code || ''; record.dirty = true;
          if (current(record)) { tell('会话模型选择尚未保存：' + record.error + '。原选择已保留，请重试发送。'); ctx._paintBar?.(); }
        } finally { record.writing = null; }
      })();
      await record.pending; record.pending = null;
      if (record.dirty && !record.error) return persistSelection(record);
      return !record.error && !record.dirty && ownsDraft(record);
    }
    async function saveDraftSelection() {
      const record = captureSelection();
      if (!record) return true;
      record.error = ''; return persistSelection(record);
    }
    async function ensureDraftSelectionSaved() {
      if (!draftActive()) return true;
      const owner = scope(), epoch = ctx._viewEpoch, authEpoch = scopeEpoch, id = ctx._sessionId;
      const saved = await saveDraftSelection();
      return saved && owner === scope() && epoch === ctx._viewEpoch && authEpoch === scopeEpoch && id === ctx._sessionId;
    }
    const draftSelectionError = () => draftSelections.get(key(scope(), String(ctx._sessionId)))?.error || '';
    function fail(record, error) {
      record.error = String(error?.message || error || '写入会话失败');
      if (owned(record)) tell('工作卡片尚未写入会话：' + record.error + '。请重试保存后再关闭客户端。');
      paint();
    }
    async function fileData(file) {
      if (fileBytes.has(file)) return fileBytes.get(file);
      const pending = (async () => {
        if (typeof file.arrayBuffer !== 'function') throw Error('附件原件尚未准备好，请等待加载完成');
        const bytes = new Uint8Array(await file.arrayBuffer());
        const guard = global.ConnectorSecretFile;
        if (guard && (guard.named(file.name) || guard.marked(bytes))) throw Error(guard.warning);
        let binary = '';
        for (let start = 0; start < bytes.length; start += 16384) binary += String.fromCharCode(...bytes.subarray(start, start + 16384));
        return {name: file.name, type: file.type || '', lastModified: file.lastModified || 0, data: btoa(binary)};
      })();
      fileBytes.set(file, pending);
      try { return await pending; } catch (error) { fileBytes.delete(file); throw error; }
    }
    function queue(record) {
      record.dirty = true;
      clearTimeout(record.timer);
      // Coalesce disk writes while typing; flush immediately on navigation and submission.
      record.timer = setTimeout(() => { record.timer = null; void persist(record); }, 180);
    }
    async function persist(record) {
      clearTimeout(record.timer); record.timer = null;
      if (!owned(record)) return;
      if (record.pending) {
        await record.pending;
        // A write continuation may start another write; wait until the latest submitted state reaches disk.
        if (record.pending || (record.dirty && !record.error)) return persist(record);
        return;
      }
      if (!record.dirty) return;
      const version = record.version, state = json(record.state || {}), files = record.files.slice();
      const draft = {id: record.id, actionId: record.actionId, prompt: record.prompt,
        seed: json(record.seed), state, closed: Boolean(record.closed), revision: record.revision || 0};
      record.dirty = false;
      record.pending = (async () => {
        try {
          draft.files = await Promise.all(files.map(fileData));
          if (!owned(record)) return;
          const result = await ctx._api().saveWorkCard(record.sessionId, draft);
          if (!owned(record)) return;
          if (!result?.ok) throw Error(result?.reason || '会话存储没有确认写入');
          record.revision = result.card?.revision || record.revision;
          record.createdAt = result.card?.createdAt || record.createdAt;
          if (result.display && localView && viewSession === record.sessionId) {
            localView.saved.set(record.id, result.display);
            // A closed editor must be authorized again on the next click.
            const visible = localView?.records.get(record.id);
            if (record.closed && active !== record && record.version === version &&
                (visible === record || visible?.historyOnly))
              showSavedRecord(result.display, record);
          }
          record.persistedVersion = version;
          record.error = '';
          if (record.version !== version) record.dirty = true;
        } catch (error) { record.dirty = true; fail(record, error); }
      })();
      await record.pending; record.pending = null;
      if (record.dirty && !record.error) return persist(record);
      paint();
    }
    function update(record, snapshot) {
      if (!snapshot || !owned(record)) return;
      const {files, ...state} = snapshot;
      record.state = json(state);
      if (Array.isArray(files)) record.files = files.slice();
      record.version++; queue(record); paint();
    }
    function capture() {
      captureSelection();
      if (!active || !current(active)) return;
      const controller = active.actionId === 'work.automation.create' ? global.WorkAutomationSheet : global.WorkEntrySheet;
      const snapshot = controller?.capture?.();
      if (snapshot) update(active, snapshot);
    }
    function detach() {
      global.WorkAutomationView?.closeDetail?.();
      void saveDraftSelection();
      navigation++;
      capture();
      const previous = active;
      active = null; viewSession = ''; sharedView = false; localView = null;
      if (previous) void persist(previous);
    }
    async function restoreRequirement(record) {
      const state = record.state || {}, receipt = state.receipt;
      const epoch = ctx._viewEpoch, nav = navigation;
      const eligible = () => !record.sharedOnDevice && !ctx._snap?.sharedOnDevice &&
        (!ctx._snap?.localReplica || ctx._snap.execution?.canContinueOnDevice === true) && current(record) && epoch === ctx._viewEpoch && nav === navigation &&
        record.actionId === 'work.requirement.create' && state.phase === 'succeeded' && receipt?.id && !receipt.gone &&
        (!state.ownerScope || state.ownerScope === scope()) && !ctx._collabTasks?.has(receipt.id) &&
        !global.ChatCollaborationStore?.isQueueRemoved?.(record.sessionId, receipt.id);
      if (!eligible() || !global.SoduWorkAPI?.getTask) return;
      // A historical success receipt can outlive the requirement or its access.
      // Verify Hub state before changing the active task or native binding.
      let task;
      try { task = await global.SoduWorkAPI.getTask(receipt.id); } catch (_) { return; }
      if (!eligible() || String(task?.id || '') !== String(receipt.id) ||
          task.readOnly || task.canViewExecution === false || task.archivedAt) return;
      const executionChat = String(task.workRouting?.conversationTurn?.conversationId || '');
      if (executionChat && executionChat !== String(ctx._sessionId)) return;
      // Once the runtime fixes its requirement scope, even empty/nonempty
      // changes are incompatible (the native binding API enforces the same).
      const established = ctx._snap?.requirementContext;
      if (established) {
        const context = task.executionContext || task.workRouting?.executionContext || {};
        const projectId = String(task.projectId || '');
        const repoId = String(task.repoId || task.repo?.id || context.repoId || context.repo?.id || '');
        if (projectId !== String(established.projectId || '') || repoId !== String(established.repoId || '')) return;
      }
      const session = {...ctx._sessionOptions, ...ctx.sessionInfo?.(), sessionId:ctx._sessionId,
        model:ctx._workModel?.() || ctx._sessionOptions?.modelName || '', ...ctx._snap?.requirementContext};
      if (global.RequirementSessionContext?.compatibility(task, session)) return;
      // A receipt only queues work. Drafts and resumable history previews
      // acquire a native binding on explicit dispatch, never on save.
      ctx._bindCollaborationTask?.(receipt.id, task.title || receipt.title || state.draft?.title || '',
        {persist:Boolean(ctx._ref && !ctx._snap?.localReplica), taskMeta:task});
    }
    async function restoreRequirements() {
      // Passive readers already display saved receipts and any authorized task bindings.
      // Reopening history cannot create a new native binding from an old receipt.
      if (!ctx._sessionId || ctx._snap?.localReplica || localView) return;
      await Promise.all([...rows(scope(), String(ctx._sessionId)).values()].map(restoreRequirement));
    }
    function hooks(record, options) {
      const epoch = ctx._viewEpoch, originalBridge = options.bridge || ctx._chatDraftBridge?.() || {};
      const isView = () => current(record) && ctx._viewEpoch === epoch && active === record;
      const bridge = {...originalBridge};
      // Once the creation card belongs to this conversation, successful saving shows a receipt without opening another execution session.
      delete bridge.onPersisted; delete bridge.onCreated;
      // Capture the originating view in callbacks; after navigation, retain the receipt without binding the task to the new conversation.
      for (const name of ['onCreated', 'onPersisted', 'onTaskStored', 'onOpen', 'onOpenDetail', 'clearAtts']) {
        if (typeof bridge[name] === 'function') bridge[name] = (...args) => { if (isView()) return originalBridge[name](...args); };
      }
      const seed = {...record.seed, ...options, bridge, cardId: record.id,
        ...(isInline(record) ? { cardHost: () => {
          const host = cardHost(record);
          host?.replaceChildren();
          return host;
        } } : {}),
        onCardState: snapshot => update(record, snapshot),
        onBeforeSubmit: async snapshot => {
          if (!owned(record)) throw Error('账号或服务已变化，请重新打开工作卡片');
          update(record, snapshot);
          const submittingVersion = record.version;
          await persist(record);
          if (!owned(record) || record.error || record.dirty || (record.persistedVersion ?? -1) < submittingVersion) {
            throw Error(record.error || '工作卡片提交状态尚未写入会话，请重试');
          }
        },
        onCardClose: () => {
          if (!owned(record)) return;
          // Closing an inline requirement also clears the action picker. This
          // prevents the next ordinary chat turn from inheriting a stale
          // requirement-creation selection after the card is cancelled.
          ctx._pluginMention?.clearAction?.();
          record.closed = true; record.version++; queue(record);
          if (active === record) active = null;
          paint();
        },
        onCreated: (...args) => {
          if (!isView()) return;
          const restored = restoreRequirement(record);
          options.onCreated?.(...args);
          return restored;
        }};
      if (options.cardRecord) {
        seed.cardState = {...json(record.state), files: record.files.slice()};
        seed.restoreCard = true;
      }
      delete seed.cardRecord;
      return seed;
    }
    async function ensureConversation(title, fromShared) {
      if (ctx._sessionId && !fromShared) return ctx._sessionId;
      if (reserve) return fromShared ? false : reserve;
      const owner = scope(), epoch = ctx._viewEpoch, authEpoch = scopeEpoch, nav = navigation;
      const api = ctx._api();
      if (!api?.reserveWorkConversation || !api?.saveWorkCard) throw Error('当前客户端尚不支持保存工作卡片，请重新启动更新后的客户端');
      reserve = (async () => {
        const selected = selectionOf(fromShared ? {} : ctx._sessionOptions);
        const result = await api.reserveWorkConversation({title: String(title || '工作记录').slice(0, 100),
          cwd: fromShared ? undefined : ctx._sessionOptions?.cwd || undefined, draftSelection:selected});
        if (owner !== scope() || epoch !== ctx._viewEpoch || authEpoch !== scopeEpoch || nav !== navigation) return false;
        if (!result?.ok || !result.sessionId) throw Error(result?.reason || '没有建立会话，内容已保留');
        if (fromShared) {
          // Reserve under the current account before leaving the shared transcript.
          // Enter normally so its reader and composer are detached together.
          const id = String(result.sessionId);
          if (id === ctx._sessionId || !await ctx.enter('', id, { chatTitle: result.title || title, passiveHistory: true })) return false;
          if (ctx._sessionId !== id || sharedView || !ctx._snap?.workOnly) return false;
          void ctx.refreshHistory?.();
          return id;
        }
        ctx._sessionId = String(result.sessionId); ctx._draftKey = ctx._sessionId;
        // A model or runtime switch can already have painted a partial draft.
        ctx._snap = {status:'idle', messages:[], tools:[], ...result.snapshot, ...ctx._snap, workOnly:true};
        draftRecord(ctx._sessionId, selected, result.draftSelectionRevision || 0,
          !Number.isSafeInteger(result.draftSelectionRevision));
        if (result.presence?.cwd) ctx._wd = {dir: result.presence.cwd, name: '工作区'};
        global.ChatChrome?.resume(result.title || title); global.ChatChrome?.identify(ctx._sessionId);
        if (ctx._sessionOptions?.sidebarProjectId) global.WorkspaceShell?.fileChatInProject?.(ctx._sessionId,
          ctx._sessionOptions.sidebarProjectId, {id: ctx._sessionId});
        void ctx.refreshHistory?.(); ctx._render?.();
        return ctx._sessionId;
      })();
      try { return await reserve; } finally { reserve = null; }
    }
    async function prepare(command, options = {}) {
      if (!supported(command?.id)) return options;
      const openingScope = scope(), openingEpoch = ctx._viewEpoch, authEpoch = scopeEpoch;
      const editing = options.cardRecord && localView?.records.get(options.cardRecord.id) === options.cardRecord &&
        !options.cardRecord.historyOnly && current(options.cardRecord);
      if (localView && !editing && (options.cardRecord || options.restoreCard)) return null;
      const fromShared = !editing && !!ctx._sessionId && (sharedView && viewSession === ctx._sessionId || ctx._snap?.sharedOnDevice === true);
      if (fromShared && (options.cardRecord || options.restoreCard)) return null;
      const files = fromShared ? ctx._messageAttachments?.files?.().slice() || [] : null;
      const sessionId = await ensureConversation(command.title || command.text, fromShared);
      if (!sessionId || ctx._sessionId !== sessionId || openingScope !== scope() || authEpoch !== scopeEpoch ||
          !fromShared && openingEpoch !== ctx._viewEpoch) return null;
      if (fromShared) {
        // Only the explicitly submitted material follows the user's action. Never
        // carry the shared session's form callbacks, workspace or task bindings.
        options = { source: options.source, attachmentContext: options.attachmentContext, conversationContext: options.conversationContext,
          requestedAt: options.requestedAt, bindingContext: {},
          bridge: { ...ctx._chatDraftBridge?.(), atts: () => files, clearAtts() {} } };
        tell('已在当前账号的新会话中打开草稿，原会话已保留');
      }
      const owner = scope(), id = actionId(command.id);
      if (!ctx._api()?.saveWorkCard) throw Error('会话卡片存储不可用，请重新启动客户端');
      if (!options.cardRecord && !options.proposal && !options.restoreCard && String(command.text || '').trim()
        && active && current(active) && active.actionId === id && global.WorkEntrySheet?.active?.()) {
        return hooks(active, options);
      }
      capture();
      if (active) void persist(active);
      let record = options.cardRecord;
      if (!record) {
        const seed = {};
        for (const name of ['source', 'attachmentContext', 'bindingContext', 'proposal', 'saveOnly', 'triageStage', 'projectId', 'visibility', 'requestedAt']) {
          if (options[name] !== undefined) seed[name] = json(options[name]);
        }
        if (options.conversationContext) {
          const {files, ...context} = options.conversationContext; seed.conversationContext = json(context);
        }
        seed.parseText = command.parseText || command.text || '';
        if (id === 'work.requirement.create' || id === 'work.automation.create') seed.transcriptAnchor = transcriptAnchor();
        seed.model = typeof options.model === 'function' ? options.model() : options.model || ctx._workModel?.() || '';
        record = {id: 'card-' + crypto.randomUUID(), owner, scopeEpoch, sessionId, actionId: id, prompt: command.text || '',
          seed, state: {phase: 'loading'}, files: [], closed: false, version: 0, revision: 0};
        rows(owner, sessionId).set(record.id, record);
        if (localView && viewSession === sessionId) localView.records.set(record.id, record);
        queue(record);
      }
      if (record.sharedOnDevice || record.owner !== owner || record.sessionId !== sessionId) return null;
      active = record; viewSession = sessionId; record.closed = false;
      if (isInline(record)) ctx._render?.();
      paint();
      return hooks(record, options);
    }
    // Direct app requests use the same durable work card as ordinary creation,
    // without sending a second AI turn or requiring a second Save click.
    async function runAutomation(params, authorize) {
      const seed=await prepare({id:'work.automation.create',text:params.text,title:'创建'+(params.context?.appName || '即用')+'的计划'},{source:'web-app'});
      if(!seed)throw Error('创建对话已变化，请重新发起');
      const record=active;
      active=null; paint();
      let creating=false;
      try {
        const result=await global.WorkAutomationDirect.create(params,{authorize,
          onBeforeCreate:async value=>{
            await seed.onBeforeSubmit({phase:'submitting',proposal:value});
            if(!owned(record))throw Error('账号已变化，请重新提交');
            creating=true;paint();
          }});
        update(record,{phase:result.ok?'succeeded':'error',proposal:record.state.proposal,
          receipt:result.schedule || null,createdId:result.schedule?.id || '',
          uncertain:!!result.uncertain,error:result.reason || ''});
        await persist(record);paint();
        return {...result,...(record.error?{historyWarning:record.error}:{})};
      }catch(error){
        update(record,{...record.state,phase:'error',uncertain:creating,error:String(error.message || error)});
        await persist(record);paint();throw error;
      }
    }
    function sharedRequirementId(record) {
      const { phase, receipt } = record.state;
      return record.sameHub && isRequirement(record) && phase === 'succeeded' && !receipt?.gone &&
        global.RequirementsDetail?.open && receipt?.id;
    }
    function showSavedRecord(card, old) {
      const record = { ...card, sessionId: viewSession, historyOnly: true, version: navigation };
      const slot = pageSlots.get(old);
      if (slot) pageSlots.set(record, slot);
      localView.records.set(card.id, record);
    }
    function keepDraft(record, {draftSelection, draftSelectionRevision}) {
      if (!record) return false;
      if (record.revision > draftSelectionRevision) return true;
      if (record.revision === draftSelectionRevision) return Boolean(record.pending || record.dirty);
      // A device page can see the intermediate write before its IPC reply. Keep
      // queued edits only when the revision and all fields match that write.
      const write = record.writing;
      if (!write || write.revision + 1 !== draftSelectionRevision || !validSelection(write.selection)) return false;
      // Match the native writer's whitespace normalization and adapter default.
      return [...selectionFields, 'modelProviderId', 'requestedAccessMode'].every(name => {
        const field = write.selection[name]?.trim() || (name === 'adapterId' ? 'pi' : '');
        return field === (draftSelection[name] || '');
      });
    }
    function showLocalHistory(value) {
      if (!value?.sessionId || value.sessionId !== String(ctx._sessionId)) return false;
      const saved = new Map((value.cards || []).map(card => [card.id, card]));
      navigation++;
      active = null; viewSession = value.sessionId; sharedView = false;
      localView = { saved, records: new Map(), workOnly: value.workOnly, warning: value.warning };
      if (value.workOnly && !ctx._ref && validSelection(value.draftSelection) &&
          Number.isSafeInteger(value.draftSelectionRevision) && value.draftSelectionRevision > 0) {
        const latest = draftSelections.get(key(scope(), viewSession));
        localView.draft = keepDraft(latest, value) ? latest :
          draftRecord(viewSession, value.draftSelection, value.draftSelectionRevision);
        applyDraftSelection(localView.draft);
      }
      for (const card of saved.values()) showSavedRecord(card);
      return true;
    }
    async function openSaved(record, button) {
      if (!current(record) || !cardHost(record)) return;
      const nav = navigation, epoch = ctx._viewEpoch, owner = scope(), authEpoch = scopeEpoch;
      const valid = () => nav === navigation && epoch === ctx._viewEpoch && owner === scope() &&
        authEpoch === scopeEpoch && current(record);
      const result = await ctx._api().editWorkCard(record.sessionId, record.id, record.revision);
      if (!valid() || !cardHost(record)) return;
      if (!result?.ok) throw Object.assign(Error(result?.reason || '当前无法操作，请稍后重试'), { code: result?.code });
      const value = result.card;
      if (result.sessionId !== record.sessionId || value?.id !== record.id || value.actionId !== record.actionId ||
          (value.revision || 0) !== record.revision) throw Error('工作卡片已变化，请重新打开会话');
      if (isRequirement(record) && value.state?.phase === 'succeeded' && value.state.receipt?.id &&
          !value.state.receipt.gone && global.RequirementsDetail?.open)
        return global.RequirementsDetail.open(value.state.receipt.id);
      if (record.actionId === 'work.automation.create' &&
          (record.state.phase === 'succeeded' || value.state?.phase === 'succeeded')) {
        if (value.state?.phase !== 'succeeded') throw Error('工作卡片已变化，请重新打开会话');
        return global.WorkAutomationView.openDetail(value.state, button);
      }
      const files = (value.files || []).map(file => new File([Uint8Array.from(atob(file.data), c => c.charCodeAt(0))],
        file.name, {type: file.type, lastModified: file.lastModified}));
      const editor = { ...value, files, owner, scopeEpoch, sessionId: record.sessionId, version: navigation };
      const list = rows(owner, record.sessionId);
      if (list.get(record.id)?.pending || list.get(record.id)?.dirty) throw Error('卡片尚未保存，请稍后重试');
      const slot = pageSlots.get(record);
      if (slot) pageSlots.set(editor, slot);
      list.set(record.id, editor);
      localView.records.set(record.id, editor);
      let accepted = false;
      try {
        accepted = await activate(editor);
        if (!accepted) throw Error('工作表单没有打开，请重试');
      } catch (error) {
        if (!current(editor)) return;
        throw error;
      } finally {
        if (!accepted && localView?.records.get(record.id) === editor && !editor.pending && !editor.dirty) {
          if (active === editor) active = null;
          localView.records.set(record.id, record);
          list.delete(record.id);
          paint();
        }
      }
    }
    async function activate(record) {
      if (!current(record) || rows(record.owner, record.sessionId).get(record.id) !== record) return false;
      if (isInline(record) && ctx._mount?.()?.querySelector('#nchatList') && !cardHost(record)) return false;
      if (record.sharedOnDevice) {
        // A local receipt is a link, never a grant to edit or retry another user's submission.
        const taskId = sharedRequirementId(record);
        if (taskId) return global.RequirementsDetail.open(taskId);
        if (ctx._hasConversationDraft?.('new')) {
          tell('新对话已有草稿，请先处理草稿再复制工作记录');
          return false;
        }
        const { draft, proposal } = record.state;
        const title = draft?.title || proposal?.title;
        const text = [title, draft?.note || record.prompt].filter(Boolean).join('\n\n');
        return global.WorkspaceHost.open('create', { newSession: true, tab: 'chat',
          pluginId: actionId(record.actionId), historyDraftText: text });
      }
      // Closing one editor to open another is silent in the form components, so
      // its close callback cannot mark the previous record as closed. Mark and
      // persist it here before replacing the active editor.
      const previous = active && active !== record ? active : null;
      capture();
      if (previous) {
        previous.closed = true;
        previous.version++;
        queue(previous);
        active = null;
        void persist(previous);
      }
      global.WorkEntrySheet?.close?.(false, true);
      return ctx._openWorkAction({id: record.actionId, text: record.prompt, parseText: record.seed.parseText},
        {...record.seed, cardRecord: record});
    }
    async function restore(sessionId) {
      if (!sessionId || !ctx._api()?.workCards) return null;
      localView = null;
      const owner = scope(), epoch = ctx._viewEpoch, authEpoch = scopeEpoch, nav = ++navigation;
      let expired = false, timer;
      const valid = () => !expired && owner === scope() && epoch === ctx._viewEpoch && authEpoch === scopeEpoch && nav === navigation;
      const load = async () => {
        let list = rows(owner, sessionId);
        await Promise.all([...list.values()].map(record => persist(record)));
        if (!valid()) return {stale: true};
        const pendingSelection = draftSelections.get(key(owner, String(sessionId)));
        if (pendingSelection) {
          pendingSelection.error = '';
          if (!await persistSelection(pendingSelection) &&
              !['STALE_DRAFT_SELECTION', 'WORK_CONVERSATION_STARTED'].includes(pendingSelection.errorCode)) {
            return valid() ? {blocked:true, reason:pendingSelection.error || '会话模型选择尚未保存，请重试'} : {stale:true};
          }
        }
        if (!valid()) return {stale: true};
        const readVersion = pendingSelection?.version;
        const result = await ctx._api().workCards(sessionId);
        if (!valid()) return {stale: true};
        if (!result?.ok) {
          const reason = String(result?.reason || '工作卡片暂时无法读取，请重新打开这条会话');
          tell('工作卡片读取失败：' + reason); return {blocked: true, reason};
        }
        // Account aliases resolve to the owned source archive in the main
        // process. Keep restored cards and later edits under that same identity.
        if (result.sessionId && result.sessionId !== sessionId) {
          sessionId = String(result.sessionId);
          list = rows(owner, sessionId);
        }
        if (result.workOnly && !ctx._ref && (result.draftSelection !== null && result.draftSelection !== undefined) &&
            (!validSelection(result.draftSelection) || !Number.isSafeInteger(result.draftSelectionRevision) || result.draftSelectionRevision < 0)) {
          return {blocked:true, reason:'会话模型选择格式异常，请重新打开会话后重试'};
        }
        // A newly shared archive must not inherit an earlier editable receipt from this view.
        sharedView = result.sharedOnDevice === true;
        if (sharedView) list.clear();
        for (const value of result.cards || []) {
          const existing = list.get(value.id);
          if (existing?.dirty || existing?.pending) continue;
          const files = (value.files || []).map(file => new File([Uint8Array.from(atob(file.data), c => c.charCodeAt(0))],
            file.name, {type: file.type, lastModified: file.lastModified}));
          // Preserve object identity so pending submission callbacks update the restored card.
          list.set(value.id, Object.assign(existing || {}, value, {files, owner, scopeEpoch, sessionId,
            sharedOnDevice: sharedView, sameHub: result.sameHub === true, version: sharedView ? nav : existing?.version || 0}));
        }
        const retainedDraft = !ctx._ref && ctx._sessionId === String(sessionId) && ctx._snap?.workOnly === true;
        ctx._sessionId = String(sessionId); ctx._draftKey = ctx._sessionId; viewSession = ctx._sessionId;
        if (result.workOnly && !ctx._ref) {
          const selected = result.draftSelection || (retainedDraft ? ctx._sessionOptions : {});
          const latest = draftSelections.get(key(owner, String(sessionId)));
          // A user can select another model while this same form is being read.
          // Keep that newer choice and its pending write instead of the older reply.
          const record = latest && (latest !== pendingSelection || latest.version !== readVersion) ? latest
            : draftRecord(sessionId, selected, result.draftSelectionRevision || 0, !result.draftSelection);
          ctx._snap = {status: 'idle', messages: [], tools: [], workOnly: true};
          applyDraftSelection(record);
          global.ChatChrome?.resume(result.presence?.title || ctx._sessionOptions?.chatTitle || '工作记录');
          global.ChatChrome?.identify(sessionId);
          if (result.presence?.cwd) ctx._wd = {dir: result.presence.cwd, name: '工作区'};
          ctx._render?.();
        } else {
          draftSelections.delete(key(owner, String(sessionId)));
          if (result.workOnly === false && retainedDraft) {
            // Another window may already have initialized this archive. Its
            // runtime now owns the selection; pending draft options must neither
            // trigger another draft write nor override the authoritative resume.
            for (const name of [...selectionFields, 'modelProviderId', 'accessMode', 'accessConsentId', 'accessDraftId']) delete ctx._sessionOptions[name];
            ctx._model = null; ctx._snap = {...ctx._snap, workOnly:false};
            for (const name of ['adapterId', 'displayName', 'modelSelection', 'thinking']) delete ctx._snap[name];
          }
        }
        ctx._render?.(); paint();
        // Successful requirement receipts are durable conversation content. Older
        // detail navigation marked them closed; still restore those receipts,
        // while keeping deliberately dismissed drafts and automation unchanged.
        if (result.workOnly) void restoreActive().catch(error => {
          if (valid()) tell(error?.message || '工作卡片暂时无法展开，请点击卡片重试');
        });
        return result;
      };
      // Card recovery precedes runtime opening, so the runtime watchdog cannot
      // bound this wait. Fence late replies without cancelling durable writes.
      try {
        return await Promise.race([load(), new Promise(resolve => {
          timer = setTimeout(() => {
            const current = valid();
            expired = true;
            resolve(current ? {blocked: true, reason: '工作卡片暂时无法读取，请重新打开这条会话'} : {stale: true});
          }, WORK_CARD_READ_TIMEOUT_MS);
        })]);
      } catch (_) {
        // Normalize rejected reads to the same recoverable archive result as
        // a timeout, while keeping obsolete navigation failures silent.
        return valid() ? {blocked: true, reason: '工作卡片暂时无法读取，请重新打开这条会话'} : {stale: true};
      } finally { clearTimeout(timer); }
    }
    async function restoreActive() {
      if (localView) return;
      const last = [...rows(scope(), String(ctx._sessionId)).values()].filter(record =>
        !record.sharedOnDevice && !(record.actionId==='work.automation.create' && record.seed.source==='web-app') &&
        (!record.closed || (isRequirement(record) && record.state.phase === 'succeeded'))).at(-1);
      if (last) await activate(last);
    }
    function paint() {
      if (!viewSession || viewSession !== String(ctx._sessionId)) return;
      const host = ctx._mount?.()?.querySelector('.nchat-draft');
      if (!host) return;
      let history = host.querySelector('[data-work-card-history]');
      if (!history) { history = document.createElement('section'); history.dataset.workCardHistory = ''; history.className = 'nchat-work-history'; host.prepend(history); }
      history.replaceChildren();
      if (localView?.warning) {
        const warning = document.createElement('p'); warning.className = 'cp-warn';
        warning.setAttribute('role', 'status'); warning.textContent = localView.warning; history.appendChild(warning);
      }
      for (const record of displayed().values()) {
        if (record.error) {
          const error = document.createElement('div'); error.className = 'cp-warn'; error.setAttribute('role', 'status');
          error.textContent = '卡片尚未写入会话：' + record.error + ' ';
          const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重试保存';
          retry.onclick = () => { record.error = ''; void persist(record); }; error.appendChild(retry); history.appendChild(error);
        }
        paintRecord(record, isInline(record) || record.historyOnly ? cardHost(record) : history);
      }
      history.hidden = !history.childElementCount;
    }
    function paintPage(page) {
      if (!viewSession || viewSession !== String(ctx._sessionId)) return;
      const records = displayed();
      for (const slot of page.querySelectorAll('[data-work-card-slot]')) {
        const record = records.get(slot.dataset.workCardSlot);
        if (!record || (!isInline(record) && !record.historyOnly) || !current(record)) continue;
        // The reading window may evict this page. Retain neither the page DOM nor its messages.
        pageSlots.set(record, new WeakRef(slot));
        paintRecord(record, slot);
      }
    }
    // Reuse the live receipt templates without mounting a singleton editor,
    // reading the current account's tasks or attaching submission handlers.
    function paintReceipt(record, row, values) {
      const { phase, receipt } = record.state;
      if (phase !== 'succeeded' || !receipt || !isInline(record) || (receipt.gone && !isRequirement(record))) return null;
      const requirement = isRequirement(record);
      const renderer = requirement ? global.ComposeDraftSubmit : global.WorkAutomationSheet;
      if (!renderer?.renderReceipt || (requirement && !ctx.esc)) return null;
      const append = (parent, className) => {
        const node = document.createElement('div');
        node.className = className; parent.appendChild(node);
        return node;
      };
      const prefix = requirement ? 'wes' : 'waz';
      row.className = 'nchat-work-record pui-surface pui-surface-inline ' + prefix + '-plugin-surface';
      const layer = append(row, prefix + '-layer entered' + (requirement ? ' is-task is-inline is-complete' : ''));
      const body = append(append(layer, prefix + '-sheet'), prefix + '-body');
      const title = values.title || record.prompt;
      if (requirement) {
        renderer.renderReceipt(append(body, 'wes-task-host cp-draft show'), {
          ...receipt, title, priority: values.priority, kind: values.kind, esc: ctx.esc,
          variant: 'sheet', persistent: true, historyOnly: true,
        });
      } else {
        renderer.renderReceipt(body, { ...values, title }, { name: values.assigneeName }, null, { historyOnly: true });
      }
      return body;
    }
    function savedDetails(record, values, expanded) {
      const details = document.createElement('details'); details.className = 'nchat-work-saved';
      details.open = expanded;
      const summary = document.createElement('summary'); summary.textContent = '已保存的内容';
      const fields = document.createElement('dl');
      const add = (label, value, name) => {
        const term = document.createElement('dt'), description = document.createElement('dd');
        term.textContent = label; description.dataset.userContent = '';
        if (name === 'tags' && Array.isArray(value)) {
          description.className = 'nchat-work-tags';
          for (const tag of value) {
            const chip = document.createElement('span'); chip.className = 'rq-tag-chip';
            chip.textContent = tag; description.appendChild(chip);
          }
        } else if (['check', 'checklist', 'acceptance', 'acceptanceCriteria'].includes(name) && Array.isArray(value)) {
          description.className = 'cp-cks';
          value.forEach((item, index) => {
            const line = document.createElement('div'); line.className = 'cp-ck';
            const number = document.createElement('span'); number.className = 'cp-ck-n';
            number.textContent = String(index + 1);
            const text = document.createElement('span'); text.textContent = item;
            line.append(number, text); description.appendChild(line);
          });
        } else description.textContent = Array.isArray(value) ? value.join('\n') : String(value);
        fields.append(term, description);
      };
      for (const [name, label] of Object.entries(savedLabels)) {
        const value = values[name];
        if (value === null || value === undefined || value === '') continue;
        const labels = name === 'kind' ? { ...savedValues.kind, ...global.Requirements?.kinds } : savedValues[name];
        add(label, typeof value === 'boolean' ? value ? '是' : '否' :
          labels && Object.hasOwn(labels, value) ? labels[value] : value, name);
      }
      if (record.files?.length) add('附件', record.files.map(file => file.name));
      if (record.state.error) add('上次操作提示', record.state.error);
      if (!fields.childElementCount) return null;
      details.append(summary, fields);
      return details;
    }
    function paintSaved(record, row, expanded, status, title) {
      const { draft, proposal, receipt, phase } = record.state;
      const values = { ...draft, ...proposal, ...receipt };
      const body = paintReceipt(record, row, values);
      if (!body) row.append(status, title);
      const details = body ? null : savedDetails(record, values, expanded ?? Boolean(localView.workOnly));
      if (!isInline(record) || (phase === 'succeeded' && receipt?.gone)) {
        if (details) row.appendChild(details);
        return;
      }
      const button = body ? body.querySelector('[data-cp-history-open],[data-waz-open]') : document.createElement('button');
      if (!body) {
        button.type = 'button'; button.className = 'sw-btn sw-btn-subtle';
        button.textContent = phase === 'succeeded' ? isRequirement(record) ? '查看需求' : '查看自动化' :
          phase === 'cancelled' ? '查看记录' : phase === 'submitting' ? '确认保存结果' : '继续编辑';
      }
      const feedback = document.createElement('span'); feedback.setAttribute('role', 'status');
      feedback.hidden = true;
      button.onclick = async () => {
        if (!current(record) || button.disabled) return;
        button.disabled = true; feedback.hidden = true;
        try { await openSaved(record, button); }
        catch (error) {
          if (!current(record)) return;
          const denied = error?.code === 'WORK_CARD_FORBIDDEN' || error?.status === 403;
          if (denied && phase === 'succeeded' && global.SoduWorkNotifications?.localToast) {
            const message = isRequirement(record) ? '当前账号无权查看此需求，请切换账号后重试。' : '当前账号无权查看此自动化，请切换账号后重试。';
            global.SoduWorkNotifications.localToast(global.SoduWorkI18n?.t?.(message) || message, 4000);
            return;
          }
          feedback.textContent = denied ? '无权操作' : String(error?.message || '当前无法操作，请稍后重试');
          feedback.hidden = false;
        } finally { button.disabled = false; }
      };
      if (body) button.parentElement.appendChild(feedback);
      else row.append(button, feedback);
      if (details) row.appendChild(details);
    }
    function paintRecord(record, destination) {
      // A requirement is prepared asynchronously. Keep its transcript slot empty
      // until the parsed draft is ready, otherwise the conversation briefly shows
      // an empty card before the form has any meaningful content.
      if (active === record && isRequirement(record) && record.state?.phase === 'loading' &&
          !cardHost(record)?.querySelector('.pui-surface')) return;
      if (active === record && (!isRequirement(record) || cardHost(record)?.querySelector('.pui-surface'))) return;
      if (!destination) return;
      // Closing a form paints before the queued write settles. A successful
      // flush can leave both revisions unchanged, but must unblock the action.
      const saving = record.closed && (record.pending || (record.dirty && !record.error));
      const saveState = saving ? 'saving' : record.closed && record.error ? 'retry' : '';
      const version = (record.historyOnly ? 'history:' : '') + String(record.version || 0) + ':' + String(record.revision || 0) + ':' + saveState;
      if ((isInline(record) || record.historyOnly) && destination.dataset.workCardVersion === version &&
          destination.querySelector('.nchat-work-record')) return;
      const expanded = record.historyOnly ? destination.querySelector('.nchat-work-saved')?.open : undefined;
      if (isInline(record) || record.historyOnly) destination.replaceChildren();
      destination.dataset.workCardVersion = version;
      const row = document.createElement('article'); row.className = 'cp-card nchat-work-record';
      const prompt = document.createElement('p'); prompt.className = 'nchat-work-prompt';
      const prefix = document.createElement('span');
      prefix.textContent = record.actionId === 'work.automation.create' ? '【自动化】：' : isRequirement(record) ? '【需求】：' : '【工作记录】';
      const content = document.createElement('span');
      content.dataset.userContent = '';
      content.textContent = record.prompt;
      prompt.append(prefix, content);
      const title = document.createElement('strong');
      const savedTitle = record.state.receipt?.title || record.state.draft?.title || record.state.proposal?.title || record.prompt;
      if (savedTitle) title.dataset.userContent = '';
      title.textContent = savedTitle || '工作记录';
      const status = document.createElement('span');
      status.textContent = record.seed.source==='web-app' && record.state.phase==='loading'?'正在整理计划…':({succeeded:record.state.receipt?.enabled === false ? '已停用' : '已创建', cancelled:'已取消', submitting:'正在保存', loading:'待完善', error:'需要处理'})[record.state.phase] || '草稿 · 尚未创建';
      if (record.historyOnly) {
        if (record.state.receipt?.gone) status.textContent = '已删除';
        if (record.state.phase === 'submitting') status.textContent = '上次提交尚未确认';
        if (record.state.phase === 'submitted') status.textContent = '已提交';
        const turnPrompt = isInline(record) && global.PluginUIHost?.turnPrompt;
        if (!turnPrompt) row.appendChild(prompt);
        paintSaved(record, row, expanded, status, title);
        destination.appendChild(row);
        if (turnPrompt && record.prompt) turnPrompt(row, prefix.textContent + record.prompt);
        return;
      }
      const open = document.createElement('button'); open.type = 'button'; open.className = 'cp-ghost';
      open.textContent = record.state.phase === 'succeeded' ? '查看创建结果' : record.state.phase === 'cancelled' ? '查看记录' : '继续编辑';
      if (record.sharedOnDevice) {
        if (record.state.phase === 'submitting') status.textContent = '上次提交尚未确认';
        if (record.state.draft?.note && record.state.draft.note !== record.prompt)
          content.textContent += '\n' + record.state.draft.note;
        open.textContent = sharedRequirementId(record) ? '查看需求' : '复制到新对话';
      }
      // A closed editor with a pending or failed write must not reopen its old
      // form. Let the user retry the durable write first, then require a fresh
      // explicit edit authorization from the passive projection.
      if (saveState) {
        open.textContent = saving ? '正在保存' : '重试保存';
        open.disabled = Boolean(saving);
        open.onclick = () => {
          if (record.pending) return;
          record.error = '';
          void persist(record);
        };
      } else if (!record.sharedOnDevice && record.actionId === 'work.automation.create' && record.state.phase === 'succeeded') {
        open.textContent = '查看自动化';
        open.disabled = Boolean(record.state.receipt?.gone);
        open.onclick = () => {
          if (!current(record) || !cardHost(record)) return;
          global.WorkAutomationView.openDetail(record.state, open);
        };
      } else open.onclick = () => { void activate(record).catch(error => tell(error.message)); };
      row.append(prompt, status, title, open); destination.appendChild(row);
    }
    async function flush(options = {}) {
      const owner = scope(), authEpoch = scopeEpoch, epoch = ctx._viewEpoch;
      const sessionId = String(options.sessionId || ''), taskId = String(options.taskId || '');
      const valid = () => owner === scope() && authEpoch === scopeEpoch &&
        (!sessionId || epoch === ctx._viewEpoch && sessionId === String(ctx._sessionId));
      const selected = record => !record.sharedOnDevice && owned(record) && (!sessionId || record.sessionId === sessionId);
      const receiptMatches = record => record.state?.phase === 'succeeded' &&
        record.state.receipt?.id === taskId && !record.state.receipt.gone;
      let reason = '';
      captureSelection();
      for (const record of draftSelections.values()) if (selected(record)) {
        record.error = '';
        if (!await persistSelection(record)) reason ||= record.error || '会话模型选择尚未保存，请重试';
      }
      const receipts = [];
      for (const list of sessions.values()) for (const record of list.values()) {
        if (!selected(record) || taskId && !receiptMatches(record)) continue;
        receipts.push(record);
        record.error = ''; await persist(record);
        if (record.error || record.dirty || record.pending) reason ||= record.error || '工作卡片尚未确认写入会话，请重试';
      }
      if (!valid()) return {ok:false, stale:true, reason:'会话已切换，请在目标会话重试'};
      if (taskId && !receipts.some(receiptMatches)) reason ||= '这条需求的创建回执尚未准备好，请重试';
      return reason ? {ok:false, reason} : {ok:true};
    }
    function clearScope() {
      scopeEpoch++; navigation++;
      for (const list of sessions.values()) for (const record of list.values()) clearTimeout(record.timer);
      active = null; sharedView = false; sessions.clear(); draftSelections.clear();
      if (viewSession && viewSession === String(ctx._sessionId) && !ctx._ref && ctx._snap?.workOnly) {
        if (localView) localView.draft = null;
        ctx._sessionOptions = { passiveHistory:true, adapterId:'pi' };
        ctx._model = null;
        ctx._snap = { ...ctx._snap, adapterId:'pi', modelSelection:null };
        ctx._paintBar?.();
      }
      if (localView && viewSession === String(ctx._sessionId)) {
        const previous = localView.records;
        localView.records = new Map();
        for (const card of localView.saved.values()) showSavedRecord(card, previous.get(card.id));
        for (const record of previous.values()) if (!localView.saved.has(record.id)) mountedSlot(record)?.replaceChildren();
        paint();
      } else { viewSession = ''; localView = null; }
    }
    return {prepare, restore, restoreActive, restoreRequirements, showLocalHistory, capture, detach, flush, clearScope, paint, paintPage, timeline, hasCreatedTask,
      draftActive, saveDraftSelection, ensureDraftSelectionSaved, draftSelectionError, runAutomation};
  }
  global.ChatWorkCards = {create};
})(window);
