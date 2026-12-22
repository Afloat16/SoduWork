/* One toolbar entry. Each tab edits its existing device-scoped settings. */
(function (global) {
  'use strict';
  const B = global.RequirementBots, V = global.RequirementsView, R = global.Requirements;
  const title = mode => mode === 'review' ? '自动验收' : '自动接单';
  const label = mode => mode === 'review' ? '验收底座' : '执行底座';
  const modes = ['execute', 'review'];
  const activityLabel = {running:'运行中',waiting:'等待恢复',attention:'需处理',failed:'执行失败',paused:'已暂停'};
  const button = () => '<button type="button" class="sw-btn rq-bot-button" data-rq-bot="automation" ' +
    'aria-label="研发自动化" aria-expanded="false" aria-haspopup="dialog">' +
    '<img src="components/requirements/automation-mascot.webp" width="34" height="34" alt="" draggable="false">' +
    '<span>研发自动化</span></button>';
  let host, origin, mode, select, plugin, toggle, access, runtimes, plugins, loadError, pluginError, statusTimer;
  const agentName = id => global.AgentBrand?.LABELS[id] || id;
  function executionIdleReason(tasks, plan) {
    const claimed = tasks.find(t => t.claimedByMe === true && R.stage(t) === 'ready');
    if (!claimed) return plan ? B.planStatus() || '正在核对项目需求…' : '暂无本机已认领的待开始需求';
    if (claimed.repoId && (!claimed.projectId || !claimed.repositoryIssue?.catalogId)) return '请先确认项目和仓库关联';
    if (B.route(claimed) === 'artifact') return '请在需求卡片确认交付方式';
    return '请在需求详情确认执行设置';
  }
  // Only receipts matching a current task and its exact delivery or review version are relevant.
  function status(name, tasks, jobs, agentId, plan = null) {
    if (plan) tasks = tasks.filter(task => task.projectId === plan.projectId);
    const eligible = tasks.filter(t => B.eligible(name, t, false, agentId));
    if (!eligible.length) return name === 'review' ? global.RequirementBotReview.idleReason(tasks) : executionIdleReason(tasks, plan);
    const byKey = new Map(jobs.filter(j => j.mode === name).map(j => [j.key, j]));
    const counts = new Map();
    let reason, retry;
    for (const task of eligible) {
      const key = B.keyFor(name, task), job = byKey.get(key), state = job?.status || 'waiting';
      counts.set(state, (counts.get(state) || 0) + 1);
      if (state === 'waiting' && job?.retryAt && job.preflightCode) retry ||= B.reason(key, job);
      if (state === 'blocked') {
        const route = name === 'execute' && task.workRouting?.issueDelivery;
        reason ||= B.reason(key, job) || (route?.state === 'pending' && route.detail);
      }
    }
    if (retry) return retry + '，将自动重试' + (counts.has('blocked') ? ' · ' + counts.get('blocked') + ' 项受阻' : '');
    if (reason) return counts.get('blocked') === 1 ? reason : counts.get('blocked') + ' 项受阻 · ' + reason;
    return [
      counts.has('blocked') && counts.get('blocked') + ' 项受阻，可在卡片重试',
      counts.has('waiting') && counts.get('waiting') + ' 项待启动',
      counts.has('starting') && counts.get('starting') + ' 项启动中',
      counts.has('started') && '已发起 ' + counts.get('started') + ' 项',
      counts.has('canceled') && '已取消 ' + counts.get('canceled') + ' 项',
    ].filter(Boolean).join(' · ');
  }
  // Keep single-item decisions with the requirement, separate from the two preferences.
  function cardAction(task) {
    const name = R.stage(task) === 'reviewing' ? 'review' : 'execute';
    const state = B.read(), {agentId:agent, accessMode, pluginId} = state[name], key = B.keyFor(name, task);
    const item = state.jobs.find(j => j.key === key);
    const cancel = item?.status === 'waiting';
    const retryReview = B.previousReview(item);
    if (!cancel && ((!retryReview && ['starting','started'].includes(item?.status)) || !B.eligible(name, task, true, agent))) return '';
    const action = name === 'review' ? '验收' : B.route(task) === 'artifact' ? '仅交成果' : '执行';
    const text = cancel ? '取消排队' : (item?.status === 'blocked' || retryReview ? '重试' : '') + action + ' · ' + agentName(agent);
    return '<button type="button" role="menuitem" data-rq-bot-task="' + V.esc(task.id) +
      '" data-mode="' + name + '" data-key="' + V.esc(key) + '" data-agent="' + V.esc(agent) +
      '" data-access="' + V.esc(accessMode) + '" data-plugin="' + V.esc(pluginId) +
      '" data-action="' + (cancel ? 'cancel' : 'run') + '" title="' + V.esc(B.reason(key) || text) + '"' +
      (!cancel && !B.ready() ? ' disabled' : '') + '>' + V.esc(text) + '</button>';
  }
  function act(task, control) {
    const {mode, key, agent, action, access, plugin} = control.dataset;
    if (key !== B.keyFor(mode, task)) return false;
    if (action === 'cancel') return B.cancel(key);
    const config = B.read()[mode];
    return agent === config.agentId && access === config.accessMode && plugin === config.pluginId &&
      B.enqueue(task, true, mode);
  }
  function close() {
    if (!host) return;
    const previous = host; host = null;
    global.clearInterval(statusTimer);
    editor = null;
    origin?.setAttribute('aria-expanded', 'false');
    global.ForwardSelect?.destroy(previous);
    if (previous.matches(':popover-open')) previous.hidePopover();
    previous.remove();
  }
  function position() {
    if (!host || !origin?.isConnected) return;
    const a = origin.getBoundingClientRect(), b = host.getBoundingClientRect();
    host.style.left = Math.max(8, Math.min(innerWidth - b.width - 8, a.right - b.width)) + 'px';
    host.style.top = Math.max(8, Math.min(innerHeight - b.height - 8, a.bottom + 7)) + 'px';
  }
  const scopeLabel = pool => pool ? '分给我 + 公共池' : '仅分给我';
  const settingsKey = state => JSON.stringify([state.plan, state.execute, state.review]);
  let editor, projects, projectError, projectsRequested;
  async function loadProjects(panel) {
    projectsRequested = true;
    try {
      const list = await global.SoduWorkAPI.getProjects();
      if (host !== panel) return;
      projects = list;
    } catch (_) {
      if (host !== panel) return;
      projects = []; projectError = '项目加载失败，请重新打开';
    }
    sync();
  }
  function endEdit() {
    const section = host.querySelector('.rbot-editor');
    global.ForwardSelect?.destroy(section);
    section.replaceChildren();
    editor = null;
  }
  function editPlan(full) {
    const state = B.read(), plan = state.plan;
    if (editor) endEdit();
    if (!full && !plan) { sync(); return; }
    const section = host.querySelector('.rbot-editor');
    section.innerHTML = (full ?
      '<div class="rbot-picker"><span>项目</span><select aria-label="项目" data-search-placeholder="搜索项目" disabled><option value="">加载中…</option></select></div>' +
      '<div class="rbot-picker"><span>接单范围</span><select aria-label="接单范围"><option value="mine">' + scopeLabel(false) +
      '</option><option value="pool">' + scopeLabel(true) + '</option></select></div>' +
      '<label class="rbot-rework"><input type="checkbox" data-rbot-rework>' +
      '<span>自动返修一次</span><small>仅限 AI 验收退回的本机文件交付</small></label>' +
      '<div class="rbot-summary">' + modes.map(name => {
        const {agentId, accessMode} = state[name];
        return '<div><span>' + label(name) + '</span><b>' + V.esc(agentName(agentId)) + '</b><span>' +
          (accessMode === 'full' ? '完全访问' : '标准权限') + '</span></div>';
      }).join('') + '</div>' +
      '<div>仅处理该项目当前和后续的需求。<span data-rbot-pool hidden>自动认领公共池中无人负责的需求。</span>只验收分配给我的成果，代码合并仍需人工审批。</div>' :
      '<div>切回半自动将关闭自动接单和自动验收。已启动的任务会继续执行。</div>') +
      '<div class="rbot-error" role="alert" hidden></div><div class="rbot-actions">' +
      '<button type="button" class="sw-btn" data-rbot-cancel>取消</button>' +
      '<button type="button" class="sw-btn sw-btn-primary" data-rbot-apply>' +
      (full ? plan ? '确认更改' : '确认开启' : '确认切换') + '</button></div>';
    const [project, range] = section.querySelectorAll('select');
    const rework = section.querySelector('[data-rbot-rework]');
    const apply = section.querySelector('[data-rbot-apply]'), error = section.querySelector('[role=alert]');
    if (full) {
      range.value = plan?.includePool ? 'pool' : 'mine';
      rework.checked = plan?.rework === true;
      project.onchange = range.onchange = rework.onchange = sync;
      global.ForwardSelect?.enhance(range);
    }
    const cancel = () => {
      endEdit(); sync();
      host.querySelector('[data-rbot-plan][aria-pressed=true]').focus();
    };
    section.querySelector('[data-rbot-cancel]').onclick = cancel;
    // A scope preview grants nothing. Any change from another window
    // invalidates the displayed agent and access summary.
    const key = settingsKey(state);
    editor = {full, key, refresh() {
      if (!full) return;
      section.querySelector('[data-rbot-pool]').hidden = range.value !== 'pool';
      if (projects && project.disabled) {
        const title = projects.length ? '请选择项目' : '暂无可用项目';
        const placeholder = new Option(title, ''); placeholder.disabled = true;
        project.replaceChildren(placeholder, ...projects.map(({id,name}) => {
          const entry = new Option(name || id, id); entry.setAttribute('data-user-content',''); return entry;
        }));
        project.value = projects.some(row => row.id === plan?.projectId) ? plan.projectId : '';
        project.disabled = !projects.length;
      }
      global.ForwardSelect?.enhance(project);
      const valid = modes.every(name => {
        const {agentId, accessMode, pluginId} = state[name];
        return runtimes?.some(row => row.id === agentId && B.available(agentId, row.availability, accessMode)) &&
          (!pluginId || plugins?.some(row => row.id === pluginId));
      });
      error.textContent = !B.ready() ? '等待连接' : projectError || (projects && !projects.length ? '暂无可用项目' :
        !valid && runtimes && plugins ? '请先检查接单和验收的底座、插件与权限' : '');
      error.hidden = !error.textContent;
      const unchanged = plan?.projectId === project.value && plan.includePool === (range.value === 'pool') &&
        (plan.rework === true) === rework.checked;
      apply.disabled = !!error.textContent || !valid || !project.value || unchanged;
    }};
    apply.onclick = () => {
      if (key !== settingsKey(B.read())) { cancel(); return; }
      if (full && (apply.disabled || !projects?.some(p => p.id === project.value))) return;
      const next = full ? {projectId:project.value, includePool:range.value === 'pool', ...(rework.checked ? {rework:true} : {})} : null;
      if (!B.configurePlan(next)) {
        error.textContent = '设置未保存，请检查连接'; error.hidden = false;
      } else cancel();
    };
    sync();
    if (full && !project.disabled) project.focus();
  }
  function syncPlan(state) {
    const {plan} = state;
    if (editor && settingsKey(state) !== editor.key) endEdit();
    if ((plan || editor?.full) && !projectsRequested) void loadProjects(host);
    for (const btn of host.querySelectorAll('[data-rbot-plan]')) {
      const selected = (btn.dataset.rbotPlan === 'full') === (editor?.full ?? !!plan);
      btn.setAttribute('aria-pressed', String(selected));
    }
    host.querySelector('.rbot-editor').hidden = !editor;
    host.querySelector('.rbot-main').hidden = !!editor;
    host.querySelector('.rbot-top').hidden = !!plan;
    const active = host.querySelector('.rbot-active');
    active.hidden = !plan;
    if (plan) {
      const name = projects?.find(p => p.id === plan.projectId)?.name || plan.projectId;
      const project = active.querySelector('strong');
      project.title = project.textContent = name;
      active.querySelector('span').textContent = scopeLabel(plan.includePool);
    }
    editor?.refresh();
  }
  function syncActivity(state, usable, pluginReady) {
    const activity = B.activity(mode);
    const {enabled, agentId} = state[mode], tasks = B.tasksNow();
    const issue = !B.ready() ? '等待连接' : loadError || (runtimes && !usable ? '请选择支持当前权限的可用底座' :
      plugins && !pluginReady ? '所选插件不可用，请重新选择' : '');
    const message = activity.reason || issue || (enabled ? status(mode, tasks, state.jobs, agentId, state.plan) : '');
    const footer = host.querySelector('.rbot-feedback'), hint = footer.querySelector('[role=status]');
    const phase = issue && activity.state === 'running' ? 'attention' : activity.state;
    footer.dataset.state = phase;
    footer.querySelector('strong').textContent = activityLabel[phase];
    hint.hidden = !message;
    if (hint.textContent !== message) hint.textContent = message;
    const time = footer.querySelector('time'), next = new Date(activity.retryAt);
    time.parentElement.hidden = phase !== 'waiting' || !Number.isFinite(next.getTime());
    if (!time.parentElement.hidden) {
      time.dateTime = next.toISOString();
      time.textContent = next.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
    }
    const task = activity.taskId && tasks.find(t => t.id === activity.taskId && (!state.plan || t.projectId === state.plan.projectId));
    const details = footer.querySelector('[data-rbot-details]');
    details.hidden = !task;
    details.dataset.taskId = task?.id || '';
    details.querySelector('[data-user-content]').textContent = details.title = task ? R.content(task).title : '';
    footer.querySelector('.rbot-recheck').hidden = mode !== 'execute' || !usable || !pluginReady || !B.delayedClaims(state).length;
  }
  function sync() {
    const state = B.read();
    const node = document.querySelector('[data-rq-bot="automation"]');
    if (node) {
      node.classList.toggle('is-active', modes.some(name => state[name].enabled));
      node.title = modes.map(name => title(name) + ' · ' +
        (state[name].enabled ? agentName(state[name].agentId) : '已关闭')).join('\n');
      node.setAttribute('aria-description', node.title);
    }
    if (!host) return;
    if (origin !== node) { close(); return; }
    syncPlan(state);
    for (const tab of host.querySelectorAll('[data-rbot-mode]')) {
      const name = tab.dataset.rbotMode;
      tab.classList.toggle('is-active', state[name].enabled);
      tab.setAttribute('aria-description', state[name].enabled ? '已开启' : '已关闭');
    }
    const {enabled, agentId, accessMode, pluginId} = state[mode];
    const choices = runtimes?.filter(row => B.available(row.id, row.availability, accessMode));
    const usable = choices?.some(row => row.id === agentId);
    const pluginReady = !pluginId || plugins?.some(row => row.id === pluginId);
    toggle.setAttribute('aria-checked', String(enabled));
    toggle.disabled = !!state.plan || !enabled && (!B.ready() || !usable || !pluginReady);
    access.setAttribute('aria-checked', String(accessMode === 'full'));
    syncActivity(state, usable, pluginReady);
    host.querySelector('.rbot-note').hidden = mode !== 'execute' || !pluginId;
    if (select.dataset.agent !== agentId || select.dataset.access !== accessMode) {
      select.dataset.agent = agentId;
      select.dataset.access = accessMode;
      const options = (choices || []).map(({id, displayName}) => {
        const name = displayName || agentName(id), option = new Option(name, id);
        option.dataset.fwdRuntime = JSON.stringify({name, brand:id, remote:false, device:'本机'});
        return option;
      });
      if (!usable) {
        const missing = new Option(!choices ? '正在检测…' : agentName(agentId), agentId);
        missing.disabled = true; missing.hidden = true; options.unshift(missing);
      }
      select.replaceChildren(...options); select.value = agentId;
      select.disabled = !choices?.length;
      global.ForwardSelect?.enhance(select);
    }
    if (plugin.dataset.selected !== pluginId) {
      plugin.dataset.selected = pluginId;
      const items = (plugins || []).map(({id,name}) => {
        const option = new Option(name, id);
        option.setAttribute('data-user-content', '');
        option.title = name;
        return option;
      });
      items.unshift(new Option('不使用插件', ''));
      if (!pluginReady) {
        const missing = new Option(plugins ? '插件不可用' : '加载中…', pluginId);
        missing.disabled = true; missing.hidden = true; items.push(missing);
      }
      plugin.replaceChildren(...items); plugin.value = pluginId;
      plugin.disabled = !pluginId && !plugins?.length;
      plugin.title = plugin.disabled ? (!plugins ? '加载中…' : pluginError || '暂无可用插件') : '';
      global.ForwardSelect?.enhance(plugin);
    }
    position();
  }
  async function loadChoices(panel) {
    try {
      const reply = await global.soduWorkAPI?.conversationSession?.runtimes();
      if (panel !== host) return;
      if (!reply?.ok || !Array.isArray(reply.availableRuntimes)) throw Error();
      runtimes = reply.availableRuntimes;
    } catch (_) {
      if (panel !== host) return;
      runtimes = []; loadError = '底座检测失败，请重新打开';
    }
    delete select.dataset.agent; sync();
  }
  async function loadPlugins(panel) {
    try {
      const rows = await B.plugins();
      if (panel !== host) return;
      plugins = rows;
    } catch (_) {
      if (panel !== host) return;
      plugins = []; pluginError = '插件加载失败';
    }
    delete plugin.dataset.selected; sync();
  }
  function showMode(name) {
    mode = name;
    for (const tab of host.querySelectorAll('[data-rbot-mode]')) {
      const selected = tab.dataset.rbotMode === mode;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-selected', String(selected));
      if (selected) host.querySelector('[role=tabpanel]').setAttribute('aria-labelledby', tab.id);
    }
    host.querySelector('#rbotLabel').textContent = mode === 'review' ? '自动验收分配给我的成果' : '认领后自动执行';
    toggle.title = mode === 'review' ? '验收分配给我的当前及后续成果' : '处理我在本机已认领、尚未开始的需求';
    host.querySelector('#rbotAgentLabel').textContent = label(mode);
    select.setAttribute('aria-label', label(mode));
    sync();
  }
  function open(anchor) {
    if (host) { close(); return; }
    origin = anchor; runtimes = plugins = projects = null; loadError = pluginError = projectError = '';
    projectsRequested = false;
    host = document.createElement('section');
    host.className = 'rq-bot-pop'; host.setAttribute('popover','auto'); host.setAttribute('role','dialog');
    host.setAttribute('aria-label', '研发自动化');
    host.innerHTML = '<div class="rbot-plan" role="group" aria-label="自动化模式"><strong>运行模式</strong>' +
      '<button class="sw-btn" type="button" data-rbot-plan="semi">半自动</button>' +
      '<button class="sw-btn" type="button" data-rbot-plan="full">全自动</button></div>' +
      '<div class="rbot-editor" hidden></div><div class="rbot-main">' +
      '<div class="rbot-active" hidden><strong data-user-content></strong><span></span>' +
      '<button class="sw-btn" type="button" data-rbot-edit>编辑范围</button></div>' +
      '<div class="rbot-tabs" role="tablist" aria-label="研发自动化">' +
      modes.map(name => '<button type="button" class="sw-btn" role="tab" data-rbot-mode="' + name +
        '" id="rbot-' + name + '" aria-controls="rbotSettings">' + title(name) + '</button>').join('') +
      '</div><div id="rbotSettings" role="tabpanel"><div class="rbot-top"><strong id="rbotLabel"></strong>' +
      '<button type="button" role="switch" aria-labelledby="rbotLabel" aria-checked="false"></button></div>' +
      '<div class="rbot-fields"><div class="rbot-picker"><span id="rbotAgentLabel"></span>' +
      '<select data-forward-select="runtime" data-search-placeholder="搜索底座"></select></div>' +
      '<div class="rbot-picker"><span>插件<small>可选</small></span><select aria-label="插件" data-search-placeholder="搜索插件"></select></div>' +
      '<div class="rbot-note" hidden>对话插件仅用于本地任务，仓库 Issue 使用项目流程</div>' +
      '<div class="rbot-access"><span id="rbotAccessLabel">完全访问</span>' +
      '<button type="button" role="switch" aria-labelledby="rbotAccessLabel" aria-checked="false" ' +
      'title="允许读写文件和执行命令，关闭后使用标准权限"></button></div></div>' +
      '<div class="rbot-feedback"><div class="rbot-state"><strong></strong><span hidden>下次尝试 <time></time></span>' +
      '<button type="button" class="sw-btn rbot-recheck" hidden>立即重试</button></div>' +
      '<div role="status" hidden></div><button type="button" class="sw-btn" data-rbot-details hidden>' +
      '<span data-user-content></span><span>查看需求</span></button></div></div></div>';
    document.body.append(host);
    for (const btn of host.querySelectorAll('[data-rbot-plan]')) {
      btn.onclick = () => { if (btn.getAttribute('aria-pressed') !== 'true') editPlan(btn.dataset.rbotPlan === 'full'); };
    }
    host.querySelector('[data-rbot-edit]').onclick = () => editPlan(true);
    host.querySelector('.rbot-recheck').onclick = () => { B.retryIdle(); sync(); };
    host.querySelector('[data-rbot-details]').onclick = event => {
      const id = event.currentTarget.dataset.taskId;
      if (!id || B.activity(mode).taskId !== id) { sync(); return; }
      close(); origin.focus({preventScroll:true});
      void global.RequirementsDetail.open(id);
    };
    [select, plugin] = host.querySelectorAll('select');
    [toggle, access] = host.querySelectorAll('[role=switch]');
    const tabs = [...host.querySelectorAll('[data-rbot-mode]')];
    for (const tab of tabs) {
      tab.onclick = () => showMode(tab.dataset.rbotMode);
      tab.onkeydown = event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find(t => t !== tab);
        showMode(next.dataset.rbotMode);
        next.focus();
      };
    }
    const save = change => {
      if (!B.configure(mode, {...B.read()[mode], ...change})) {
        delete select.dataset.agent; delete plugin.dataset.selected;
        sync(); global.petSay?.('设置未保存，请检查连接');
      }
    };
    toggle.onclick = () => save({enabled: toggle.getAttribute('aria-checked') !== 'true'});
    access.onclick = () => save({accessMode:access.getAttribute('aria-checked') === 'true' ? 'standard' : 'full'});
    select.onchange = () => save({agentId:select.value});
    plugin.onchange = () => save({pluginId:plugin.value});
    host.addEventListener('toggle', event => { if (event.target === host && event.newState === 'closed') close(); });
    host.showPopover({source:anchor});
    anchor.setAttribute('aria-expanded','true');
    showMode('execute'); tabs[0].focus({preventScroll:true});
    // An idle connection may not emit a task event when progress goes stale.
    statusTimer = global.setInterval(sync, 30000);
    void loadChoices(host); void loadPlugins(host);
  }
  global.addEventListener('resize', position);
  for (const event of ['soduwork-task-source', 'soduwork-work-task-change', 'soduwork-approvals-changed']) {
    global.addEventListener(event, () => { if (host) sync(); });
  }
  global.RequirementBotPanel = { open, close, button, sync, status, cardAction, act };
})(window);
