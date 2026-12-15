/* Both controls share a single keyboard-accessible popover. */
(function (global) {
  'use strict';
  const B = global.RequirementBots, V = global.RequirementsView, R = global.Requirements;
  const title = mode => mode === 'review' ? '自动验收' : '自动处理';
  const avatar = mode => '<span aria-hidden="true" class="rbot rbot-' + mode + '">' +
    '<i class="rbot-body"></i><i class="rbot-head"><i class="rbot-ears"></i><i class="rbot-screen"><i></i></i></i></span>';
  const button = mode => '<button type="button" class="rq-bot-button" data-rq-bot="' + mode +
    '" aria-label="' + title(mode) + '" title="' + title(mode) + '" aria-expanded="false" aria-haspopup="dialog">' +
    avatar(mode) + '</button>';
  let host, origin, mode, list, area, toggle;
  const idOf = t => String(t.projectId || '');
  function projects() {
    const options = new Map(global.RequirementsBoard?.context().projects);
    for (const t of B.tasksNow()) if (t.projectId && !options.has(idOf(t))) options.set(idOf(t), V.project(t, {}));
    options.set('', '未关联项目');
    return options;
  }
  function close() {
    if (!host) return;
    const previous = host; host = null;
    origin?.setAttribute('aria-expanded', 'false');
    if (previous.matches(':popover-open')) previous.hidePopover();
    previous.remove();
  }
  function position() {
    if (!host || !origin?.isConnected) return;
    const a = origin.getBoundingClientRect(), b = host.getBoundingClientRect();
    host.style.left = Math.max(8, Math.min(innerWidth - b.width - 8, a.right - b.width + 4)) + 'px';
    host.style.top = Math.max(8, Math.min(innerHeight - b.height - 8, a.bottom + 7)) + 'px';
  }
  function optionLabel(t) {
    if (mode === 'review') return t.issueDeliveryAwaitingMerge ? '合并需人工确认' : '按完成标准逐项核验';
    if (B.route(t) === 'issue') return t.repositoryIssue ? '项目工作流 · ' +
      (t.repositoryIssue.provider === 'gitlab' ? 'GitLab MR' : 'GitHub PR') : '需手动安排工程流程';
    return B.route(t) === 'artifact' ? '未绑定仓库 · 仅限非代码成果' : '本机 Pi · 提交成果验收';
  }
  function renderList(state) {
    const review = mode === 'review';
    const tasks = B.tasksNow().filter(t => idOf(t) === area.value &&
      (review ? R.stage(t) === 'reviewing' && (t.canReview || t.issueDeliveryAwaitingMerge)
        : R.stage(t) === 'ready' && t.ownerClientId && t.ownerClientId === global.SoduWorkAPI?.clientId));
    const jobs = new Map(state.jobs.map(item => [item.key, item]));
    const rows = tasks.map(t => {
      const eligible = B.eligible(mode, t, true);
      const key = B.keyFor(mode, t), item = jobs.get(key);
      const status = item?.status;
      const action = status === 'waiting' ? '取消排队' : status === 'starting' ? '核对进度' :
        status === 'started' ? '查看进度' : !eligible ? '查看详情' : status === 'blocked' ? '重试' :
        review ? '验收' : B.route(t) === 'artifact' ? '仅交成果' : '处理';
      const detail = status === 'blocked' ? B.reason(key) || '未确认启动，请检查需求记录' :
        status === 'starting' ? '已请求启动，请查看执行记录' : status === 'started' ? '已发起' + title(mode) : optionLabel(t);
      const command = status === 'waiting' ? 'cancel' : !eligible || ['started','starting'].includes(status) ? 'view' : 'run';
      return '<div class="rbot-row"><div><b data-user-content title="' + V.esc(R.content(t).title) + '">' +
        V.esc(R.content(t).title) + '</b><small' + (status === 'blocked' ? ' class="is-blocked"' : '') + '>' + V.esc(detail) +
        '</small></div><button type="button" data-bot-action="' + command + '" data-key="' + V.esc(key) +
        '" data-id="' + V.esc(t.id) + '"' + (!B.ready() && command === 'run' ? ' disabled' : '') + '>' + action + '</button></div>';
    });
    const label = (review ? '待验收' : '本机待开始') + ' · ' + tasks.length;
    host.querySelector('.rbot-count').textContent = label;
    const html = rows.join('') || '<p class="rbot-empty">' + (review ? '暂无待验收的成果' : '暂无待处理的需求') + '</p>';
    if (list.innerHTML !== html) {
      const focus = list.contains(document.activeElement) && document.activeElement.dataset.id;
      list.innerHTML = html;
      if (focus) [...list.querySelectorAll('button')].find(b => b.dataset.id === focus)?.focus({preventScroll:true});
    }
  }
  function sync() {
    const state = B.read();
    for (const node of document.querySelectorAll('[data-rq-bot]')) {
      const name = node.dataset.rqBot;
      const enabled = typeof state[name] === 'string';
      node.classList.toggle('is-active', enabled);
      node.title = title(name) + (enabled ? ' · 已开启' : ' · 已关闭');
      if (!node.getClientRects().length || name !== mode || !host) continue;
      origin = node; node.setAttribute('aria-expanded', 'true');
    }
    if (!host) return;
    const selected = area.value, enabled = state[mode] === selected;
    toggle.setAttribute('aria-checked', String(enabled));
    toggle.disabled = !enabled && !B.ready();
    const status = host.querySelector('.rbot-status');
    status.textContent = !B.ready() ? '等待连接' : enabled ? '本机已开启' : state[mode] != null ?
      '当前开启 · ' + (projects().get(state[mode]) || '其他项目') : '已关闭';
    area.disabled = state[mode] != null;
    renderList(state); position();
  }
  function open(anchor) {
    const requested = anchor.dataset.rqBot;
    if (host && mode === requested) { close(); return; }
    close(); mode = requested; origin = anchor;
    const review = mode === 'review', state = B.read(), options = projects();
    if (state[mode] != null && !options.has(state[mode])) options.set(state[mode], '原项目不可用');
    const preferred = B.tasksNow().find(t => B.eligible(mode, t, true));
    const selected = state[mode] ?? (preferred ? idOf(preferred) : options.keys().next().value);
    host = document.createElement('section');
    host.className = 'rq-bot-pop'; host.setAttribute('popover','auto'); host.setAttribute('role','dialog');
    host.setAttribute('aria-label',title(mode));
    host.innerHTML = '<div class="rbot-top">' + avatar(mode) + '<strong>' + title(mode) + '</strong>' +
      '<small class="rbot-status"></small><button type="button" data-close aria-label="关闭">' +
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m3 3 10 10M3 13 13 3"/></svg></button></div>' +
      '<div class="rbot-settings"><label><span>项目</span><select aria-label="项目范围">' + V.options([...options], selected) +
      '</select></label><div><span id="rbotLabel">' + (review ? '自动验收分配给我的成果' : '认领后自动处理') +
      '</span><button type="button" role="switch" aria-labelledby="rbotLabel" aria-checked="false"></button></div>' +
      '<p>' + (review ? '含当前待验收版本。逐项核验后提交结论，合并仍需人工确认。' :
        '仅限本机新认领。仓库 Issue 提交 PR / MR，普通需求由 Pi 交付成果。') + '</p></div>' +
      '<h4 class="rbot-count"></h4><div class="rbot-list"></div><div class="rbot-feedback" role="status" hidden></div>';
    document.body.append(host);
    area = host.querySelector('select'); toggle = host.querySelector('[role=switch]'); list = host.querySelector('.rbot-list');
    const feedback = host.querySelector('.rbot-feedback');
    const say = message => { feedback.hidden = !message; feedback.textContent = message; position(); };
    area.onchange = () => { say(''); sync(); };
    toggle.onclick = () => {
      const on = toggle.getAttribute('aria-checked') === 'true';
      const saved = B.configure(mode, on ? null : area.value);
      say(!saved ? '设置未保存，请检查连接' : on ? '已关闭，已启动的任务不受影响' : '');
    };
    host.addEventListener('click', event => {
      const b = event.target.closest('button');
      if (!b) return;
      if (b.hasAttribute('data-close')) { close(); anchor.focus(); return; }
      const {botAction: action,id,key} = b.dataset;
      if (action === 'view') { close(); global.RequirementsDetail?.open(id); return; }
      if (action === 'cancel') { B.cancel(key); return; }
      if (action !== 'run') return;
      const t = B.tasksNow().find(t => String(t.id) === id);
      const ok = t && key === B.keyFor(mode,t) && B.enqueue(t,true,mode);
      say(ok ? '' : '需求状态已变化，请刷新后再试');
    });
    host.addEventListener('toggle', event => { if (event.target === host && event.newState === 'closed') close(); });
    host.showPopover({source:anchor}); sync();
    (area.disabled ? toggle : area).focus({preventScroll:true});
  }
  global.addEventListener('resize', position);
  global.addEventListener('soduwork-task-source', () => { if (host) sync(); });
  global.RequirementBotPanel = { open, close, button, sync };
})(window);
