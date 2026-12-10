(function (global) {
  'use strict';
  let key = '', info, ctx, draft, store, loaded, initialized, disposed = false, restoring = 0, initializing = false, hydrated = false;
  let tail = Promise.resolve(), generation = 0, submission = null, pending = null, restoredTarget = false;
  let lastNotice = '', lastReport = '', lastFiles = [], filesVersion = '';
  let loadFailed = false;
  let preparingSubmission = false;
  let outstandingWrites = 0;
  const failedWrites = new Set();
  let textMirror, writer = '';
  let restoredPlugins = [];
  const pluginSources = new Map();
  const records = new Map(), scheduled = new Map();
  const originalCreate = global.ChatDraftRecovery.create;
  const ordinary = files => (Array.isArray(files) ? files : []).filter(file =>
    global.ConversationAttachments?.inputText?.(file) === undefined);
  const input = () => document.getElementById('nchatInput');
  const activeKey = () => String(info?.taskId || global.SoduWorkMobileSession?.taskId?.(ctx?._ref) || 'new');
  const mirrorKey = id => 'soduwork.mobile.draft-text.v1:' + JSON.stringify([key, id]);
  function rememberText(value, id) {
    try {
      global.localStorage.setItem(mirrorKey(id), JSON.stringify({writer,
        revision: records.get(id)?.revision || 0, text: value?.text || '', updatedAt: Date.now()}));
    } catch (error) {notice(error);}
  }
  function advanceMirror(id, revision) {
    try {
      const mirror = JSON.parse(global.localStorage.getItem(mirrorKey(id)) || 'null');
      // A newer edit in this page shares our committed revision, but another
      // page's mirror must never be rewritten by this page's late transaction.
      if (mirror?.writer === writer) global.localStorage.setItem(mirrorKey(id), JSON.stringify({...mirror, revision}));
    } catch (error) {notice(error);}
  }
  function notice(error) {
    const message = '草稿尚未保存到本机，请保留当前页面：' + String(error?.message || error);
    if (!disposed && message !== lastNotice) {lastNotice = message; global.petSay?.(message);}
  }
  function target() {
    const value = global.SoduWorkMobileSession?.draftTarget?.();
    return value?.runnerId && ['cloud', 'work-computer'].includes(value.runnerKind)
      ? {runnerId: value.runnerId, runnerKind: value.runnerKind, name: String(value.name || '')} : null;
  }
  function snapshot() {
    const editor = input();
    if (!editor || !ctx) return null;
    const files = ordinary(ctx._messageAttachments?.files?.());
    if (files.length !== lastFiles.length || files.some((file, index) => file !== lastFiles[index])) {
      lastFiles = files.slice(); filesVersion = global.crypto.randomUUID();
    }
    const plugins = (ctx._pluginMention?.selected?.() || []).map(item => {
      const saved = restoredPlugins.find(row => row.pluginId === item.pluginId);
      // The immutable desktop id includes its runner and checksum. Never store
      // runtime instructions, grants, credentials or plugin parameter values.
      return {pluginId: String(item.pluginId || ''), name: String(item.name || ''),
        ...(global.SoduWorkMobileComposerActions?.builderActionId?.() === item.pluginId ? {builderAction: true} : {}),
        clientId: String(saved?.clientId || item.clientId || pluginSources.get(item.pluginId) || '')};
    }).filter(item => item.pluginId);
    return {text: String(ctx._messageAttachments?.submissionText?.(editor.value) ?? editor.value),
      files: files.map(file => ({name: file.name, type: file.type || '', lastModified: file.lastModified || 0, blob: file})),
      filesVersion, plugins, sidebarProject:global.SoduWorkComposerProjects?.draft?.(),
      target: target(), pending, updatedAt: Date.now()};
  }
  const payload = value => value && (value.text || value.files.length || value.plugins?.length || value.sidebarProject || value.pending) ? value : null;
  const signature = value => value === null ? 'empty' : JSON.stringify([value.text, value.filesVersion, value.target, value.plugins, value.sidebarProject,
    value.pending?.messageId, value.pending?.taskId]);
  function save(value, id = activeKey()) {
    if (loadFailed) return Promise.reject(Error('旧草稿尚未读取，暂不覆盖本机记录，请重新打开'));
    if (!key || !store) return Promise.reject(Error('本机草稿存储尚未就绪'));
    value = payload(value);
    const stamp = signature(value);
    if (scheduled.get(id) === stamp) return tail;
    scheduled.set(id, stamp);
    rememberText(value, id);
    outstandingWrites++;
    const operation = tail.catch(() => {}).then(async () => {
      const previous = records.get(id) || await store.read(key, id);
      records.set(id, previous);
      const stored = value?.pending ? {...value, pending: {messageId: value.pending.messageId,
        taskId: value.pending.taskId, fingerprintBlob: value.pending.fingerprintBlob}} : value;
      const revision = await store.write(key, id, stored, previous.revision);
      records.set(id, {revision, value}); advanceMirror(id, revision); lastNotice = '';
      failedWrites.delete(id);
    });
    tail = operation;
    operation.catch(error => {failedWrites.add(id); if (scheduled.get(id) === stamp) scheduled.delete(id); notice(error);})
      .finally(() => {outstandingWrites--;});
    return operation;
  }
  function report(value) {
    if (!value || !info || disposed) return;
    const body = {text: value.text, hasAttachments: value.files.length > 0,
      actionId: global.SoduWorkMobileComposerActions?.selected?.() || ''};
    const stamp = JSON.stringify(body);
    if (stamp === lastReport) return;
    lastReport = stamp;
    global.SoduWorkMobileBridge?.call('draft', body).catch(error => {
      if (lastReport === stamp) lastReport = ''; if (!disposed) global.petSay?.(error.message);
    });
  }
  function changed() {
    if (restoring) return;
    if (initializing) {generation++; return;}
    if (!info || !hydrated || disposed) return;
    const value = snapshot(); if (!value) return;
    // Desktop clears the composer before its asynchronous send. Keep that
    // snapshot until its receipt, while recording later user edits.
    if (submission) {
      if (!submission.cleared) return;
      if (!submission.edited && !value.text && !value.files.length && !value.plugins.length) return;
      submission.edited = true;
    }
    restoredPlugins = restoredPlugins.filter(row => value.plugins.some(item => item.pluginId === row.pluginId));
    report(value); void save(value).catch(() => {});
  }
  function suppress(action) {
    restoring++;
    try {return action();} finally {restoring--;}
  }
  global.ChatDraftRecovery.create = function (context) {
    ctx = context;
    draft = originalCreate.call(this, new Proxy(context, {get(object, name, receiver) {
      if (name === '_draftStorageKey') {
        if (!key) throw Error('Draft identity is not ready');
        return 'soduwork.mobile.conversation-drafts.v1:' + key;
      }
      return Reflect.get(object, name, receiver);
    }}));
    const remember = draft._rememberConversationDraft;
    draft._rememberConversationDraft = function (...args) {const result = remember(...args); changed(); return result;};
    for (const name of ['_withConversationDraftRestore', '_restoreConversationDraft']) {
      const method = draft[name]; draft[name] = (...args) => suppress(() => method(...args));
    }
    const failed = draft._restoreFailedDraft;
    draft._restoreFailedDraft = (...args) => {const result = suppress(() => failed(...args)); changed(); return result;};
    const clear = draft._clearConversationDraft;
    draft._clearConversationDraft = function (id, options) {
      const result = suppress(() => clear(id, options));
      if (submission && options?.preserveRequirement) submission.cleared = true;
      else if (info && hydrated && !restoring && !disposed) void save(null, String(id || activeKey())).catch(() => {});
      return result;
    };
    return draft;
  };
  async function initialize(value) {
    const identity = String(value.identity || value.scope || '');
    if (!identity) throw Error('账号尚未就绪，请重新打开对话');
    if (key && (key !== identity || initialized && String(info.taskId || 'new') !== String(value.taskId || 'new'))) {
      disposed = true; throw Error('账号或会话已切换，请重新打开对话');
    }
    key = identity; info = value;
    if (initialized) return initialized;
    writer = global.crypto?.randomUUID?.() || String(Date.now()) + Math.random();
    try {
      textMirror = JSON.parse(global.localStorage.getItem(mirrorKey(activeKey())) || 'null');
    } catch (_) {}
    store = global.SoduWorkMobileDraftStore?.create();
    const start = generation; initializing = true;
    initialized = (async () => {
      try {
        if (!store) throw Error('当前页面无法保存附件草稿');
        if (info.clearNewDraft === true && !info.taskId) {
          for (const id of new Set([String(info.discardDraftId || 'new'), 'new'])) await save(null, id);
          suppress(() => {global.NativeChat.clearDraft(info.discardDraftId || 'new'); global.NativeChat.clearDraft('new');});
          draft?._flushConversationDrafts();
        }
        const record = records.get(activeKey()) || await store.read(key, activeKey());
        if (disposed || key !== identity) return;
        records.set(activeKey(), record); loaded = {record, start};
        pending = record.value?.pending || null;
        if (pending?.fingerprintBlob) pending = {...pending, fingerprint: await pending.fingerprintBlob.text()};
      } catch (error) {if (!disposed) {loadFailed = true; loaded = {record: null, start}; notice(error);}}
      finally {initializing = false;}
    })();
    return initialized;
  }
  function restore() {
    if (!loaded || disposed || !ctx || !input()) return;
    const row = loaded.record, value = row?.value;
    if (generation === loaded.start && row && !info.clearNewDraft) suppress(() => {
      const editor = input();
      if (Object.prototype.hasOwnProperty.call(info, 'initialDraft')) editor.value = String(info.initialDraft);
      else if (textMirror?.revision === row.revision && typeof textMirror.text === 'string') editor.value = textMirror.text;
      else if (row.revision) editor.value = String(value?.text || '');
      ctx._messageAttachments?.clear?.();
      if (value?.files?.length) ctx._messageAttachments?.add?.(value.files.map(file =>
        new global.File([file.blob], file.name, {type: file.type, lastModified: file.lastModified})), 'draft');
      if (!info.taskId && value?.target && !info.initialPlugin && !info.pluginImprovementTarget) {
        global.SoduWorkMobileSession.setDraftTarget(value.target); restoredTarget = true;
        ctx._composerControls?.render?.();
      }
      if (!info.taskId) global.SoduWorkComposerProjects?.restore(value?.sidebarProject);
      if (!info.initialPlugin && !info.pluginImprovementTarget && Array.isArray(value?.plugins)) {
        restoredPlugins = value.plugins;
        ctx._pluginMention?.restore?.(restoredPlugins);
        global.SoduWorkMobileComposerActions?.restoreBuilderAction?.(restoredPlugins.find(row => row.builderAction === true)?.pluginId || '');
      }
      ctx._messageAttachments?.foldInput?.();
      draft._rememberConversationDraft();
    });
    hydrated = true;
  }
  const session = global.SoduWorkMobileSession;
  function validatePlugins(catalog, plugins, forSubmission = false) {
    for (const selected of plugins) {
      const current = (catalog.items || []).find(row => row.pluginId === selected.pluginId &&
        (!selected.clientId || row.clientId === selected.clientId));
      if (!current || current.enabled === false || current.permissions?.canUse === false ||
          global.ChatPluginMentionModel.availability(current).available !== true) {
        throw Error('原插件版本已变化或不可用，请移除后重新选择；草稿仍保留');
      }
      const visible = ctx._pluginMention?.selected?.().find(item => item.pluginId === selected.pluginId);
      if (forSubmission && visible?.conversationUse?.code === 'restored' &&
          global.ChatPluginMentionModel.normalizePluginInputs(current.conversationInputs || current.inputs).length) {
        throw Error('插件参数尚未恢复，请移除后重新选择并确认参数；草稿仍保留');
      }
    }
  }
  const api = global.soduWorkAPI;
  if (api?.pluginCatalog) {
    const catalog = api.pluginCatalog;
    api.pluginCatalog = async (...args) => {
      const result = await catalog(...args);
      if (disposed) return result;
      // The desktop picker normalizes away clientId. Keep only its identity,
      // and reject partial refreshes that would silently drop a restored chip.
      const selected = snapshot()?.plugins.filter(item => restoredPlugins.some(row => row.pluginId === item.pluginId)) || [];
      validatePlugins(result, selected);
      for (const item of result.items || []) pluginSources.set(item.pluginId, String(item.clientId || ''));
      return result;
    };
  }
  if (session?.setDraftTarget) {
    const set = session.setDraftTarget;
    session.setDraftTarget = value => {const result = set(value); if (!restoring) {restoredTarget = false; changed();} return result;};
  }
  async function withSubmission(action) {
    if (!info) return action();
    if (submission || preparingSubmission) return false;
    preparingSubmission = true;
    let before, id, owner, attempt;
    try {
      const plugins = snapshot()?.plugins || [];
      if (plugins.some(item => restoredPlugins.some(row => row.pluginId === item.pluginId))) {
        try {
          const catalog = await global.soduWorkAPI.pluginCatalog();
          if (disposed || JSON.stringify(snapshot()?.plugins || []) !== JSON.stringify(plugins)) return false;
          validatePlugins(catalog, plugins, true);
        } catch (error) {global.petSay?.('草稿插件暂时无法核对：' + error.message); return false;}
      }
      if (restoredTarget && !info.taskId) {
        try {
          const selected = target(), directory = await session.directory();
          const allowed = directory?.targets?.targets?.some(row => row.runnerId === selected?.runnerId &&
            row.runnerKind === selected?.runnerKind && row.type === 'agent' && row.online === true && row.remote === true);
          if (!allowed) throw Error('草稿原执行位置暂不可用，请重新选择；内容仍保留');
        } catch (error) {global.petSay?.(error.message); return false;}
      }
      before = snapshot(); id = activeKey(); owner = key;
      if (!before) return action();
      try {await save(before, id);} catch (_) {return false;}
      if (disposed || key !== owner) return false;
      attempt = {before, id, cleared: false, edited: false}; submission = attempt;
    } finally {preparingSubmission = false;}
    let accepted = false;
    try {accepted = await action(); return accepted;}
    finally {
      if (submission === attempt) submission = null;
      if (!disposed && key === owner) {
        const current = snapshot();
        if (accepted) {
          restoredPlugins = restoredPlugins.filter(row => current?.plugins.some(item => item.pluginId === row.pluginId));
          pending = null;
          if (current) current.pending = null;
          const next = activeKey();
          if (next !== id) {try {await save(current, next); await save(null, id);} catch (_) {}}
          else {try {await save(current, id);} catch (_) {}}
        } else {
          try {await save(current && (current.text || current.files.length || current.plugins.length || attempt.edited) ? current : {...before, pending}, id);} catch (_) {}
        }
        report(current || before);
      }
    }
  }
  async function prepareSubmission(value) {
    const fingerprintBlob = pending?.fingerprint === value.fingerprint ? pending.fingerprintBlob :
      new global.Blob([value.fingerprint], {type: 'application/json'});
    pending = {...value, fingerprintBlob};
    const valueToSave = submission && !submission.edited ? submission.before : snapshot();
    if (!valueToSave) throw Error('发送草稿尚未就绪');
    await save({...valueToSave, pending}, submission?.id || activeKey());
  }
  global.SoduWorkMobileDrafts = {
    initialize, restore, withSubmission, prepareSubmission,
    pendingSubmission: () => pending,
    releaseSubmission(messageId) {if (pending?.messageId === messageId) {pending = null; changed();}},
    suggest(editor, value) {if (value.taskId && typeof value.suggestedDraft === 'string' && !editor.value.trim()) editor.value = value.suggestedDraft;},
    flush() {draft?._flushConversationDrafts(); changed(); return tail;},
    changed,
  };
  let unloadHost = global;
  try {if (global.top && global.top.location.origin === global.location.origin) unloadHost = global.top;} catch (_) {}
  const guardUnsaved = event => {
    const hasDraft = payload(snapshot()) || submission?.before || [...records.values()].some(row => row.value);
    if (!disposed && (outstandingWrites || failedWrites.size || loadFailed) && hasDraft) {
      event.preventDefault(); event.returnValue = '';
    }
  };
  unloadHost.addEventListener('beforeunload', guardUnsaved);
  global.addEventListener('pagehide', () => {
    draft?._flushConversationDrafts(); disposed = true;
    unloadHost.removeEventListener?.('beforeunload', guardUnsaved);
  });
})(window);
