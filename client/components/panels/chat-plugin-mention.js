



(function (root, factory) {
  const commonJS = typeof module === 'object' && module.exports;
  const model = commonJS ? require('./chat-plugin-mention-model') : root.ChatPluginMentionModel;
  const navigation = commonJS ? require('./compose-candidate-navigation') : root.ComposeCandidateNavigation;
  const api = factory(model, navigation);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ChatPluginMention = api;
})(typeof window !== 'undefined' ? window : null, function (model, navigation) {
  'use strict';

  /* Translate fallback label fragments before concatenation; DOM phrase lookup matches whole text nodes. */
  const _uiText = value => (typeof window !== 'undefined' && window.SoduWorkI18n &&
    typeof window.SoduWorkI18n.translateText === 'function' ? window.SoduWorkI18n.translateText(value) : value) || value;

  const MAX_SELECTED = 3;
  const dshScope = item => item.pluginId?.startsWith('local:soduwork-dsh-scope-');
  const dshUnavailable = () => _uiText('所选 DSH 扩展已停止或重新运行，请重新选择');

  const actionPaths = new Map([
    ['work.requirement.create', 'M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 13l3 3 5-5'],
    ['work.automation.create', 'M3.5 10a8.5 8.5 0 1 1 1 6.5M3.5 5v5h5M12 7.5V12l3 2'],
    ['work.plugin.debug', 'M8 6 3 11l5 5M16 6l5 5-5 5M14 3 10 20'],
    ['work.plugin.create', 'M4 20l4-1L20 7a2.12 2.12 0 0 0-3-3L5 16zM14 7l3 3M4 4v6M1 7h6M15 20h6'],
  ]);
  function actionIcon(id) {
    const path = actionPaths.get(id) || 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 17h6M17 14v6';
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"/></svg>';
  }

  function appendPluginIcon(target, markup) {
    if (!target || !markup) return false;
    const doc = target.ownerDocument;
    if (!doc || typeof doc.createElement !== 'function') return false;
    const template = doc.createElement('template');
    template.innerHTML = String(markup);
    const node = template.content && template.content.firstElementChild;
    if (!node) return false;
    target.appendChild(node);
    return true;
  }

  function mentionQuery(value, caret) {
    const source = String(value || '');
    const end = Math.max(0, Math.min(Number(caret == null ? source.length : caret), source.length));
    const before = source.slice(0, end);
    const match = before.match(/(^|\s)\/([^\s/]{0,40})$/u);
    if (!match) return null;
    return {
      start: before.length - match[0].length + match[1].length,
      end,
      query: String(match[2] || '').toLocaleLowerCase(),
    };
  }

  const {
    normalizeActions, pluginBuilderAction, commandText, normalizePluginInputs,
    prepareConversationInputs, preparedConversationText, availability, pluginKind,
    normalizeCatalog, catalogWarning, retryableGrantFailure,
  } = model;

  function create(options) {
    const o = options || {};
    const input = o.input;
    const host = o.host;
    if (!input || !host) return null;
    const eventRoot = (input.ownerDocument && input.ownerDocument.defaultView) ||
      (typeof window !== 'undefined' ? window : null);

    const strip = document.createElement('div');
    strip.className = 'nplugin-strip';
    strip.setAttribute('aria-label', '本轮使用的插件');
    strip.hidden = true;
    host.insertBefore(strip, input);

    const menu = document.createElement('div');
    menu.className = 'nplugin-menu wc-candidate-menu';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', '选择工作动作或企业插件');
    menu.hidden = true;
    host.appendChild(menu);

    let catalog = [];
    let actions = [];
    let selected = [];
    let creator = null;
    let selectedAction = null;
    let query = null;
    let active = 0;
    let menuItems = [];
    let stopPositioning;
    let loading = false;
    let loadTask = null;
    let loaded = false;
    let loadedAt = 0;
    let failed = '';
    let warning = '';
    let catalogRevision = 0;
    let destroyed = false;
    const inputDrafts = new Map();
    let pendingQuestions = null;
    let editingInputs = null;
    function dismissQuestions(id) {
      if (editingInputs && (!id || editingInputs.pluginId === id)) {
        editingInputs.close(true);
        editingInputs = null;
      }
      const form = pendingQuestions;
      if (!form || (id && form.pluginId !== id)) return;
      pendingQuestions = null;
      form.handle?.close?.();
      form.finish(null);
    }
    // Only the current catalog can validate a restored or restarted extension.
    const staleDsh = item => dshScope(item) && (!item.builtIn || !item.enabled || !catalog.includes(item));
    const initialActions = typeof o.actions === 'function' ? o.actions() : o.actions;
    actions = normalizeActions(initialActions);

    const say = (message) => {
      if (typeof o.say === 'function') o.say(String(message || ''));
    };
    /* The picker stays inside the composer; structured inputs belong to the work surface. */
    const formHost = () => {
      const target = typeof o.formHost === 'function' ? o.formHost() : o.formHost;
      return target || host;
    };
    const formAnchor = () => {
      const target = typeof o.formAnchor === 'function' ? o.formAnchor() : o.formAnchor;
      return target || input;
    };
    const currentProjectId = () => typeof o.projectId === 'function' ? o.projectId() : '';
    const currentInputText = () => String((typeof o.inputText === 'function' ? o.inputText() : input.value) || '');
    const currentInputContext = () => {
      const value = typeof o.inputContext === 'function' ? o.inputContext() : o.inputContext;
      return value && typeof value === 'object' ? value : {};
    };
    const isAction = (item) => Boolean(item && item.kind === 'action' && item.actionId);
    const canInstall = (item) => {
      if (!item || isAction(item) || item.personal || item.installed) return false;
      const state = availability(item, currentProjectId());
      const policy = item.marketPolicy || {};
      return state.code === 'install_required' &&
        policy.installation !== 'not_available' &&
        (!item.entrypoints || item.entrypoints.conversation !== false);
    };
    const usable = (item) => {
      if (isAction(item)) return true;
      const state = availability(item, currentProjectId());
      return state.available || state.code === 'project_required' || canInstall(item);
    };
    const scope = (item) => item.personal ? '仅自己' : item.audienceLimited ? '企业授权' : item.organizationWide ? '全公司'
      : (item.projectCount === 1 ? '1 个项目' : item.projectCount + ' 个项目');
    const pluginIcon = (item) => {
      const icons = eventRoot && eventRoot.SoduWorkPluginIcon;
      if (icons && typeof icons.markup === 'function') return icons.markup(item);
      if (icons && typeof icons.imageFor === 'function') return icons.imageFor(item);
      const maker = icons && icons.image;
      return typeof maker === 'function' ? maker(item && item.icon) : '';
    };
    function inputPlan(item, seed, context, saved = inputDrafts.get(item.pluginId)) {
      // Older trial drafts included a generated instruction before the user's text.
      const prefix = '请使用「' + item.name + '」完成下面的工作：';
      let text = seed;
      if (seed.startsWith(prefix)) {
        const rest = seed.slice(prefix.length);
        if (!rest.trim() || /^\r?\n\r?\n/.test(rest)) text = rest.replace(/^\r?\n\r?\n/, '');
      }
      return prepareConversationInputs(item.inputs, text, saved, context);
    }

    function currentSelection(item, scope) {
      return !destroyed && scope === o.questionScope?.() &&
        selected.some(row => row.pluginId === item.pluginId && row.version === item.version);
    }

    function focusPendingQuestions() {
      if (editingInputs?.surface?.root?.isConnected) {
        editingInputs.surface.root.querySelector('textarea,input,select,button[type="submit"]')?.focus();
        return true;
      }
      if (!pendingQuestions) return false;
      pendingQuestions.handle?.focus?.();
      return true;
    }

    // Only an explicit chip click opens the editor. Saving never starts a turn.
    function openPluginForm(item) {
      if (destroyed || !eventRoot?.PluginInputSheet?.open || focusPendingQuestions()) return;
      const scope = o.questionScope?.();
      const seed = currentInputText();
      const plan = inputPlan(item, seed, currentInputContext());
      let displayedValues;
      const sheet = eventRoot.PluginInputSheet.open({
        plugin: { ...item, inputs: plan.fields },
        host: formHost, anchor: formAnchor, seed, initialValues: plan.values,
        surfaceContext: 'conversation',
        sectionSubtitle: '按需调整，本轮有效',
        footnote: '这些设置只用于本轮，不会修改插件默认配置',
        submitLabel: '保存本轮参数',
        // Compare the controls' initial values because the DOM normalizes line endings.
        onChange(values) { displayedValues ??= values; },
        onApply(_prompt, values) {
          if (editingInputs !== sheet || !currentSelection(item, scope)) return;
          const confirmed = {};
          for (const { key } of plan.fields) {
            if (!Object.hasOwn(values, key)) continue;
            // An unchanged inferred value must follow subsequent edits to the message.
            if (plan.inferredKeys.includes(key) && values[key] === (displayedValues || plan.values)[key]) continue;
            confirmed[key] = values[key];
          }
          inputDrafts.set(item.pluginId, confirmed);
          editingInputs = null;
          renderStrip();
          input.focus();
        },
        onClose() {
          if (editingInputs === sheet) editingInputs = null;
          if (currentSelection(item, scope)) input.focus();
        },
      });
      editingInputs = sheet;
    }

    // Only the normal send path may request missing required inputs.
    async function resolveInputs(item, seed, context) {
      const plan = inputPlan(item, seed, context);
      if (plan.ready) return plan.values;
      if (focusPendingQuestions() || !eventRoot?.SoduWorkQuestions?.askUserQuestion) return null;
      const scope = o.questionScope?.();
      const request = pendingQuestions = { pluginId: item.pluginId };
      try {
        const answers = await new Promise(resolve => {
          request.finish = resolve;
          request.handle = eventRoot.SoduWorkQuestions.askUserQuestion({
            title: item.name, anchor: host, questions: plan.missing,
            initialValues: plan.values, submitLabel: '发送',
            onAnswer: resolve,
            onCancel: () => resolve(null),
          });
          if (!request.handle) resolve(null);
        });
        if (!answers || pendingQuestions !== request || !currentSelection(item, scope)) return null;
        // Only explicit answers belong in the draft. Infer the message again on retry.
        const confirmed = { ...inputDrafts.get(item.pluginId) };
        for (const { key } of plan.missing) {
          if (Object.hasOwn(answers, key)) confirmed[key] = answers[key];
        }
        const updated = inputPlan(item, seed, context, confirmed);
        if (!updated.ready) return null;
        inputDrafts.set(item.pluginId, confirmed);
        renderStrip();
        return updated.values;
      } finally {
        if (pendingQuestions === request) {
          pendingQuestions = null;
          if (currentSelection(item, scope)) input.focus();
        }
      }
    }

    function matches() {
      const text = query && query.query || '';
      return actions.concat(catalog).filter((item) => {
        if (!text) return true;
        return item.searchText.includes(text);
      }).sort((left, right) => Number(!isAction(left)) - Number(!isAction(right)) ||
        Number(canInstall(left)) - Number(canInstall(right)) ||
        Number(!usable(left)) - Number(!usable(right)));
    }

    function close() {
      stopPositioning?.();
      stopPositioning = null;
      menu.hidden = true;
      menu.replaceChildren();
      menuItems = [];
      query = null;
      input.removeAttribute('aria-activedescendant');
    }

    function positionMenu() {
      if (host.isConnected === false) return close();
      if (!menu.hidden) navigation.place(menu, host, eventRoot);
    }

    const builtIn = (rows, id) => rows.find(row => row.pluginId === id && row.builtIn);
    // Creation persists only its routing choices. The same catalog supplies the
    // plugin chip and the picker selection without copying it into ordinary drafts.
    function selectedPlugins(showStatus = false) {
      if (!creator) return selected.slice();
      const { pluginId } = creator;
      const rows = selected.filter(row => row.pluginId !== pluginId);
      const item = builtIn(catalog, pluginId);
      if (item) rows.unshift(item);
      else if (showStatus) rows.unshift({ pluginId, name: _uiText(loading ? '正在加载插件…' : '创建助手不可用，内容已保留，请重试') });
      return rows;
    }

    function renderStrip(persist = true) {
      strip.replaceChildren();
      const rows = selectedPlugins(true);
      if (selectedAction) rows.unshift(selectedAction);
      strip.hidden = !rows.length;
      rows.forEach((item) => {
        const action = isAction(item);
        const binding = !action && creator?.pluginId === item.pluginId ? creator : null;
        // Creator inputs are collected in chat, so do not open a second parameter sheet.
        const hasForm = !action && !binding && item.inputs?.length;
        const chip = document.createElement('span');
        chip.className = 'nplugin-chip' + (action ? ' is-action' : '');
        chip.dataset.kind = action ? 'action' : 'plugin';
        if (hasForm) {
          chip.classList.add('has-form');
          chip.setAttribute('role', 'button');
          chip.tabIndex = 0;
          chip.title = '\u8c03\u6574\u201c' + item.name + '\u201d\u7684\u672c\u8f6e\u53c2\u6570';
          chip.addEventListener('click', () => openPluginForm(item));
          chip.addEventListener('keydown', (event) => {
            if (event.target !== chip || (event.key !== 'Enter' && event.key !== ' ')) return;
            event.preventDefault();
            openPluginForm(item);
          });
        }
        const mark = document.createElement('i');
        if (action) mark.textContent = item.icon || item.command.slice(0, 1);
        else {
          const custom = pluginIcon(item);
          if (!appendPluginIcon(mark, custom)) mark.textContent = item.name.slice(0, 1) || '✦';
        }
        const label = document.createElement('span');
        if (!action) label.setAttribute('data-user-content', '');
        label.textContent = model.displayText(item, 'name', _uiText);
        const hint = document.createElement('small');
        hint.textContent = action ? '工作表单' : '插件';
        if (hasForm) {
          const plan = inputPlan(item, currentInputText(), currentInputContext());
          hint.textContent = plan.missing.length ? '\u9700\u8865\u5145' :
            inputDrafts.has(item.pluginId) ? '\u5df2\u914d\u7f6e' : '\u53ef\u9009\u8bbe\u7f6e';
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.setAttribute('aria-label', (action ? '退出' : '移除插件 ') + item.name);
        remove.title = action ? '退出这个录入模式' : '本轮不再使用';
        remove.textContent = '×';
        remove.addEventListener('click', (event) => {
          event.stopPropagation();
          if (binding) { binding.exit(); return; }
          if (!action) dismissQuestions(item.pluginId);
          if (action) selectedAction = null;
          else {
            selected = selected.filter((row) => row.pluginId !== item.pluginId);
            inputDrafts.delete(item.pluginId);
          }
          renderStrip();
          input.focus();
        });
        if (staleDsh(item)) {
          chip.title = dshUnavailable();
          hint.textContent = _uiText('已停用');
          hint.className = 'nplugin-stale';
          chip.append(mark, label, hint, remove);
        } else if (dshScope(item)) {
          const details = document.createElement('button');
          details.type = 'button';
          details.className = 'sw-btn sw-btn-subtle nplugin-extension';
          details.title = _uiText('查看扩展工具');
          details.setAttribute('aria-label', details.title + ' · ' + label.textContent);
          details.append(label);
          details.addEventListener('click', () => {
            if (destroyed || !selected.includes(item)) return;
            if (!eventRoot?.ChatWorkbench?.openDshExtension?.(item, input)) {
              eventRoot?.SoduWorkCapabilities?.openDshExtensions?.(item.pluginId);
            }
          });
          chip.append(mark, details, hint, remove);
        } else chip.append(mark, label, hint, remove);
        strip.appendChild(chip);
        if (!action && item.personal && (item.capabilities || {}).hasWorkflow && typeof o.debugPlugin === 'function') {
          const debug = document.createElement('button');
          debug.type = 'button'; debug.className = 'nplugin-debug-button';
          debug.textContent = '逐节点调试';
          debug.addEventListener('click', () => o.debugPlugin(item));
          strip.appendChild(debug);
        }
      });
      // Persist plugin selection, removal, and parameter edits immediately as draft changes.
      if (persist && typeof o.onChange === 'function') o.onChange();
    }

    function row(item, index) {
      const button = document.createElement('button');
      button.type = 'button';
      const installable = canInstall(item);
      button.className = 'nplugin-option wc-candidate' + (isAction(item) ? ' is-action' : '') +
        (index === active ? ' is-active' : '');
      button.id = 'nplugin-option-' + index;
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', index === active ? 'true' : 'false');
      button.dataset.installable = installable ? 'true' : 'false';
      button.disabled = !usable(item);
      const icon = document.createElement('i');
      icon.className = 'wc-candidate-icon';
      icon.setAttribute('aria-hidden', 'true');
      const action = isAction(item);
      const custom = action ? actionIcon(item.actionId) : pluginIcon(item) || actionIcon();
      appendPluginIcon(icon, custom);
      const copy = document.createElement('span');
      copy.className = 'wc-candidate-copy';
      const title = document.createElement('b');
      if (!action) title.setAttribute('data-user-content', '');
      title.textContent = action ? _uiText(item.name) : (item.process && item.process.enterprise
        ? '【' + (item.process.label || _uiText('企业流程')) + '】' : '') + model.displayText(item, 'name', _uiText);
      copy.appendChild(title);
      const summary = action ? _uiText(item.description) : model.displayText(item, 'description', _uiText) ||
        item.workflow.map(step => step.name).filter(Boolean).slice(0, 3).join(' · ');
      if (summary) {
        const description = document.createElement('span');
        if (!action) description.setAttribute('data-user-content', '');
        description.textContent = summary;
        copy.appendChild(description);
      }
      button.append(icon, copy);
      const state = action ? null : availability(item, currentProjectId());
      const status = installable ? '安装并使用' : item.updateAvailable ? '请先升级' :
        item.enabled === false ? '已停用' : state && !state.available ? state.label : '';
      if (status) {
        const meta = document.createElement('em');
        meta.className = 'wc-candidate-status';
        meta.textContent = _uiText(status);
        button.appendChild(meta);
      }
      button.title = [action && _uiText('/' + item.command), title.textContent, summary, status && _uiText(status)]
        .filter(Boolean).join(' · ');
      button.addEventListener('pointermove', event => {
        if (event.pointerType === 'touch' || button.disabled || active === index || !(event.movementX || event.movementY)) return;
        active = index;
        navigation.highlight(menu, input, '.nplugin-option', 'is-active', active, false);
      });
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => choose(item));
      return button;
    }

    function renderMenu() {
      if (!query || host.isConnected === false) return close();
      const scrollTop = menu.scrollTop;
      menu.replaceChildren();
      menuItems = [];
      input.removeAttribute('aria-activedescendant');
      menu.hidden = false;
      positionMenu();
      stopPositioning ??= navigation.watch(menu, host, eventRoot, positionMenu);
      if (loading && !catalog.length && !actions.length) {
        const state = document.createElement('div');
        state.className = 'nplugin-state';
        state.textContent = '正在读取企业插件…';
        menu.appendChild(state);
        if (!actions.length && !catalog.length) return;
      }
      if (failed) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'nplugin-state retry';
        retry.textContent = '插件暂时没有加载出来 · 重试';
        retry.addEventListener('click', () => load(true, true));
        menu.appendChild(retry);
        if (!actions.length && !catalog.length) return;
      }
      if (warning) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'nplugin-state warning';
        retry.setAttribute('role', 'status');
        retry.title = warning;
        retry.textContent = '企业插件暂时不可用，个人插件仍可使用 · 重试';
        retry.addEventListener('click', () => load(true, true));
        menu.appendChild(retry);
      }
      const items = menuItems = matches();
      if (!items.length) {
        const state = document.createElement('div');
        state.className = 'nplugin-state';
        state.textContent = warning ? '没有匹配的内置动作或个人插件' : '没有匹配的工作动作或已发布插件';
        menu.appendChild(state);
        return;
      }
      active = navigation.normalize(items, active, usable);
      items.forEach((item, index) => menu.appendChild(row(item, index)));
      menu.scrollTop = scrollTop;
      navigation.highlight(menu, input, '.nplugin-option', 'is-active', active, false);
    }

    function reconcileSelection(payload) {
      const byId = new Map(catalog.map(item => [item.pluginId, item]));
      // Missing temporary DSH grants must fail closed. Dropping the selection
      // would allow a retry to inherit the conversation's broader permissions.
      const removed = selected.filter(item => !dshScope(item) && !byId.has(item.pluginId) &&
        item.pluginId.startsWith('local:') && payload.personalComplete === true);
      removed.forEach(item => {
        inputDrafts.delete(item.pluginId);
        dismissQuestions(item.pluginId);
      });
      const missing = new Set(removed.map(item => item.pluginId));
      for (const item of selected) {
        const next = byId.get(item.pluginId);
        if (next && (next.version !== item.version || next.enabled === false)) {
          dismissQuestions(item.pluginId);
          // A restored placeholder can lack the version until its first catalog response.
          if (item.version && next.version !== item.version) inputDrafts.delete(item.pluginId);
        }
      }
      selected = selected.filter(item => !missing.has(item.pluginId)).map(item => byId.get(item.pluginId) || item);
      if (removed.length || selected.length) renderStrip();
    }

    async function load(force, fresh = false) {
      if (destroyed) return;
      if (loaded && !force) return;
      if (loading) return loadTask || undefined;
      loading = true;
      const task = Promise.resolve().then(async () => {
        failed = '';
        warning = '';
        renderMenu();
        try {
          do {
            const revision = catalogRevision;
            const actionPayload = typeof o.actions === 'function' ? await o.actions() : o.actions;
            if (destroyed) return;
            const actionRows = Array.isArray(actionPayload) ? actionPayload.slice() : [];
            if (!actionRows.some((item) => String(item && (item.actionId || item.id) || '') ===
                'work.plugin.create')) actionRows.push(pluginBuilderAction());
            actions = normalizeActions(actionRows);
            let payload;
            try { payload = typeof o.catalog === 'function' ? await o.catalog({ fresh }) : { items: [] }; }
            catch (error) { if (revision !== catalogRevision) continue; throw error; }
            if (destroyed) return;
            // A mutation invalidates the whole response, including deleted entries.
            if (revision !== catalogRevision) continue;
            catalog = normalizeCatalog(payload);
            warning = catalogWarning(payload);
            loaded = true;
            loadedAt = Date.now();
            reconcileSelection(payload);
            break;
          } while (query || selected.length || creator);
        } catch (error) {
          failed = String(error && error.message || error || '加载失败');
          if (catalog.length && failed) {
            warning = failed;
            failed = '';
          }
        } finally {
          loading = false;
          if (!destroyed && creator) renderStrip(false);
          if (!destroyed) renderMenu();
        }
      });
      loadTask = task;
      try { await task; } finally {
        if (loadTask === task) loadTask = null;
      }
    }

    function consumeQuery() {
      if (!query) return;
      const value = input.value;
      input.value = value.slice(0, query.start) + value.slice(query.end).replace(/^\s+/, '');
      input.selectionStart = input.selectionEnd = query.start;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function selectAction(item) {
      if (!query) return;
      const value = input.value;
      const before = value.slice(0, query.start).trim();
      const after = value.slice(query.end).trim();
      const detail = [before, after].filter(Boolean).join(' ');
      selectedAction = item;
      input.value = detail;
      input.selectionStart = input.selectionEnd = input.value.length;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      renderStrip();
      return detail;
    }

    function openConversationInstall(item) {
      const source = input.value;
      const range = query ? { start: query.start, end: query.end } : null;
      close();
      const setup = eventRoot && eventRoot.SoduWorkPluginInstallSetup;
      const ui = eventRoot && eventRoot.PluginUIHost;
      if (!setup || typeof setup.openInline !== 'function' || !ui ||
          typeof ui.mount !== 'function') {
        say('\u5f53\u524d\u5ba2\u6237\u7aef\u8fd8\u6ca1\u6709\u52a0\u8f7d\u63d2\u4ef6\u5b89\u88c5\u5361\uff0c\u8bf7\u5237\u65b0\u540e\u91cd\u8bd5');
        return false;
      }
      const surface = setup.openInline(item, {
        openSurface: () => ui.mount({
          id: 'conversation-plugin-install:' + item.pluginId,
          host: formHost(),
          anchor: formAnchor(),
          className: 'pui-plugin-install',
        }),
        say,
        errorText: (error, fallback) => {
          if (typeof o.errorText === 'function') return o.errorText(error, fallback);
          return String(error && error.message || error || fallback || '\u64cd\u4f5c\u6ca1\u6709\u5b8c\u6210');
        },
        reload: () => load(true, true),
        onInstalled: async (installedItem) => {
          const fresh = catalog.find((row) => row.pluginId === item.pluginId);
          const chosen = fresh || Object.assign({}, item, {
            installed: true, enabled: true,
            conversationUse: { available: true, code: 'ready', label: '\u53ef\u5728\u5bf9\u8bdd\u4f7f\u7528' },
          });
          if (!selected.some((row) => row.pluginId === chosen.pluginId)) selected.push(chosen);
          if (range && input.value.slice(range.start, range.end) ===
              source.slice(range.start, range.end)) {
            input.value = source.slice(0, range.start) +
              source.slice(range.end).replace(/^\s+/, '');
            input.selectionStart = input.selectionEnd = range.start;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          renderStrip();
          input.focus();
          say('\u5df2\u5b89\u88c5\u300c' + (chosen.name || installedItem && installedItem.name || item.name) +
            '\u300d\uff0c\u53ef\u4ee5\u7ee7\u7eed\u53d1\u9001');
        },
      });
      if (surface && surface.root && typeof surface.root.scrollIntoView === 'function') {
        setTimeout(() => surface.root.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 0);
      }
      return Boolean(surface);
    }

    async function choose(item, keepText = false) {
      if (destroyed || !item || !usable(item)) return;
      if (isAction(item)) {
        dismissQuestions();
        const detail = selectAction(item);
        close();
        input.focus();
        if (item.actionId === 'work.plugin.create') {
          if (typeof o.createPlugin === 'function') {
            try { await o.createPlugin(detail, currentInputContext()); } catch (error) {
              say(String(error && error.message || error || '\u63d2\u4ef6\u5236\u4f5c\u5165\u53e3\u6ca1\u6709\u6253\u5f00'));
            }
          } else {
            say('\u8bf7\u6253\u5f00\u300c\u65b0\u5efa\u300d\u540e\u4f7f\u7528\u63d2\u4ef6\u5236\u4f5c\u52a9\u624b');
          }
        }
        return;
      }
      if (canInstall(item)) {
        if (selected.length >= MAX_SELECTED) {
          say('\u4e00\u8f6e\u5bf9\u8bdd\u6700\u591a\u4f7f\u7528 ' + MAX_SELECTED + ' \u4e2a\u63d2\u4ef6\uff0c\u8bf7\u5148\u79fb\u9664\u4e00\u4e2a');
          return;
        }
        openConversationInstall(item);
        return;
      }
      if (dshScope(item)) selected = selected.filter(row => !staleDsh(row));
      if (!selected.some((row) => row.pluginId === item.pluginId)) {
        if (selected.length >= MAX_SELECTED) {
          say('\u4e00\u8f6e\u5bf9\u8bdd\u6700\u591a\u4f7f\u7528 ' + MAX_SELECTED + ' \u4e2a\u63d2\u4ef6');
          return;
        }
        selected.push(item);
      }
      if (!keepText) consumeQuery();
      close();
      renderStrip();
      input.focus();
    }

    function update() {
      if (selected.length) renderStrip();
      query = mentionQuery(input.value, input.selectionStart);
      active = 0;
      if (!query) return close();
      menu.scrollTop = 0;
      renderMenu();
      load(!loaded || Date.now() - loadedAt > 5000);
    }

    // The acceptance start card has an explicit plugin entry. Open the same
    // picker used by slash mentions without adding a stray slash to the draft.
    function openPicker() {
      input.focus();
      const caret = input.value.length;
      query = { start: caret, end: caret, query: '' };
      active = 0;
      menu.scrollTop = 0;
      renderMenu();
      void load(!loaded || Date.now() - loadedAt > 5000);
      return true;
    }

    function onKeydown(event) {
      if (event.isComposing || menu.hidden) return;
      const items = menuItems;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
        return;
      }
      if (!items.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopImmediatePropagation();
        active = navigation.move(items, active, event.key === 'ArrowDown' ? 1 : -1, usable);
        navigation.highlight(menu, input, '.nplugin-option', 'is-active', active, true);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopImmediatePropagation();
        choose(items[active]);
      }
    }

    const onDocumentMouseDown = (event) => {
      const target = event && event.target;
      if ((!target || typeof target.closest !== 'function' || !target.closest('.nplugin-menu'))
          && target !== input) close();
    };
    const onScopeChanged = () => {
      dismissQuestions();
      if (!selected.some(dshScope) && !catalog.some(dshScope)) return;
      catalogRevision += 1;
      loaded = false;
      catalog = catalog.filter(row => !dshScope(row));
      selected = selected.filter(row => !dshScope(row));
      close();
      renderStrip(false);
    };
    const onCatalogChanged = event => {
      catalogRevision += 1;
      loaded = false;
      loadedAt = 0;
      const removed = event?.detail?.removed === true ? String(event.detail.pluginId || '') : '';
      const dshChanged = event?.detail?.dshChanged === true || dshScope({ pluginId: removed });
      if (dshChanged) {
        catalog = catalog.filter(row => !dshScope(row));
        if (selected.some(dshScope)) renderStrip(false);
      } else if (removed) {
        catalog = catalog.filter(item => item.pluginId !== removed);
        inputDrafts.delete(removed);
        dismissQuestions(removed);
        if (selected.some(item => item.pluginId === removed)) {
          selected = selected.filter(item => item.pluginId !== removed);
          renderStrip();
        }
      }
      if (query || selected.length || creator) void load(true, dshChanged);
    };
    const onLocaleChanged = () => { renderStrip(); renderMenu(); };

    input.addEventListener('input', update);
    input.addEventListener('click', update);
    input.addEventListener('keydown', onKeydown, true);
    document.addEventListener('mousedown', onDocumentMouseDown);
    if (eventRoot) eventRoot.addEventListener('soduwork:plugins-changed', onCatalogChanged);
    eventRoot?.addEventListener('soduwork-locale-change', onLocaleChanged);
    eventRoot?.addEventListener('soduwork-data-scope-changed', onScopeChanged);
    eventRoot?.addEventListener('soduwork-client-auth-required', onScopeChanged);

    return {
      setCreator(item) {
        if (!creator && !item) return;
        dismissQuestions();
        creator = item;
        if (creator) void load(!builtIn(catalog, creator.pluginId) || Date.now() - loadedAt > 5000);
        renderStrip(false);
      },
      async resolveCreator(pluginId, values, text, attachmentNames) {
        const revision = catalogRevision;
        const rows = normalizeCatalog(await o.catalog({ fresh: true }));
        if (destroyed || revision !== catalogRevision) return null;
        const item = builtIn(rows, pluginId);
        if (!item || item.enabled === false || !availability(item, currentProjectId()).available) return null;
        // A manually selected creator may be targeting a different host. Do
        // not replace its prior instructions with catalog defaults on resume.
        if (values === null) return { pluginId, name: item.name, version: item.version, scopeLabel: scope(item) };
        // Keep explicit plugin parameters when the picker joins an in-chat creator.
        const saved = selected.some(row => row.builtIn && row.pluginId === pluginId) && inputDrafts.get(pluginId);
        const prepared = prepareConversationInputs(item.inputs, text, { ...saved, ...values }, { attachmentNames });
        if (prepared.missing.length) return null;
        return { pluginId, name: item.name, version: item.version, scopeLabel: scope(item),
          inputValues: { ...prepared.values, ...values } };
      },
      selected: () => selectedPlugins(),
      pluginOnlyText() {
        return !creator && !selectedAction && selected.some(item => !item.builtIn && item.inputs?.length)
          ? _uiText('请根据我的回答执行插件。') : '';
      },
      draft: () => selected.map(item => ({
        pluginId: item.pluginId, name: item.name, version: item.version,
        key: item.key, qualifiedKey: item.qualifiedKey, scopeLabel: scope(item),
        inputValues: { ...(inputDrafts.get(item.pluginId) || {}) },
      })),
      action: () => selectedAction,
      commandText: value => commandText(selectedAction, value),
      clearAction() {
        selectedAction = null;
        renderStrip();
        close();
      },
      open: openPicker,
      dismissQuestions,
      focusPendingQuestions,
      restoreAction(item) {
        selectedAction = item && isAction(item) ? item : null;
        renderStrip();
      },
      async select(pluginId, isCurrent, options) {
        // Explicit menu selection must preserve the draft, including any slash text.
        const current = typeof isCurrent === 'function' ? isCurrent : () => true;
        // Plus-menu/programmatic selection preserves edits made while the catalog loads.
        // Slash-menu selection still consumes its explicit query through choose().
        const keepText = Boolean(options && options.keepText);
        if (destroyed || !current()) return null;
        close();
        const key = String(pluginId || '');
        let action = actions.find((row) => row.actionId === key);
        if (action) {
          if (!current()) return null;
          dismissQuestions();
          selectedAction = action;
          if (!keepText) {
            input.value = '';
            input.selectionStart = input.selectionEnd = 0;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          renderStrip();
          input.focus();
          return action;
        }
        await load(true, true);
        if (destroyed || !current()) return null;
        action = actions.find((row) => row.actionId === key);
        if (action) {
          dismissQuestions();
          selectedAction = action;
          if (!keepText) {
            input.value = '';
            input.selectionStart = input.selectionEnd = 0;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          renderStrip();
          input.focus();
          return action;
        }
        const item = catalog.find((row) => row.pluginId === key);
        if (!item || !usable(item)) throw new Error('这个插件当前不可用');
        if (!current()) return null;
        await choose(item, keepText);
        return current() ? item : null;
      },
      restore(items) {
        dismissQuestions();
        const source = Array.isArray(items) ? items : [];
        const ids = new Set(source.map((item) => String(item && item.pluginId || '')).filter(Boolean));
        source.forEach(item => {
          if (item?.pluginId && item.inputValues && typeof item.inputValues === 'object') {
            inputDrafts.set(item.pluginId, { ...item.inputValues });
          }
        });
        // Restore only saved/failed drafts, never the session's active plugins.
        const currentIds = new Set(selected.map((item) => String(item.pluginId || '')));
        const sameSet = ids.size === currentIds.size && [...ids].every((id) => currentIds.has(id));
        if (sameSet) return;
        /* A failed first turn may be restored before the chat picker's catalog
           has finished loading. Keep a display-safe placeholder so the retry
           still carries the plugin id; main process resolution remains the
           authority for the immutable version and capabilities. */
        const placeholders = source.map((item) => ({
          pluginId: String(item && item.pluginId || ''),
          key: String(item && item.key || ''),
          qualifiedKey: String(item && item.qualifiedKey || item && item.key || ''),
          name: String(item && item.name || item && item.pluginId || '个人插件'),
          version: String(item && item.version || ''),
          personal: true, installed: true, enabled: true,
          inputs: [], workflow: [], capabilities: { skills: [], mcpServers: [], runtime: [] },
          conversationUse: { available: true, code: 'restored', label: '已恢复本轮插件' },
        })).filter((item) => item.pluginId);
        selected = catalog.filter((item) => ids.has(item.pluginId)).slice(0, MAX_SELECTED);
        placeholders.forEach((item) => {
          if (selected.length >= MAX_SELECTED || selected.some((row) => row.pluginId === item.pluginId)) return;
          selected.push(item);
        });
        renderStrip();
        const catalogHasAll = [...ids].every((id) => catalog.some((item) => item.pluginId === id));
        if (!catalogHasAll && !loading) {
          // Reconcile against the current draft only; a partial catalog cannot
          // confirm deletion, and a late response must not restore cleared items.
          void load(true);
        }
      },
      clear() {
        dismissQuestions();
        // Empty drafts need no repaint and must not close an open slash menu.
        if (!selected.length && !selectedAction) return;
        selected = [];
        selectedAction = null;
        inputDrafts.clear();
        renderStrip();
        close();
      },
      consume(items) {
        const ids = new Set((items || []).map(item => item.pluginId).filter(Boolean));
        for (const id of ids) dismissQuestions(id);
        if (!selected.some(item => ids.has(item.pluginId))) return;
        /* Follow-up-turn semantics: after a successful send, workflow plugins stay in the
           composer so sending again in the same session starts a new round; plain plugins
           remain one-shot. kind is judged from the selected entry's full catalog data —
           resolvedPlugins handed back by the send chain is display data only, without capabilities/workflow. */
        const keepIds = new Set(selected
          .filter(item => ids.has(item.pluginId) && pluginKind(item) === 'workflow')
          .map(item => item.pluginId));
        const removable = [...ids].filter(id => !keepIds.has(id));
        if (!removable.length) { close(); return; }
        selected = selected.filter(item => !removable.includes(item.pluginId));
        removable.forEach(id => inputDrafts.delete(id));
        renderStrip();
        close();
      },
      refresh() {
        if (selected.length) renderStrip();
      },
      async resolve(_conversationId, projectId, seed, context) {
        /* The picker returns display-safe selection data only. Electron main
           resolves ids, immutable versions, instructions and grants exactly
           once when the turn reaches the queue head. */
        const questionScope = o.questionScope?.();
        // A catalog reload or a second draft must not redirect an earlier send.
        const unchanged = items => !destroyed && questionScope === o.questionScope?.() &&
          selected.length === items.length && items.every((item, index) =>
            item.pluginId === selected[index].pluginId && (!item.version || item.version === selected[index].version));
        if (focusPendingQuestions()) return null;
        const requested = selected.slice();
        if (selected.length) await load(false);
        if (!unchanged(requested)) return null;
        if (selected.some(staleDsh)) throw new Error(dshUnavailable());
        const scopeProject = String(projectId || currentProjectId()).trim();
        const selectedForTurn = selected.slice();
        const blocked = selectedForTurn.map((item) => ({
          item, state: availability(item, scopeProject),
        })).find((row) => !row.state.available);
        if (blocked) throw new Error(blocked.item.name + '\uff1a' + blocked.state.label);
        const originalText = seed == null ? currentInputText() : String(seed);
        const inputContext = Object.assign({}, currentInputContext(),
          context && typeof context === 'object' ? context : {});
        const inputText = inputContext.inputText ?? originalText;
        const items = [];
        for (const item of selectedForTurn) {
          const inputValues = await resolveInputs(item, inputText, inputContext);
          if (!inputValues || !unchanged(selectedForTurn)) return null;
          items.push({
            pluginId: item.pluginId, inputValues, name: item.name,
            version: item.version, scopeLabel: scope(item),
          });
        }
        // Keep the user's message separate from structured plugin parameters.
        return { text: originalText, items };
      },
      destroy() {
        destroyed = true;
        input.removeEventListener('input', update);
        input.removeEventListener('click', update);
        input.removeEventListener('keydown', onKeydown, true);
        document.removeEventListener('mousedown', onDocumentMouseDown);
        if (eventRoot) eventRoot.removeEventListener('soduwork:plugins-changed', onCatalogChanged);
        eventRoot?.removeEventListener('soduwork-locale-change', onLocaleChanged);
        eventRoot?.removeEventListener('soduwork-data-scope-changed', onScopeChanged);
        eventRoot?.removeEventListener('soduwork-client-auth-required', onScopeChanged);
        dismissQuestions();
        close();
        strip.remove();
        menu.remove();
      },
    };
  }

  return {
    MAX_SELECTED, appendPluginIcon, mentionQuery, normalizeActions, pluginBuilderAction, normalizePluginInputs,
    normalizeCatalog, availability, pluginKind,
    catalogWarning, retryableGrantFailure, commandText, prepareConversationInputs,
    preparedConversationText, create,
  };
});
