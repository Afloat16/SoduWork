/* Local, single-use turns share the composer, never the model transcript. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const normalize = text => text.trim().toLowerCase().replace(/[。！.!]$/, '');
  const notify = text => global.petSay?.(t(text));
  const creator = global.SoduWorkCreation;
  const unmatched = new WeakMap();
  let session;

  function turn(ctx) {
    const snap = ctx._snap, rows = snap?.messages || [];
    const index = rows.findLastIndex(row => row.role === 'user');
    const user = rows[index];
    if (!ctx._ref || !user || ctx._pending || ctx._localQueue?.length || snap.pendingUi ||
        snap.pendingPermissions?.length || snap.history?.messageEnd < snap.history?.totalMessages ||
        !rows.slice(index + 1).some(row => row.role === 'assistant') || creator.restricted(ctx) ||
        global.ChatDeliveries?.isSettled(snap) === false) return;
    const id = user.submissionId || user.sentAt || snap.history?.messageIndices?.[index] || index;
    return { user, key: JSON.stringify([ctx._ref, ctx._viewEpoch, ctx._draftScopeEpoch, id]) };
  }
  function reset(ctx) {
    if (session?.ctx !== ctx) return;
    const old = session;
    session = undefined;
    old.dispose();
    old.source?.(false);
    old.root.remove();
  }
  function node(tag, cls, value) {
    const el = global.document.createElement(tag);
    el.className = cls;
    if (value) el.textContent = value;
    return el;
  }
  function message(role, label) {
    const item = node('div', 'nmsg ' + role);
    item.append(node('div', role === 'user' ? 'nbubble' : 'ntext', label));
    return item;
  }
  function begin(ctx, list, key, kind, start, manual, source) {
    if (session) reset(session.ctx);
    const root = node('div', 'nchat-inner');
    root.dataset.creationDialogue = kind;
    root.setAttribute('aria-live', 'polite');
    list.after(root);
    const receipt = global.NativeChat?.creationReceipt(ctx._ref, kind);
    const owner = global.SoduWorkAPI.taskStorageKey('ops');
    const hooks = [];
    let prompt, question, choices, textHandler, timer, installed, hint, closed = false;
    const current = () => !closed && session === row && root.isConnected && turn(ctx)?.key === key &&
      global.SoduWorkAPI.taskStorageKey('ops') === owner;
    function dispose() {
      closed = true;
      clearTimeout(timer);
      choices = textHandler = null;
      for (const fn of hooks.splice(0)) fn();
    }
    function paint(item) {
      prompt?.remove();
      root.append(item);
      prompt = item;
      hint = undefined;
      const scroll = root.closest('.nchat-scroll');
      if (manual || scroll?.dataset.scrollFollow !== 'paused') item.scrollIntoView({ block: 'nearest' });
      manual = false;
    }
    function finish(title, detail, done = true) {
      if (!current()) return;
      dispose();
      if (!done) {
        row.source?.(false);
        row.source = null;
      }
      const result = message('ai', [t(title), detail && t(detail)].filter(Boolean).join(' '));
      // A receipt may exit the creator or return to its parent. Keep the
      // status visible until the next real turn without leaving a live action.
      session = undefined;
      if (done) receipt?.();
      if (!session && root.isConnected && turn(ctx)?.key === key) {
        session = row;
        paint(result);
      } else {
        row.source?.(false);
        root.remove();
      }
    }
    const cancel = () => installed ? finish('插件已安装到本机。', '已取消后续配置。') :
      finish('已取消这次操作。', '可以继续描述需求。', false);
    function button(group, choice) {
      const el = node('button', 'nask-btn' + (choice.primary ? ' primary' : ''), t(choice.label));
      el.type = 'button';
      el.dataset.creationChoice = choice.id;
      el.addEventListener('click', () => {
        if (current() && choices?.includes(choice)) accept(choice.run, t(choice.label));
      });
      group.append(el);
    }
    function show(title, detail, options, onText, cancellable) {
      if (!current()) return;
      const item = node('div', 'nask-ui show');
      question = options.length || onText ? t(title) : '';
      item.append(node('b', '', t(title)));
      if (detail) item.append(node('i', '', t(detail)));
      choices = [...options];
      textHandler = onText;
      if (cancellable) choices.push({ id: 'cancel', label: '取消', aliases: ['cancel', '退出'], run: cancel });
      const group = node('div', 'nask-btns');
      for (const choice of choices) button(group, choice);
      if (choices.length) item.append(group);
      paint(item);
      clearTimeout(timer);
      if (cancellable) timer = setTimeout(() => installed ? cancel() :
        finish('操作已过期，请重新开始。', '', false), 15 * 60 * 1000);
    }
    const flow = {
      current, cancel, onDispose: fn => hooks.push(fn),
      installed(plugin) { installed = plugin; },
      finish(title, detail, done = true) {
        if (!current()) return;
        if (done && installed?.dependencyReadiness?.requiredMcp?.length && creator.enabled('connector')) {
          return run(() => global.SoduWorkConnectorChat.dependencies({ ...flow, finish }, installed, title, detail));
        }
        finish(title, detail, done);
      },
      skip() {
        if (!current()) return;
        unmatched.set(ctx, key);
        reset(ctx);
        sync(ctx, list, true);
      },
      ask: (title, detail, options = [], onText) => show(title, detail, options, onText, true),
      busy: (title, cancellable = false) => show(title, '', [], null, cancellable),
    };
    async function run(fn) {
      try { await fn(); }
      catch { if (current()) finish('操作未完成，请重新尝试。', '', false); }
    }
    function accept(fn, reply) {
      choices = textHandler = null;
      clearTimeout(timer);
      manual = true;
      if (question) root.insertBefore(message('ai', question), prompt);
      if (reply) root.insertBefore(message('user', reply), prompt);
      void run(fn);
    }
    function explain(text) {
      if (!current() || !prompt) return;
      if (!hint) {
        hint = node('i', '');
        hint.setAttribute('role', 'status');
        prompt.append(hint);
      }
      hint.textContent = t(text);
      hint.scrollIntoView({ block: 'nearest' });
    }
    function consume(text, clear) {
      if (!current() || !choices) return false;
      const choice = choices.find(item => [item.label, t(item.label), ...item.aliases || []]
        .some(value => normalize(value) === normalize(text)));
      const handler = textHandler;
      if (!choice && !handler) {
        explain(choices.length ? '请回复上方选项，或取消后继续对话。' : '正在处理，请稍候');
        return false;
      }
      clear();
      // Never reflect arbitrary values into the transcript, even for a field
      // marked public by an authored definition.
      accept(choice ? choice.run : () => handler(text), choice ? t(choice.label) : t('已提供信息'));
      return true;
    }
    const row = session = { ctx, root, key, owner, dispose, consume, explain, source, active: () => !closed };
    source?.(true);
    void run(() => start(flow));
  }

  function active(ctx) { return session?.ctx === ctx && session.active(); }
  function reply(ctx, input) {
    const text = input?.value?.trim();
    if (!active(ctx) || !text) return false;
    if (ctx._messageAttachments?.has?.() || global.ConnectorSecretFile?.marked(text) ||
        global.CreationCredentials.contains(text)) {
      session.explain('请移除附件或凭据。敏感信息只填写到本机凭据文件。');
      return false;
    }
    return session.consume(text, () => {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  function open(ctx, button, manual = true) {
    const list = button.closest('#nchatList');
    const card = button.closest('.nplugin-draft');
    const connector = !!button.dataset.openConnectorDraft;
    const kind = connector ? 'connector' : card?.dataset.skillPackage === 'true' ? 'skill' : 'plugin';
    if (!creator.enabled(kind) || creator.restricted(ctx)) return false;
    const ref = button.dataset[connector ? 'connectorDraftRef' : 'pluginDraftRef'];
    const target = button.dataset[connector ? 'openConnectorDraft' : 'installPluginDraft'];
    const revision = connector ? button.dataset.connectorDraftRevision : card?.dataset.pluginDraftRevision;
    const latest = turn(ctx);
    if (!latest || !list || !card || ref !== ctx._ref || !revision || !target) {
      if (manual) notify('请在当前对话打开最新成果');
      return true;
    }
    if (active(ctx)) {
      session.root.scrollIntoView({ block: 'nearest' });
      return true;
    }
    // The host may repaint the card during preflight. Hide only the exact
    // revision that owns this prompt and restore it if the user cancels.
    const source = hide => {
      for (const item of list.querySelectorAll(connector ? '[data-open-connector-draft]' : '[data-install-plugin-draft]')) {
        const parent = item.closest('.nplugin-draft');
        if (!parent || (connector ? item.dataset.openConnectorDraft : item.dataset.installPluginDraft) !== target ||
            (connector ? item.dataset.connectorDraftRevision : parent.dataset.pluginDraftRevision) !== revision) continue;
        parent.style.display = hide ? 'none' : '';
      }
    };
    begin(ctx, list, latest.key, kind, flow => connector
      ? global.SoduWorkConnectorChat.start(flow, { ref, target, revision,
          tags: global.SoduWorkConnectorTags?.suggest(latest.user.text) })
      : global.SoduWorkPackageChat.start(flow, { ref, target, revision, skill: kind === 'skill' }), manual, source);
    return true;
  }
  function sync(ctx, list, settled) {
    const state = creator.current(ctx);
    if (!state?.kind && !session) return;
    const latest = settled && turn(ctx);
    if (session?.ctx === ctx && (session.key !== latest?.key || !session.root.isConnected ||
        session.owner !== global.SoduWorkAPI.taskStorageKey('ops'))) reset(ctx);
    if (session) return session.source?.(true);
    if (!latest || !creator.enabled(state?.kind)) return;
    const kind = state.kind;
    const plugins = latest.user.plugins?.length ? latest.user.plugins : ctx._snap.activePlugins;
    if (!Array.isArray(plugins) || !plugins.some(item => (item?.pluginId || item) === creator.pluginId(kind))) return;
    const requested = kind === 'connector' && unmatched.get(ctx) !== latest.key &&
      global.SoduWorkConnectorChat.request(latest.user.text, state);
    if (requested) {
      begin(ctx, list, latest.key, kind, flow => global.SoduWorkConnectorChat.start(flow, requested), false);
      return;
    }
    const selector = kind === 'connector' ? '[data-open-connector-draft]' :
      '.nplugin-draft[data-skill-package="' + (kind === 'skill') + '"] [data-install-plugin-draft]';
    const actions = list.querySelectorAll('.nmsg.ai[data-delivery-current="true"][data-delivery-final="true"] ' + selector);
    if (actions.length === 1) open(ctx, actions[0], false);
  }
  global.addEventListener('soduwork-data-scope-changed', () => { if (session) reset(session.ctx); });
  global.SoduWorkCreationDialogue = Object.freeze({ sync, open, reset, active, reply });
})(window);
