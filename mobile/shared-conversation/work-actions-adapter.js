(function (global) {
  'use strict';
  const bridge = global.SoduWorkMobileBridge;
  const desktopActions = global.ChatWorkActions;
  const actionRows = [
    {id: 'work.requirement.create', command: '需求', aliases: ['新建需求', '创建需求', 'task'], name: '新建需求', description: '记录目标与完成标准，保存到需求池或交办给同事', icon: '需', badge: '内置表单', priority: 10},
    {id: 'work.automation.create', command: '自动化', aliases: ['自动化任务', '定时任务', '定时', '巡检', 'automation'], name: '创建自动化', description: '按时间或周期交给 Agent 执行，在对话中查看过程、结果与异常', icon: '自', badge: '内置表单', priority: 30},
    {id: 'work.plugin.create', command: '制作插件', aliases: ['创建插件', 'plugin'], name: '制作插件', description: '对话生成插件草稿，检查内容后确认安装', icon: '✦', badge: '对话制作', priority: 50},
  ];
  const unregistered = [];
  if (global.PluginUIHost?.registerAction) {
    actionRows.forEach(row => {
      try { unregistered.push(global.PluginUIHost.registerAction({...row, open: () => true})); } catch (_) {}
    });
  }
  function say(message) { if (typeof global.petSay === 'function') global.petSay(String(message || '')); }
  function currentSession() {
    try { return global.NativeChat?.sessionInfo?.() || {}; } catch (_) { return {}; }
  }
  async function conversationContext(ref, includeFiles) {
    if (!ref || !global.soduWorkAPI?.conversationSession?.snapshot || !global.ChatWorkIntent?.create) return null;
    const value = await global.soduWorkAPI.conversationSession.snapshot(ref);
    if (value?.ok !== true || !value.snapshot) return null;
    const context = await global.ChatWorkIntent.create({_snap: value.snapshot})
      ._workConversationContext('', {includeFiles: Boolean(includeFiles)});
    return context?.text?.trim() ? context : null;
  }
  async function openAction(command, context) {
    if (global.SoduWorkMobileWorkCards?.supported(command.id)) {
      return global.SoduWorkMobileWorkCards.open(command, context || {});
    }
    const ref = String(currentSession().ref || '').trim();
    const taskId = ref && global.SoduWorkMobileSession?.taskId?.(ref);
    const kind = command.id === 'work.requirement.create' ? 'requirement' :
      command.id === 'work.automation.create' ? 'automation' : '';
    if (taskId && kind) {
      const material = await conversationContext(ref, kind === 'requirement');
      if (!material) throw Error('此对话还没有可带入的正文');
      return global.SoduWorkMobileBridge.call('handoff', {
        kind, taskId, contextText: material.text, turnCount: material.turnCount,
        instruction: String(command.text || ''),
      });
    }
    return bridge.call('workAction', {
      actionId: command.id,
      text: String(command.text || '').trim(),
      ref,
      contextText: String(context?.text || '').slice(0, 40000),
    });
  }
  function restore(input, value) {
    if (!input || input.isConnected === false) return;
    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.focus();
  }
  async function route(options, context) {
    const o = options || {};
    const selectedAction = o.mention?.action?.();
    const formSelected = global.SoduWorkMobileWorkCards?.supported(selectedAction?.id || selectedAction?.actionId);
    // A retained form is not an explicit composer selection. Ordinary chat
    // must keep its text and attachments even while a local draft is open.
    if (desktopActions?.route && formSelected) {
      return desktopActions.route(o, {...context, open: async (command, seed) => {
        await global.SoduWorkMobileWorkCards.open(command, {...seed,
          model: context?.model, files: o.attachments?.files?.() || []});
        return true;
      }});
    }
    const selected = o.mention?.action?.();
    if (!selected) return {handled: false, accepted: false};
    if ((selected.actionId || selected.id) === 'work.plugin.create') {
      try { await selectBuilder(o.text); }
      catch (error) { say(error.message || '插件开发助手暂不可用'); }
      return {handled: true, accepted: false};
    }
    const text = String(o.text || '').trim();
    const command = global.PluginUIHost?.commandFromSelection?.(selected, text);
    if (!command) { say('选中的能力当前不可用，内容已保留，请重新选择'); return {handled: true, accepted: false}; }
    const original = String(o.input?.value || '');
    if (o.input) { o.input.value = ''; o.input.style.height = 'auto'; o.input.dispatchEvent(new Event('input', {bubbles: true})); }
    try {
      const result = await openAction(command, o.conversationContext);
      if (result?.cancelled === true) { restore(o.input, original); return {handled: true, accepted: false}; }
      if (result?.ok === false) throw Error(result.message || '工作表单没有保存');
      o.mention.clearAction?.();
      const message = command.id === 'work.requirement.create' ? '需求已创建' :
        command.id === 'work.automation.create' ? '自动化已创建' :
        result?.message || '操作已完成';
      say(message);
      return {handled: true, accepted: true};
    } catch (error) {
      restore(o.input, original);
      say(error?.message || '工作表单没有打开，请重试');
      return {handled: true, accepted: false};
    }
  }
  global.ChatWorkActions = {route, open: openAction};
  if (global.NativeChat?.openWorkAction) {
    const nativeOpen = global.NativeChat.openWorkAction;
    global.NativeChat.openWorkAction = (command, options) =>
      global.SoduWorkMobileWorkCards?.supported(command?.id)
        ? global.SoduWorkMobileWorkCards.open(command, options || {}) : nativeOpen(command, options);
  }
  let activeMention = null;
  let activeInput = null;
  const chosenPlugins = () => activeMention?.selected?.() || [];
  function conflict(id) {
    const plugins = chosenPlugins();
    if (plugins.some(row => row.pluginId === id)) return '';
    const isWorkflow = key => !key.startsWith('desktop:');
    if (plugins.length && (isWorkflow(id) || plugins.some(row => isWorkflow(row.pluginId)))) {
      return '企业工作流需单独使用';
    }
    return plugins.length >= 3 ? '每轮最多选择 3 个插件' : '';
  }
  let builderActionId = '';
  let selectingBuilder;
  function selectBuilder(...args) {
    const pending = prepareBuilder(...args);
    selectingBuilder = pending;
    return pending.finally(() => {if (selectingBuilder === pending) selectingBuilder = null;});
  }
  async function prepareBuilder(seed, context, keepText = false, allowed = () => true) {
    const current = activeMention, input = activeInput;
    if (!current || !input) throw Error('输入区域尚未准备好，请重新打开');
    const original = input.value, ref = currentSession().ref;
    const valid = () => current === activeMention && ref === currentSession().ref && allowed();
    const catalog = await global.soduWorkAPI.pluginCatalog();
    const builder = (catalog.items || []).find(row => String(row.pluginId || '').endsWith(':local:plugin-builder'));
    if (!valid()) return null;
    if (!builder) throw Error('原电脑的插件开发助手暂不可用，请确认电脑在线后刷新');
    const reason = conflict(builder.pluginId);
    if (reason) throw Error(reason);
    const chosen = await current.select(builder.pluginId, valid, {keepText: true});
    if (!chosen || !valid() || !chosenPlugins().some(row => row.pluginId === builder.pluginId)) return null;
    current.clearAction?.();
    builderActionId = builder.pluginId;
    global.dispatchEvent(new Event('soduwork:composer-selection'));
    // Use the desktop payload and stay on this conversation. Selecting never sends.
    const payload = global.PluginBuilderEntry.buildPayload(seed === undefined ? original : seed, context);
    if (!keepText && input.value === original) restore(input, payload.prefill);
    return chosen;
  }
  global.SoduWorkMobileComposerActions = {
    preparingBuilder: () => Boolean(selectingBuilder),
    builderActionId: () => builderActionId,
    restoreBuilderAction(id) {
      builderActionId = activeMention?.selected?.().some(row => row.pluginId === id &&
        id.endsWith(':local:plugin-builder')) ? id : '';
    },
    improve: () => selectBuilder(undefined, undefined, true),
    continuePlugin(allowed) {
      const keepText = Boolean(activeInput?.value);
      return selectBuilder(keepText ? undefined : '继续制作刚才描述的插件，并交付可检查的草稿文件。',
        undefined, keepText, allowed);
    },
    chosenPlugins, selectionConflict: conflict,
    async togglePlugin(id, allowed = () => true) {
      const picker = activeMention;
      if (!picker || !allowed()) return false;
      const index = chosenPlugins().findIndex(row => row.pluginId === id);
      if (index >= 0) {
        // The PC removal handler also closes and clears this plugin's parameter
        // sheet. consume() intentionally retains workflow chips after a send.
        const buttons = activeInput?.closest('.nbox')?.querySelectorAll('.nplugin-strip .nplugin-chip[data-kind="plugin"] > button');
        buttons?.[index]?.click();
        return !chosenPlugins().some(row => row.pluginId === id);
      }
      const reason = conflict(id);
      if (reason) throw Error(reason);
      await this.choosePlugin(id, allowed);
      return picker === activeMention && allowed() && chosenPlugins().some(row => row.pluginId === id);
    },
    choosePlugin(id, allowed) {
      const picker = activeMention;
      if (!picker) throw Error('插件选择器尚未准备好，请重试');
      return picker.select(id, () => picker === activeMention && allowed(), {keepText:true});
    },
    async usePlugin(source) {
      const current = activeMention, input = activeInput;
      if (!current || !input) throw Error('输入区域尚未准备好，请重新打开');
      const original = input.value, ref = currentSession().ref;
      const targetMatches = () => {
        const target = global.SoduWorkMobileSession.draftTarget();
        return target?.runnerId === source.target?.runnerId && target?.runnerKind === 'work-computer';
      };
      const valid = () => current === activeMention && ref === currentSession().ref &&
        input.value === original && targetMatches();
      if (!targetMatches()) throw Error('执行电脑已变化，请重新选择插件');
      const catalog = await global.soduWorkAPI.pluginCatalog();
      if (!valid()) return null;
      const plugin = (catalog.items || []).find(row => row.pluginId === source.pluginId && row.clientId === source.clientId);
      if (!plugin || plugin.enabled === false) throw Error('原电脑的插件版本已变化或不可用，请刷新插件目录');
      const reason = conflict(plugin.pluginId);
      if (reason) throw Error(reason);
      const chosen = await current.select(plugin.pluginId, valid, {keepText: true});
      if (chosen) current.clearAction?.();
      return chosen;
    },
    selected: () => activeMention?.action?.()?.actionId || '',
    clear(actionId) {
      const selected = activeMention?.action?.();
      if (!selected || (selected.actionId || selected.id) !== actionId) return false;
      activeMention.clearAction?.();
      return true;
    },
    async select(actionId, options = {}) {
      if (!actionRows.some(row => row.id === actionId)) throw Error('此工作动作不可用');
      const allowed = options.allowed || (() => true);
      if (actionId === 'work.plugin.create') {
        const draft = activeInput?.value;
        const preserveDraft = options.preserveDraft === true;
        return selectBuilder(undefined, undefined, preserveDraft && Boolean(draft),
          () => allowed() && (preserveDraft || activeInput?.value === draft));
      }
      const current = activeMention;
      if (!current?.select) throw Error('输入区域尚未准备好，请重新打开');
      return current.select(actionId, () => activeMention === current && allowed(), {keepText: true});
    },
  };
  const mention = global.ChatPluginMention;
  if (mention?.create && !mention.create.__soduWorkMobileWrapped) {
    const originalCreate = mention.create;
    const wrapped = function (options) {
      const o = options || {};
      const control = originalCreate({...o,
        onChange() {
          if (!activeMention?.selected?.().some(row => row.pluginId === builderActionId)) builderActionId = '';
          o.onChange?.();
          global.dispatchEvent(new Event('soduwork:composer-selection'));
        },
        createPlugin: selectBuilder,
        debugPlugin: undefined,
      });
      activeMention = control;
      activeInput = o.input;
      builderActionId = '';
      if (!control) return control;
      // The PC picker uses the same plugin id for "use plugin" and "create
      // plugin". Only the latter adds an authoring prefix to the user's goal.
      const resolve = control.resolve;
      if (resolve) control.resolve = async (...args) => {
        const authoring = builderActionId;
        const result = await resolve.apply(control, args);
        for (const item of result?.items || []) {
          if (item.pluginId.endsWith(':local:plugin-builder')) item.mobileBuilderAction = item.pluginId === authoring;
        }
        return result;
      };
      const destroy = control.destroy;
      control.destroy = () => {
        if (activeMention === control) {activeMention = null; activeInput = null;}
        destroy?.();
      };
      return control;
    };
    wrapped.__soduWorkMobileWrapped = true;
    mention.create = wrapped;
  }
  global.addEventListener('pagehide', () => unregistered.splice(0).forEach(dispose => { try { dispose(); } catch (_) {} }), {once: true});
})(window);
