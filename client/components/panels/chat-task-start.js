/* Dispatch reuses the original conversation state, view generation, and persistent binding without copying controller state. */
(function (global) {
  'use strict';
  const idleExecution = new Set(['', 'failed', 'cancelled', 'canceled', 'stopped', 'interrupted']);
  function isPickableTask(task) {
    if (!task || !task.id || task.readOnly || task.canViewExecution === false || task.archivedAt ||
        task.requirementStage === 'reviewing' ||
        ['intake', 'clarifying'].includes(task.triageStage) || task.status !== 'todo') return false;
    const receipt = (task.workRouting || {}).conversationTurn || {};
    const ai = task.ai || {};
    return idleExecution.has(String(receipt.state || '').toLowerCase()) &&
      idleExecution.has(String(ai.state || '').toLowerCase()) &&
      idleExecution.has(String(ai.executionState || '').toLowerCase());
  }

  function dispatchScope(task) {
    const item = task || {}, routing = item.workRouting || {};
    return JSON.stringify([item.createdBy, item.assigneeUserId, item.executorUserId,
      item.projectId, item.project?.id, item.repoId, item.repo, item.agentId, item.agentKind,
      item.assigneeType, item.squadId, item.workflowBindingId, item.model, item.reasoningEffort,
      item.executionContext, routing.executionContext, routing.selectedStrategy, routing.selectedAgentId,
      routing.workflowBindingId, routing.selectedWorkflowBindingId, routing.requiredAgentCapabilities,
      routing.conversationTurn]);
  }

  // Repository execution stays on its selected Runner. When it needs a new
  // conversation, use the matching local runtime to host the queue as well.
  function localDispatchHost(config) {
    const context = config.executionContext, runner = context.runner || {};
    if (config.assigneeType !== 'agent' || config.bindingId || context.strategy === 'workflow' ||
        runner.mode === 'remote' || runner.remote || context.location?.mode === 'remote' ||
        (runner.clientId && runner.clientId !== global.SoduWorkAPI?.clientId)) return '';
    const portable = /^local:([a-z][a-z0-9-]{0,39})$/.exec(config.agentId);
    if (portable) return portable[1];
    const cli = context.agent?.cli || '', runnerId = runner.runnerId || runner.id;
    return runner.mode === 'local' && runner.clientId && runnerId && /^[a-z][a-z0-9-]{0,39}$/.test(cli) &&
      config.agentId === 'runner:' + runnerId + ':' + cli ? cli : '';
  }

  function mountDispatchPrompt(box, prompt) {
    const document = box.ownerDocument;
    const agents = (prompt.agents || []).filter(row => String(row?.id ?? '').trim());
    const chevron = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    box.innerHTML = '<div class="nts-dispatch-layout">' +
      '<span class="nts-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="2"/><path d="M9 20h6m-3-4v4"/></svg></span>' +
      '<span class="nts-copy"><b id="nchatTaskAgentLabel">选择执行 Agent</b><i>沿用需求已保存的工程、分支和模型配置</i></span>' +
      '<div class="nts-dispatch-actions">' +
      '<div class="nts-agent-picker"><input type="hidden" id="nchatTaskAgent">' +
      '<button type="button" class="nts-agent-trigger" aria-haspopup="listbox" aria-expanded="false" ' +
      'aria-controls="nchatTaskAgents" aria-labelledby="nchatTaskAgentLabel nchatTaskAgentName">' +
      '<span class="nts-agent-brand" aria-hidden="true"></span><span id="nchatTaskAgentName" data-user-content></span>' + chevron + '</button>' +
      '<div class="nchat-access-pop nts-agent-list" id="nchatTaskAgents" popover="auto" role="listbox" aria-labelledby="nchatTaskAgentLabel"></div>' +
      '</div><button type="button" class="nts-dispatch-start" data-task-start-dispatch>开始执行</button></div>' +
      '<button type="button" class="nts-close" data-task-start-cancel aria-label="取消"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>';
    const picker = box.querySelector('.nts-agent-picker');
    const pop = picker.querySelector('#nchatTaskAgents');
    const trigger = picker.querySelector('.nts-agent-trigger');
    const value = picker.querySelector('#nchatTaskAgent');
    const name = picker.querySelector('#nchatTaskAgentName');
    const triggerBrand = picker.querySelector('.nts-agent-brand');
    const start = box.querySelector('[data-task-start-dispatch]');
    const labels = agents.map(row => String(row.name || row.label || row.id));
    const brand = row => global.AgentBrand?.element?.(row.cliName || row.cli || row.id, { document });
    const rows = agents.map((row, index) => {
      const choice = document.createElement('button');
      choice.type = 'button'; choice.tabIndex = -1;
      choice.className = 'wc-pop-row nts-agent-option';
      choice.setAttribute('role', 'option');
      const icon = brand(row);
      if (icon) { icon.setAttribute('aria-hidden', 'true'); choice.append(icon); }
      const text = document.createElement('span');
      text.textContent = text.title = labels[index]; text.setAttribute('data-user-content', '');
      const check = document.createElement('b');
      check.className = 'wc-check'; check.textContent = '✓'; check.setAttribute('aria-hidden', 'true');
      choice.append(text, check);
      choice.addEventListener('click', () => { select(index); close(); trigger.focus({ preventScroll: true }); });
      return choice;
    });
    pop.append(...rows);
    let selected = -1, resize;
    function select(index) {
      selected = index;
      const row = agents[index];
      value.value = row ? String(row.id) : '';
      name.textContent = name.title = row ? labels[index] : (global.SoduWorkI18n?.translateText?.('没有可用 Agent') || '没有可用 Agent');
      const icon = row && brand(row);
      triggerBrand.replaceChildren(...(icon ? [icon] : []));
      trigger.disabled = start.disabled = !row;
      rows.forEach((choice, at) => {
        choice.setAttribute('aria-selected', String(at === index));
        choice.classList.toggle('on', at === index);
      });
    }
    function position() { global.WorkComposer?.placeRuntime(trigger, pop); }
    function close() {
      resize?.disconnect();
      if (pop.matches(':popover-open')) pop.hidePopover();
    }
    function open(index) {
      if (selected < 0) return;
      if (!pop.matches(':popover-open')) pop.showPopover();
      trigger.setAttribute('aria-expanded', 'true');
      position();
      rows[index].focus({ preventScroll: true });
      rows[index].scrollIntoView({ block: 'nearest' });
    }
    pop.addEventListener('beforetoggle', event => {
      if (event.newState === 'open') {
        resize = new global.ResizeObserver(position);
        resize.observe(trigger);
      } else {
        resize?.disconnect();
        trigger.setAttribute('aria-expanded', 'false');
      }
    });
    trigger.addEventListener('click', () => pop.matches(':popover-open') ? close() : open(selected));
    trigger.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault(); open(event.key === 'ArrowUp' ? rows.length - 1 : selected);
    });
    pop.addEventListener('keydown', event => {
      const index = rows.indexOf(document.activeElement);
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); close(); trigger.focus({ preventScroll: true }); return;
      }
      if (event.key === 'Tab') {
        event.preventDefault(); close();
        const nextControl = event.shiftKey ? trigger : start;
        nextControl.focus({ preventScroll: true });
        return;
      }
      if (index >= 0 && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); rows[index].click(); return;
      }
      let next;
      switch (event.key) {
        case 'ArrowDown': next = (index + 1) % rows.length; break;
        case 'ArrowUp': next = (index + rows.length - 1) % rows.length; break;
        case 'Home': next = 0; break;
        case 'End': next = rows.length - 1; break;
        default: return;
      }
      event.preventDefault(); rows[next].focus();
    });
    picker.addEventListener('focusout', event => {
      if (event.relatedTarget && !picker.contains(event.relatedTarget)) close();
    });
    picker.addEventListener('click', event => event.stopPropagation());
    select(agents.length ? 0 : -1);
    return { picker, close };
  }

  function create(ctx, {
    _viewGuard, _activateTaskPreview, _sessionContext, _collabEntryStatus, _persistTaskBinding,
    _bindCollaborationTask, _setCollabEntryStatus, _openTaskPicker, _openTask,
  }) {
    let dispatchUi = null;
    function _taskExecutionConfig(task, requested) {
      const item = task || {}, opts = requested || {}, routing = item.workRouting || {};
      // Represent only the executor's explicit selection; the main process and Hub still validate permissions, directories, and pending state.
      if (opts.executionChoice === 'native') return {controlled:false, adapterId:'pi', config:{...opts,
        agentId:'local:pi', assigneeType:'agent', repo:{}, bindingId:'', model:'', modelProviderId:'', reasoningEffort:'', reuseConversation:false,
        executionContext:{strategy:'direct',agent:{id:'local:pi',cli:'pi'},runner:{mode:'local'}}}};
      const context = { ...(item.executionContext || routing.executionContext || {}), ...(opts.executionContext || {}) };
      const agent = context.agent || {}, runner = context.runner || {};
      const agentId = String(opts.agentId || agent.id || agent.key || context.agentId ||
        item.agentId || context.agentKind || (agent.cli ? 'local:' + agent.cli : '') || '').trim();
      const repo = opts.repo || context.repo || item.repo || {};
      const bindingId = opts.bindingId || item.workflowBindingId || context.workflowId || context.workflowBindingId ||
        context.plugin?.bindingId || routing.workflowBindingId || routing.selectedWorkflowBindingId || '';
      const assigneeType = opts.assigneeType || context.assigneeType || 'agent';
      const controlled = !opts.reuseConversation && Boolean(bindingId || context.strategy === 'workflow' || routing.selectedStrategy === 'workflow' ||
        assigneeType === 'squad' || item.repoId || context.repoId || repo.id || repo.path ||
        runner.mode === 'remote' || runner.remote === true || context.location?.mode === 'remote' || /^runner:/.test(agentId));
      // A requested/context default is explicit. The index's normalized empty
      // top-level model is only missing metadata, not a new execution choice.
      const reuseDraft = !controlled && ctx._snap?.workOnly === true && ctx._sessionId &&
        !opts.forceNew && (!opts.chatId || opts.chatId === ctx._sessionId) &&
        (opts.source !== 'task-dispatch' || opts.reuseConversation);
      // A model and its provider belong to one choice. Only inherit a work
      // card's provider when actually inheriting that card's model.
      const model = String(opts.model !== undefined ? opts.model :
        context.model ?? (item.model || (reuseDraft ? ctx._sessionOptions.modelName : '')) ?? '').trim();
      const adapterId = controlled ? '' : agentId.replace(/^local:/, '');
      const sameDraft = reuseDraft && model === ctx._sessionOptions.modelName &&
        (!adapterId || adapterId === (ctx._sessionOptions.adapterId || 'pi'));
      let modelProviderId = '';
      if (model && !controlled) {
        if (opts.model !== undefined) modelProviderId = String(opts.modelProviderId || '').trim();
        else if (sameDraft) modelProviderId = ctx._sessionOptions.modelProviderId || '';
      }
      const config = { ...opts, agentId, assigneeType, repo, bindingId, model, modelProviderId,
        reasoningEffort: opts.reasoningEffort ?? context.reasoningEffort ??
          (reuseDraft ? ctx._sessionOptions.reasoningEffort : '') ?? '', executionContext: context };
      const matchesModel = () => {
        const selected = ctx._snap?.modelSelection;
        const provider = selected ? selected.providerId || selected.model?.providerId : ctx._model?.providerId;
        return model === ctx._workModel() && (!config.modelProviderId || config.modelProviderId === provider);
      };
      return { controlled, adapterId, matchesModel, config };
    }
    function _renderTaskStartPrompt() {
      const box = document.getElementById('nchatTaskSuggest');
      const prompt = ctx._taskStartPrompt;
      if (!box) return;
      const dispatch = prompt?.kind === 'dispatch' &&
        !ctx._sessionOptions.acceptanceSession && !ctx._sessionOptions.acceptanceExecutionSession;
      if (dispatchUi && (!dispatch || dispatchUi.prompt !== prompt || !box.contains(dispatchUi.picker))) {
        dispatchUi.close();
        dispatchUi = null;
      }
      box.classList.toggle('is-agent-dispatch', dispatch);
      if (ctx._sessionOptions.acceptanceSession || ctx._sessionOptions.acceptanceExecutionSession) {
        // Acceptance sessions populate task context in the editor. Users select plugins through
        // the existing editor entry point; avoid a duplicate card implying mandatory configuration.
        box.replaceChildren();
        box.classList.remove('show');
        return;
      }
      if (!prompt) {
        if (!ctx._pendingProposal) { box.classList.remove('show'); box.innerHTML = ''; }
        return;
      }
      if (dispatch) {
        if (!dispatchUi) dispatchUi = { prompt, ...mountDispatchPrompt(box, prompt) };
      } else if (prompt.kind === 'confirm') {
        box.innerHTML = '<span class="nts-mark"><svg viewBox="0 0 24 24"><path d="M12 4v16M4 12h16"/></svg></span>' +
          '<span class="nts-copy"><b>开始执行这个需求？</b><i>' + ctx.esc(prompt.title || '当前需求') +
          ' · 将沿用已保存的执行配置</i></span><button class="nts-create" data-task-start-confirm>开始</button>' +
          '<button class="nts-close" data-task-start-cancel aria-label="取消">×</button>';
      } else {
        box.innerHTML = '<span class="nts-copy"><b>选择要开始的需求</b><i>只显示你当前可以执行的需求</i></span>' +
          '<span class="nts-task-options">' + (prompt.tasks || []).map((task) =>
            '<button type="button" data-task-start-id="' + ctx.esc(task.id) + '">' +
            ctx.esc(task.title || '未命名需求') + '</button>').join('') + '</span>';
      }
      box.classList.add('show');
    }

    async function _startTask(task, options) {
      const api = global.SoduWorkAPI, opts = options || {};
      let item = task || {};
      const id = String(item.id || '');
      if (!api || !id || ctx._collabStarts.has(id)) return false;
      // Reserve the click before any authority read, and release only this
      // view's set so a late result cannot unlock a different conversation.
      const starts = ctx._collabStarts;
      starts.add(id);
      let current = _viewGuard(true);
      try {
        // The collaboration index has taskId and display fields only. Unlike
        // Hub tasks it has neither routing nor execution context; never start
        // from that partial snapshot while its background refresh is pending.
        const indexOnly = (String(item.taskId || '') === id || ctx._collabTasks.get(id)?.passive === true) &&
          !Object.hasOwn(item, 'workRouting') && !Object.hasOwn(item, 'executionContext');
        if ((indexOnly || item.readOnly || item.canViewExecution === false || item.archivedAt ||
            ['intake', 'clarifying'].includes(item.triageStage)) && typeof api.getTask === 'function') {
          const reading = _viewGuard(), entry = ctx._collabTasks.get(id), removed = entry?.queueRemoved;
          const live = await api.getTask(id);
          if (!reading() || (entry && (ctx._collabTasks.get(id) !== entry || !removed && entry.queueRemoved))) return false;
          if (!live || String(live.id || '') !== id) throw new Error('需求不存在或已变化，请在需求池重新确认');
          // Replace instead of merging: synthesized empty index fields must
          // not survive when the authoritative task omits that choice.
          item = live;
          if (indexOnly && !isPickableTask(item))
            throw new Error('这条需求暂时不能开始，请先在需求池确认准备阶段和执行权限');
        } else if (indexOnly) throw new Error('需求详情暂时无法读取，请重新打开后重试');
        if (item.readOnly || item.canViewExecution === false || item.archivedAt ||
            ['intake', 'clarifying'].includes(item.triageStage) ||
            (opts.fromComposer && !opts.retry && !isPickableTask(item))) {
          if (typeof global.petSay === 'function') global.petSay('这条需求暂时不能开始，请先在需求池确认准备阶段和执行权限');
          return false;
        }
        const existing = ctx._collabTasks.get(id);
        if (existing && /^(starting|dispatching|doing|running|executing|streaming|queued)$/.test(
          _collabEntryStatus(existing)) && existing.nativeTurn) return false;
        const reuseConversation = opts.taskExecution?.reuseConversation ?? existing?.reuseConversation ?? Boolean(ctx._snap?.requirementContext);
        if (reuseConversation) {
          const reason = global.RequirementSessionContext?.compatibility(item, _sessionContext());
          if (reason) throw new Error(reason);
        }
        const selection = _taskExecutionConfig(item, { ...(reuseConversation ? {reuseConversation:true} : {}), ...(opts.taskExecution || {}),
          ...(opts.candidate ? { agentId: opts.candidate.id || opts.candidate.cliName } : {}) });
        const config = selection.config;
        const context = config.executionContext;
        const routing = item.workRouting || {};
        let bindingId = config.executionChoice === 'native' ? '' : (config.bindingId || context.workflowId || context.workflowBindingId ||
          context.plugin && context.plugin.bindingId || item.workflowBindingId || routing.workflowBindingId || routing.selectedWorkflowBindingId || '');
        if (config.executionChoice !== 'native' && !bindingId && (routing.selectedStrategy === 'workflow' || context.strategy === 'workflow')) {
          const result = await api.taskExecutionOptions({ taskId: id, projectId: item.projectId || '', repoId: item.repoId || '' });
          if (!current()) return false;
          bindingId = (result.recommendation || {}).workflowBindingId || '';
          if (!bindingId) throw new Error('需求选择的工作流尚不可用，请补充执行配置');
        }
        config.bindingId = bindingId;
        if (!bindingId) {
          const controlled = selection.controlled;
          let wanted = config.agentId;
          if (controlled && !wanted) {
            const result = await api.listAIAgents();
            if (!current()) return false;
            const available = (result.agents || []).filter(row => row.online !== false && row.available !== false);
            if (available.length !== 1) {
              ctx._taskStartPrompt = { kind: 'dispatch', task: item, title: item.title, agents: available, retry: opts.retry };
              _renderTaskStartPrompt(); return false;
            }
            wanted = available[0].id;
          }
          config.agentId = wanted;
          if (!controlled && !ctx._ref) ctx._sessionOptions = { ...ctx._sessionOptions,
            adapterId: wanted.replace(/^local:/, '') || ctx._sessionOptions.adapterId || 'pi',
            modelName: config.model, modelProviderId: config.modelProviderId, reasoningEffort: config.reasoningEffort };
          if (!controlled && ctx._ref && wanted && wanted.replace(/^local:/, '') !== String(ctx._sessionOptions.adapterId || 'pi'))
            throw new Error('需求选择的 Agent 与当前对话不同，请确认执行配置，已有对话不会被更换底座');
        }
        const ready = ctx._snap?.execution?.canContinueOnDevice
          ? await _activateTaskPreview(guard => { current = guard; }) : await ctx._ensure();
        if (!current()) return false;
        current = _viewGuard();
        if (!ready) throw new Error(ctx._snap?.historyRecovery?.reason || '当前会话还没有准备好');
        const verifyChoice = () => {
          if (bindingId || selection.controlled) return;
          if (selection.adapterId && selection.adapterId !== String(ctx._sessionOptions.adapterId || 'pi'))
            throw new Error('需求选择的 Agent 与当前对话不同，请确认执行配置，已有对话不会被更换底座');
          if (config.model && !selection.matchesModel())
            throw new Error('当前会话使用的模型与派活选择不同，请先在会话中确认模型，避免静默更换配置');
        };
        verifyChoice();
        // A name-only dispatch can resolve to a specific provider on open.
        // Freeze that confirmed choice before binding yields to the composer.
        if (!bindingId && !selection.controlled && !reuseConversation && config.model && !config.modelProviderId &&
            ctx._snap?.modelSelection) {
          config.modelProviderId = global.RequirementSessionContext.confirmedProvider(config.model, ctx._snap.modelSelection);
        }
        const bound = await _persistTaskBinding(id, item.title);
        if (!current()) return false;
        if (!bound) {
          // The picker already linked this task on open. Release only its unsent
          // queue entry for retry, preserving earlier tasks and newer turns.
          const pending = opts.pickerEntry;
          if (pending?.pendingSend && !pending.nativeTurn && ctx._collabTasks.get(id) === pending)
            _setCollabEntryStatus(pending, 'failed', 'failed');
          return false;
        }
        verifyChoice();
        _bindCollaborationTask(id, item.title, { persist: false, taskMeta: item,
          projectId: item.projectId || '', repoId: item.repoId || '', queueMode: 'serial' });
        const entry = ctx._collabTasks.get(id);
        if (global.ChatCollaborationStore && typeof ChatCollaborationStore.setQueueRemoved === 'function' &&
            !ChatCollaborationStore.setQueueRemoved(ctx._sessionId || ctx._ref, id, false)) {
          throw new Error('需求队列未能保存，请重试');
        }
        entry.nativeTurn = true; entry.reuseConversation = reuseConversation; entry.queueRemoved = false; entry.queueState = 'queued';
        ctx._taskStartPrompt = null;
        const accepted = await ctx._send(opts.instruction || item.note || item.description || item.title, {
          taskId: id, taskTitle: item.title || '', retry: opts.retry === true, taskExecution: config,
          submissionId: opts.submissionId || '', useComposer: opts.fromComposer === true, onRefusal: opts.onRefusal,
          ...(opts.assignmentPlugin ? { plugins: [opts.assignmentPlugin] } : {}),
        });
        if (!current()) return Boolean(accepted);
        if (!accepted) _setCollabEntryStatus(entry, 'failed', 'failed');
        else if (entry.queueState === 'queued') _setCollabEntryStatus(entry, 'queued');
        ctx._render(); ctx.refreshHistory(); return Boolean(accepted);
      } catch (error) {
        if (!current()) return false;
        _setCollabEntryStatus(ctx._collabTasks.get(id), 'failed', 'failed');
        ctx._taskOpenError = String(error && error.message || error);
        if (typeof petSay === 'function') petSay(ctx._taskOpenError);
        ctx._render(); return false;
      } finally { starts.delete(id); }
    }

    async function _startTaskCommand() {
      if (ctx._collaborationTaskId) {
        ctx._taskStartPrompt = { kind: 'confirm', title: ctx._collaborationTask && ctx._collaborationTask.title };
        ctx._dismissProposal(true); _renderTaskStartPrompt(); return true;
      }
      ctx._dismissProposal(true); await _openTaskPicker();
      return true;
    }

    async function enqueueTask(taskId, options) {
      let opts = options || {};
      const current = _viewGuard();
      let task = await global.SoduWorkAPI.getTask(taskId);
      if (!current()) return {ok:false,reason:'会话已切换，需求未发送，请在目标会话重试'};
      if (!task) return { ok: false, reason: '需求不存在' };
      if (!isPickableTask(task)) return { ok: false, reason: '需求尚未准备好、已开始执行或无执行权限，请在需求池查看当前状态' };
      const requestedScope = dispatchScope(task);
      let preferredOriginal = false;
      if (opts.source === 'task-dispatch' && !opts.forceNew && !opts.chatId && !opts.reuseConversation &&
          !opts.acceptanceSession && !opts.acceptanceExecutionSession && !opts.reworkSession) {
        const original = await global.TaskConversationNavigation?.preferredConversation?.(task);
        if (!current()) return {ok:false,reason:'会话已切换，需求未发送，请在目标会话重试'};
        if (original) {
          preferredOriginal = true;
          opts = {...opts, chatId: original, preferredConversation: true};
        }
      }
      const selection = _taskExecutionConfig(task, opts), config = selection.config;
      // Arranging execution is an explicit dispatch, even when its archive
      // already has requirement context from a previous turn.
      if (opts.source === 'task-dispatch' && !opts.reuseConversation) config.reuseConversation = false;
      if (['task-dispatch', 'requirement-session'].includes(opts.source) && Object.hasOwn(opts, 'brief')) {
        config.dispatchInstructions = {note: String(opts.brief || ''),
          submissionMode: opts.submissionMode || 'default'};
      }
      const ec = config.executionContext, controlled = selection.controlled, kind = selection.adapterId;
      if (opts.assignmentPlugin && controlled) return {ok:false, reason:'所选插件需要本机会话才能执行'};
      if (opts.assignmentPlugin !== undefined) {
        config.assignmentPluginId = opts.assignmentPlugin?.pluginId || '';
        delete config.assignmentPlugin;
      }
      const info = ctx.sessionInfo();
      const hasExecutionReceipt = Boolean(task.workRouting?.conversationTurn?.conversationId);
      // Same-owner dispatch reuses verified provenance; unrelated visible chats remain isolated.
      const firstDispatch = opts.source === 'task-dispatch' && task.status === 'todo' &&
        !hasExecutionReceipt && !opts.reuseConversation && !opts.chatId;
      const forceNew = opts.forceNew === true || firstDispatch;
      const taskNavigation = (forceNew || opts.source === 'task-dispatch') && !opts.reuseConversation;
      if (opts.reuseConversation && ctx._ref && (!opts.chatId || opts.chatId === ctx._sessionId)) {
        const reason = global.RequirementSessionContext?.compatibility(task, _sessionContext());
        if (reason) return {ok:false,reason};
      }
      const sessionOptions = !controlled ? { adapterId: kind || info.adapterId || 'pi',
        modelName: config.model, modelProviderId: config.modelProviderId, reasoningEffort: config.reasoningEffort } : {};
      const host = controlled && opts.source === 'task-dispatch' && task.workRouting?.selectedStrategy !== 'workflow'
        ? localDispatchHost(config) : '';
      const validatingCurrent = !opts.chatId || opts.chatId === ctx._sessionId;
      if (!taskNavigation && validatingCurrent && ctx._ref && kind && kind !== info.adapterId) return { ok: false,
        reason: '当前会话使用 ' + info.adapterId + '，请先打开 ' + kind + ' 会话再派活，已有对话不会被更换底座' };
      if (!taskNavigation && validatingCurrent && ctx._ref && !controlled && config.model && !selection.matchesModel()) return { ok: false,
        reason: '当前会话使用的模型与派活选择不同，请先在会话中确认模型，避免静默更换配置' };
      const openOptions = { source: 'task-dispatch',
        task, ...(opts.reuseConversation ? {} : {sessionOptions}), forceNew, chatId: opts.chatId || '', navigation: taskNavigation,
        ...(host ? {newSessionOptions:{adapterId:host, modelName:config.model, modelProviderId:'', reasoningEffort:config.reasoningEffort}} : {}),
        preferredConversation: opts.preferredConversation === true,
        reuseCurrent: opts.reuseConversation ? (!opts.chatId || opts.chatId === ctx._sessionId) :
          !taskNavigation && (!task.projectId || !info.projectId || task.projectId === info.projectId) };
      let opened = await _openTask(taskId, task.title, openOptions);
      if (!opened) return { ok: false, reason: ctx._taskOpenError || '需求会话未能打开' };
      const restored = ctx.sessionInfo();
      const codexChoice = (kind || restored.adapterId) === 'codex';
      const differentChoice = Boolean(kind && kind !== restored.adapterId || config.model && !selection.matchesModel() ||
        codexChoice && config.reasoningEffort && config.reasoningEffort !== ctx._snap?.thinking?.level);
      if (preferredOriginal && !controlled && differentChoice) {
        // An explicit dispatch choice changes the active runtime segment, not
        // the original conversation identity or its creation/execution history.
        const sameView = _viewGuard(), sequence = ctx._taskOpenSeq;
        const unchanged = () => sameView() && sequence === ctx._taskOpenSeq;
        const confirmTask = async () => {
          let latest;
          try { latest = await global.SoduWorkAPI.getTask(taskId); }
          catch (_) { throw Error('需求暂时无法确认，请重新安排执行'); }
          if (!unchanged()) throw Error('会话已切换，需求未发送，请在目标会话重试');
          if (String(latest?.id || '') !== String(taskId) || !isPickableTask(latest) || dispatchScope(latest) !== requestedScope)
            throw Error('需求状态或执行配置已变化，请重新安排执行');
          task = latest;
        };
        try {
          await confirmTask();
          const api = ctx._api(), ref = ctx._ref;
          if (kind && kind !== ctx.sessionInfo().adapterId) {
            if (typeof api.selectAgent !== 'function') throw Error('当前客户端不支持切换底座，请更新后在原会话重试');
            // Omitting the provider would carry a same-named model's previous
            // provider across Agents, even for a new name-only assignment.
            const result = await api.selectAgent(ref, kind, {modelName: config.model, modelProviderId: config.modelProviderId});
            if (!unchanged()) throw Error('会话已切换，需求未发送，请在目标会话重试');
            if (!result?.ok) throw Error(result?.reason || '底座切换未能确认，请在原会话重试');
            if (!result.snapshot || result.snapshot.adapterId !== kind)
              throw Error('底座切换结果尚未确认，请重新打开原会话后重试');
            ctx._snap = result.snapshot;
            ctx._sessionOptions.adapterId = result.snapshot.adapterId;
            ctx._sessionOptions.displayName = result.snapshot.displayName || result.displayName;
            ctx._sessionOptions.modelName = result.snapshot.modelSelection?.name || '';
            ctx._sessionOptions.modelProviderId = result.snapshot.modelSelection?.providerId || '';
            ctx._sessionOptions.modelLabel = result.snapshot.modelSelection?.model?.label || ctx._sessionOptions.modelName;
            ctx._sessionOptions.reasoningEffort = kind === 'codex' ? result.snapshot.thinking?.level || '' : '';
            ctx._model = result.snapshot.modelSelection?.model || null;
            ctx._render();
          } else if (config.model && !selection.matchesModel()) {
            if (typeof api.selectModel !== 'function') throw Error('当前底座不支持切换模型，请在原会话核对执行选项');
            const result = await api.selectModel(ref, config.model, config.modelProviderId);
            if (!unchanged()) throw Error('会话已切换，需求未发送，请在目标会话重试');
            if (!result?.ok || !result.selection) throw Error(result?.reason || '模型切换未能确认，请在原会话重试');
            if (ctx._snap) ctx._snap.modelSelection = result.selection;
            ctx._sessionOptions.modelName = result.selection.name;
            ctx._sessionOptions.modelProviderId = result.selection.providerId || '';
            ctx._sessionOptions.modelLabel = result.selection.model?.label || result.selection.name;
            ctx._model = result.selection.model || null;
            if (result.thinking && ctx._snap) ctx._snap.thinking = result.thinking;
            ctx._render();
          }
          if (config.model && !selection.matchesModel())
            throw Error('模型切换结果尚未确认，请在原会话重新选择后重试');
          if (codexChoice && config.reasoningEffort) {
            if (typeof api.setThinking !== 'function') throw Error('当前客户端不支持切换推理强度，请更新后重试');
            const result = await api.setThinking(ref, config.reasoningEffort);
            if (!unchanged()) throw Error('会话已切换，需求未发送，请在目标会话重试');
            if (!result?.ok || result.thinking?.level !== config.reasoningEffort)
              throw Error(result?.reason || '推理强度尚未确认，请在原会话重试');
            if (ctx._snap) ctx._snap.thinking = result.thinking;
            ctx._sessionOptions.reasoningEffort = result.thinking.level;
          }
          await confirmTask();
        } catch (error) {
          return {ok:false, reason:String(error?.message || '执行选项未能确认，请在原会话重试')};
        }
      }
      if (opts.reuseConversation) {
        const reason = global.RequirementSessionContext?.compatibility(task, _sessionContext());
        if (reason) return {ok:false,reason};
      }
      const conversationId = ctx._sessionId;
      let refusal = '';
      const accepted = await _startTask({ ...task, executionContext: ec }, {
        taskExecution: config, instruction: opts.brief, assignmentPlugin: opts.assignmentPlugin,
        onRefusal: reason => { if (typeof reason === 'string') refusal = reason.trim(); },
      });
      return { ok: accepted, task, conversationId, queued: accepted,
        ...(accepted ? {} : { reason: refusal || ctx._taskOpenError || '需求未能进入会话队列，请查看会话提示' }) };
    }
    return { _taskExecutionConfig, _renderTaskStartPrompt, _startTask, _startTaskCommand, enqueueTask };
  }
  global.ChatTaskStart = { create, isPickableTask };
})(window);
