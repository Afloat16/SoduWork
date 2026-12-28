/* Creation uses the ordinary composer, plugin catalog and turn queue. */
(function (global) {
  'use strict';
  const registry = global.SoduWorkCreatorRegistry;
  const pluginIds = registry.ids;
  let views = new WeakMap();
  let restored = new WeakMap();
  const translate = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const notify = text => global.petSay?.(translate(text));
  const valid = kind => typeof kind === 'string' && Object.hasOwn(pluginIds, kind);
  const enabled = kind => !!registry.get(kind) && global.SoduWorkCreationFlags?.[kind] !== false;
  const selected = rows => rows?.some(row => Object.values(pluginIds).includes(row.pluginId));
  const owner = () => global.SoduWorkAPI?.taskStorageKey?.('ops') || '';
  const field = ctx => global.document.getElementById(ctx.creationStarter ? 'cpInput' : 'nchatInput');
  const activeKind = ctx => Object.keys(pluginIds).find(key => ctx._snap?.activePlugins?.includes(pluginIds[key]));
  const packageCreator = kind => kind === 'plugin' || kind === 'skill';
  const draftKey = ctx => views.get(ctx)?.key || 'new';
  function restricted(ctx) {
    const options = ctx._sessionOptions || {}, snap = ctx._snap || {};
    return global.__deskPanel === 'chatbar' || Boolean(ctx._activeCollabTaskId || ctx._composerRework?.() ||
      options.taskRef || options.taskId || options.acceptanceSession || options.acceptanceExecutionSession ||
      options.taskSession || options.automationId || options.appRequestId || options.nativeRelay || options.intent === 'goal' ||
      options.pluginLock || options.source === 'automation' || snap.requirementContext?.taskId || snap.workOnly ||
      snap.readOnly || snap.cloudHandoff || snap.openBlocked || snap.pluginLock || snap.execution?.taskId ||
      snap.localReplica && !snap.execution?.canContinueOnDevice || ctx._ref && global.PluginDebugCard?.canContinue?.(ctx._ref));
  }
  function info(kind, options = {}) {
    const key = value => typeof value === 'string' && /^[a-z0-9_.:-]{1,120}$/i.test(value) ? value : '';
    return { kind, operation: options.operation === 'improve' ? 'improve' : 'create',
      provider: key(registry.read(() => registry.get(kind)?.provider?.(options.provider))), templateKey: key(options.templateKey),
      assetId: key(options.assetId) };
  }
  // Only persist routing choices. Text, parameters, files and grants have their own owners.
  function sessionState(ctx, state) {
    const id = ctx._sessionId, scope = owner();
    if (!scope || !id || ctx.creationStarter) return;
    const key = 'soduwork.creator.v1:' + scope;
    try {
      const saved = new Map(JSON.parse(global.localStorage.getItem(key) || '[]'));
      if (!state) {
        const row = saved.get(id);
        if (row?.exit) return { exit: true, completed: row.completed === true, savedId: id };
        // Reading an older route while its creator is unavailable must not rewrite it.
        if (valid(row?.kind)) return { ...info(row.kind, row), savedId: id,
          parent: row.parent === registry.get(row.kind)?.parentKind ? row.parent || '' : '' };
        return;
      }
      if (state.savedId === id) return;
      saved.delete(id);
      if (!state.cleared) saved.set(id, state.exit ? { exit: true, completed: state.completed } :
        { ...info(state.kind, state), parent: state.parent });
      global.localStorage.setItem(key, JSON.stringify([...saved].slice(-60)));
      state.savedId = id;
    } catch (_) { /* A live view still works when browser storage is unavailable. */ }
  }
  function open(kind, options = {}) {
    if (!enabled(kind)) return false;
    const creation = info(kind, options);
    const payload = { newSession: true, tab: 'chat', creation,
      prefill: String(options.brief || '').slice(0, 50000),
      pluginEditId: options.pluginEditId, contextPrompts: options.contextPrompts };
    if (global.WorkspaceHost?.open) return global.WorkspaceHost.open('create', payload);
    return global.openComposePanel?.(payload);
  }
  function fill(input, brief) {
    if (!input || !brief) return;
    const current = input.value || '';
    if (!current.includes(brief)) {
      input.value = current ? current + '\n' + brief : brief;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    input.focus();
  }
  function reset(ctx) {
    global.SoduWorkCreationDialogue?.reset(ctx);
    views.delete(ctx);
    restored.delete(ctx);
    ctx._pluginMention?.setCreator?.(null);
  }
  function exit(ctx, state, completed = false) {
    if (views.get(ctx) !== state) return;
    if (state.parent && enabled(state.parent)) return start(ctx, state.parent);
    if (ctx.creationStarter && state.key) return global.openComposePanel({ newSession: true });
    reset(ctx);
    const previous = state.previous || {};
    if (!ctx.creationStarter) {
      const cleared = { exit: true, completed };
      views.set(ctx, cleared);
      sessionState(ctx, cleared);
    }
    if (ctx._pluginMention?.selected?.().some(row => row.pluginId === pluginIds[state.kind])) ctx._pluginMention.clear();
    if (previous.plugins?.length) ctx._pluginMention.restore(previous.plugins);
    if (previous.skills?.length) ctx._skillPicker?.restore?.(previous.skills);
    field(ctx)?.focus();
  }
  function paint(ctx, state) {
    if (state.exit) return;
    ctx._pluginMention?.setCreator?.({
      pluginId: pluginIds[state.kind], exit: () => exit(ctx, state),
    });
  }
  function start(ctx, kind, options = {}) {
    if (!ctx || !enabled(kind)) return false;
    if (restricted(ctx)) {
      notify('已另开创建对话，未带入原任务的内容和权限');
      return open(kind);
    }
    const prior = views.get(ctx);
    if (prior?.key && prior.kind !== kind) return open(kind, options);
    if (prior?.kind === kind) { fill(field(ctx), options.brief); return true; }
    global.SoduWorkCreationDialogue?.reset(ctx);
    const picker = ctx._pluginMention;
    const previous = prior?.previous || {
      plugins: picker?.draft?.() || [], skills: ctx._skillPicker?.selected?.() || [],
    };
    const parent = registry.get(kind).parentKind;
    const state = { ...info(kind, options), previous, key: prior?.key,
      parent: parent && (prior?.kind === parent || prior?.parent === parent) ? parent : '' };
    views.set(ctx, state);
    picker?.clear?.();
    ctx._skillPicker?.restore?.([]);
    paint(ctx, state);
    sessionState(ctx, state);
    const input = field(ctx);
    fill(input, options.brief);
    input?.focus();
    return true;
  }
  function starter(ctx, payload) {
    reset(ctx);
    const data = payload.creation;
    if (!data) {
      if (payload.pluginTrial && payload.pluginId) views.set(ctx, { key: 'trial:' + payload.pluginId });
      else if (typeof payload.skillTrial === 'string' && payload.skillTrial) {
        views.set(ctx, { key: 'skill-trial:' + payload.skillTrial, skillTrial: payload.skillTrial });
      }
      return;
    }
    if (!enabled(data.kind)) return false;
    const target = data.assetId || data.templateKey || data.provider || payload.pluginEditId || '';
    const state = { ...info(data.kind, data), key: ['create', data.kind, data.operation, target].join(':') };
    views.set(ctx, state);
    paint(ctx, state);
    return true;
  }
  function resume(ctx, initial) {
    if (!ctx._pluginMention || restricted(ctx)) return;
    let state = views.get(ctx);
    if (state?.exit && state.sent && Array.isArray(ctx._snap?.activePlugins) && !activeKind(ctx) &&
        !ctx._runtimeBusy?.() && !ctx._localQueue?.length) {
      sessionState(ctx, { cleared: true });
      views.delete(ctx);
      return;
    }
    if (!state) {
      // The message renderer may repaint for every token. Read the account's
      // persisted selection only once for each newly mounted session.
      state = initial;
      if (!state && ctx._sessionId && restored.get(ctx) !== ctx._sessionId) {
        restored.set(ctx, ctx._sessionId);
        state = sessionState(ctx);
      }
      const inherited = activeKind(ctx);
      if (!state && inherited) {
        // A first send can finish after the user navigates away, before its
        // native session ID was available to persist the consumed selection.
        const user = packageCreator(inherited) && ctx._snap.messages?.findLast(row => row.role === 'user');
        const submitted = user?.plugins?.some(item => (item?.pluginId || item) === pluginIds[inherited]);
        state = submitted ? { exit: true, completed: true } : { kind: inherited, inherited: true };
      }
      if (!state) return;
      views.set(ctx, state);
      paint(ctx, state);
    }
    if (!state.inherited && state.savedId !== ctx._sessionId) sessionState(ctx, state);
  }
  function sent(ctx, state) {
    if (!state || views.get(ctx) !== state) return;
    if (packageCreator(state.kind)) {
      // Package creators describe one turn. Keep the exit until the host
      // confirms its active selection changed, without restoring old picks
      // or stealing focus from a newer draft.
      const cleared = { exit: true, completed: true };
      views.set(ctx, cleared);
      sessionState(ctx, cleared);
      ctx._pluginMention?.setCreator?.(null);
      return;
    }
    if (!state.exit) return;
    // A queue receipt is not a selection change. Keep clearing on subsequent
    // messages until the runtime snapshot confirms the transition.
    state.sent = true;
  }
  // Match only explicit requests in the user's own input, never a file, quote or assistant reply.
  function intent(text) {
    const request = String(text || '').trim();
    return registry.all().find(entry => enabled(entry.kind) && registry.read(() => entry.matches(request)) === true)?.kind || '';
  }
  const pending = new WeakMap();
  function prepare(ctx, text, files, allowIntent = true) {
    if (global.ConnectorSecretFile?.marked(text) || files?.some(file => global.ConnectorSecretFile?.named(file.name))) {
      notify(global.ConnectorSecretFile.warning);
      return false;
    }
    const picker = ctx._pluginMention;
    let state = views.get(ctx);
    // The plugin picker and restored drafts can select a built-in without
    // opening its creator. Bind the same local projection before any send.
    const picks = picker?.selected?.() || [];
    const picked = !state?.kind && picks.length === 1 && picks[0].builtIn &&
      registry.all().find(entry => entry.project && entry.pluginId === picks[0].pluginId);
    if (picked) state = { ...info(picked.kind), key: state?.key };
    // Never infer a credential recipient from the paste itself. Only an
    // already selected local creator may replace it with a public message.
    const sensitive = global.CreationCredentials.sensitiveSubmission(text);
    if (state) pending.delete(state);
    if (sensitive && (!state?.kind || state.exit)) {
      notify('请先移除凭据或敏感文件，授权时再安全填写');
      return false;
    }
    // Completing a setup allows the next explicit request immediately. A manual
    // dismissal still suppresses re-selection on the next send.
    if ((!state || state.sent || state.completed) && allowIntent && !restricted(ctx) && !picker?.action?.() && !picks.length &&
        !ctx._skillPicker?.selected?.()?.length) {
      const kind = intent(text);
      if (enabled(kind) && start(ctx, kind)) state = views.get(ctx);
    }
    if (!state?.kind || state.exit) return state;
    if (!enabled(state.kind)) {
      notify('创建助手不可用，内容已保留，请重试');
      return false;
    }
    if (restricted(ctx) || ctx.creationStarter && global.ComposeExecution?.value?.() === 'cloud' ||
        picker?.action?.() || picker?.selected?.().some(row => row.pluginId !== pluginIds[state.kind]) ||
        ctx._skillPicker?.selected?.()?.length) {
      notify('请退出创建后再使用其他能力，或切换到本机普通对话');
      return false;
    }
    const entry = registry.get(state.kind);
    // A long paste may also exist as an in-memory TXT attachment. A public
    // message cannot replace those bytes, so require expanding it first.
    if (entry.project && files?.some(file => global.ConversationAttachments?.inputText?.(file) !== undefined) &&
        global.CreationCredentials.configuration(text, true)) {
      notify(privateWarning);
      return false;
    }
    const privateText = sensitive || global.CreationCredentials.contains(text);
    const local = privateText && allowIntent && !files?.length && entry.projectPrivate &&
      registry.read(() => entry.projectPrivate(text, state));
    if ((privateText && !local) || files?.some(file => global.CreationCredentials.sensitiveFile(file.name))) {
      notify('请先移除凭据或敏感文件，授权时再安全填写');
      return false;
    }
    // Preparation and submission are synchronous. Never use a projection
    // if the caller changed the message or the creator in between.
    if (local) pending.set(state, { entry, text, local });
    if (picked) {
      views.set(ctx, state);
      paint(ctx, state);
      sessionState(ctx, state);
    }
    return state;
  }
  // The first-send view copies creator state in memory. Symbol keys never
  // enter JSON, the creator routing cache or native turn options.
  const projection = Symbol('local creator submission');
  const privateWarning = '请只发送连接名称和标签，在卡片中填写连接配置。';
  function submission(state, text) {
    const entry = state?.kind && registry.get(state.kind);
    const prepared = pending.get(state);
    pending.delete(state);
    if (state) delete state[projection];
    if (prepared && (prepared.entry !== entry || prepared.text !== text)) return false;
    const local = prepared?.local;
    if (!local && global.CreationCredentials.sensitiveSubmission(text)) return false;
    if (!local && !global.CreationCredentials.configuration(text, !!entry?.project)) return text;
    const result = local || entry?.project && registry.read(() => entry.project(text, state));
    if (!result?.text || global.CreationCredentials.configuration(result.text, true) ||
        global.CreationCredentials.contains(result.text) || typeof result.take !== 'function') {
      notify(privateWarning);
      return false;
    }
    state[projection] = result;
    return result.text;
  }
  function bindSubmission(state, submissionId, sentAt) {
    const data = state?.[projection];
    if (data && !data.submissionId) Object.assign(data, { submissionId, sentAt });
  }
  function takeSubmission(state, user) {
    const data = state?.[projection];
    if (!data || !user || !data.submissionId || data.text !== user.text ||
        (user.submissionId ? data.submissionId !== user.submissionId : data.sentAt !== user.sentAt)) return;
    delete state[projection];
    return data.take();
  }
  function guard(state) {
    if (!state?.kind) return;
    const entry = registry.get(state.kind);
    return () => enabled(state.kind) && registry.get(state.kind) === entry;
  }
  async function resolve(ctx, state, text, attachmentNames) {
    const entry = registry.get(state.kind);
    if (!enabled(state.kind)) throw Error(translate('创建助手不可用，内容已保留，请重试'));
    const pluginId = entry.pluginId;
    let row;
    try {
      const inputs = state.inherited ? null : entry.inputs ? registry.read(() => entry.inputs(info(state.kind, state))) : {};
      if (!state.inherited && (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
          Object.values(inputs).some(value => typeof value !== 'string')))
        throw new TypeError('Invalid creator inputs');
      row = await ctx._pluginMention?.resolveCreator?.(pluginId, inputs, text, attachmentNames);
    } catch (_) { /* The user can retry without displaying raw catalog failures. */ }
    if (state !== views.get(ctx) || registry.get(state.kind) !== entry || !enabled(state.kind)) return null;
    if (row?.pluginId !== pluginId) throw Error(translate('创建助手不可用，内容已保留，请重试'));
    return row;
  }
  global.addEventListener?.('soduwork-data-scope-changed', () => {
    views = new WeakMap(); restored = new WeakMap();
  });
  global.SoduWorkCreation = {
    enabled, open, start, starter, draftKey, resume, reset, prepare, submission, bindSubmission, takeSubmission, guard, resolve, intent, exit, sent, selected, restricted,
    current: ctx => views.get(ctx),
    pluginId: kind => valid(kind) ? pluginIds[kind] : undefined,
  };
})(window);
