/*
 * Conversation header owns title, workspace, and canvas visibility. ChatWorkbench remains
 * responsible for file/web previews and output state.
 */
(function (global) {
  'use strict';

  const ICONS = {
    request: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="3.5" width="15" height="17" rx="3"/><path d="m8 9 1.5 1.5L12 8m-4 7 1.5 1.5L12 14m2-4h2m-2 6h2"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
    summary: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7H12m4 0h4.5M3.5 12H7m4 0h9.5M3.5 17H13m4 0h3.5"/><circle cx="14" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="17" r="2"/></svg>',
    pane: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4" width="17" height="16" rx="3"/><path d="M13.5 4v16"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>',
  };

  let root = null;
  let getContext = null;
  let title = '新对话';
  let workspace = { name: '准备工作区', dir: '' };
  let sessionId = '';
  let pendingHistory = null;
  let workbench = { open: false, maximized: false, count: 0, has: false, summary: {} };
  let summaryOpen = false;
  /* Initially show twelve files; expand within the panel to match the total badge. */
  let summaryExpanded = false;
  const SUMMARY_FILE_LIMIT = 12;
  const READ_PAGE_SIZE = 40;
  let readLimit = READ_PAGE_SIZE;
  let renameDialog = null;
  let unbindDocument = null;

  const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '新对话';
  const esc = (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function header() {
    const appChat = global.__deskPanel === 'chatbar';
    return '<header class="nchat-head">' +
      '<div class="nchat-head-title">' + (appChat ? '<button type="button" class="nchat-head-icon" data-app-chat-history title="历史对话" aria-label="历史对话" aria-haspopup="dialog" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>' : '') + '<span>' +
        (appChat ? '<button type="button" class="nchat-app-title" data-app-chat-history-title title="历史对话" aria-haspopup="dialog" aria-expanded="false">' : '') +
        '<b id="nchatTitle">新对话</b>' + (appChat ? '</button>' : '') + '</span>' +
        (appChat ? '' : '<div class="nchat-runtimes" role="img" data-user-attributes="title aria-label" hidden></div>') + '</div>' +
      '<div class="nchat-head-actions">' +
        '<button type="button" class="nchat-head-icon" data-chat-open-location aria-label="打开位置" title="打开当前工作位置">' +
          ICONS.folder + '</button>' +
        '<button type="button" class="nchat-head-icon" data-chat-summary aria-expanded="false" aria-controls="nchatSummary" aria-describedby="nchatResultCount" aria-label="切换成果摘要面板" title="切换成果摘要面板">' +
          ICONS.summary + '<i class="ui-count-badge" id="nchatResultCount" data-chat-result-count></i></button>' +
        '<button type="button" class="nchat-head-icon" data-chat-pane aria-pressed="false" title="显示成果承载区">' +
          ICONS.pane + '</button>' +
        (appChat ? '<button type="button" class="nchat-head-icon" data-app-chat-new title="新建对话" aria-label="新建对话"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>' : '') +
        '<section class="nchat-summary" id="nchatSummary" data-chat-summary-pop aria-label="本次工作" hidden>' +
          '<header><b>本次工作</b><span data-chat-summary-count></span>' +
            '<button type="button" class="nchat-summary-close" data-chat-summary-close aria-label="关闭成果摘要" title="关闭成果摘要">' + ICONS.close + '</button></header>' +
          '<div data-chat-summary-body></div>' +
          '<details class="nchat-read-log" data-chat-read-log><summary>文件读取记录</summary>' +
            '<label>按路径筛选<input type="search" data-chat-read-filter></label>' +
            '<p data-chat-read-location><span>会话工作目录</span> <code data-chat-read-cwd data-user-content></code></p><ol reversed data-chat-read-results></ol>' +
            '<p data-chat-read-empty role="status">当前记录中没有匹配的读取，文件状态尚待核验。</p>' +
            '<button type="button" class="nchat-summary-more" data-chat-read-more hidden>显示更多记录</button></details></section>' +
      '</div></header>';
  }

  function summaryHtml() {
    const data = workbench.summary || {};
    const live = data.services || [];
    const files = data.files || [];
    const changes = data.changes || [];
    let html = live.map((item) => '<button type="button" data-wb-service="' + esc(item.id) +
      "\"><span class=\"nchat-summary-live\"></span><b" + (item.title ? ' data-user-content' : '') + '>' + esc(item.title || '本地预览') +
      '</b><small>' + esc(item.url || item.state || '') + '</small></button>').join('');
    const shown = summaryExpanded ? files : files.slice(0, SUMMARY_FILE_LIMIT);
    html += shown.map((item) => '<button type="button" ' +
      (item.workspace ? 'data-wb-file' : 'data-chat-open-file') + '="' + esc(item.path) +
      "\"><span class=\"nchat-summary-file\">文</span><b" + (item.name ? ' data-user-content' : '') + '>' + esc(item.name || '成果文件') +
      '</b><small>' + esc(item.size || '') + '</small></button>').join('');
    const total = Number(workbench.count) || (files.length + live.length);
    if (summaryExpanded && files.length > SUMMARY_FILE_LIMIT) {
      html += '<button type="button" class="nchat-summary-more" data-chat-summary-expand>收起</button>';
    } else if (!summaryExpanded && total > live.length + shown.length) {
      html += '<button type="button" class="nchat-summary-more" data-chat-summary-expand>查看全部 ' + total + ' 项</button>';
    }
    if (!html && changes.length) html = '<button type="button" data-wb-tool="' + esc(changes[changes.length - 1].id) +
      '"><span class="nchat-summary-file">改</span><b>本轮修改</b><small>' + changes.length + ' 处</small></button>';
    return html || '<div class="nchat-summary-empty">成果、运行页面和变更会集中显示在这里。</div>';
  }

  function paintReadLog(panel, snapshot) {
    if (!summaryOpen || !panel?.open) return;
    const query = panel.querySelector('[data-chat-read-filter]').value.trim().replace(/\\/g, '/');
    const list = panel.querySelector('[data-chat-read-results]');
    const rows = [];
    let matched = 0;
    const tools = snapshot?.tools || [];
    for (let i = tools.length - 1; i >= 0; i--) {
      const tool = tools[i];
      if (global.ChatTools?.kind(tool) !== 'read') continue;
      const path = global.ChatTools.filePath(tool.args);
      if (!path || !path.replace(/\\/g, '/').includes(query)) continue;
      matched++;
      if (matched > readLimit) break;
      let status = '读取状态待核验';
      if (tool.state === 'cancelled') status = '已取消';
      else if (tool.isError || ['failed', 'error'].includes(tool.state)) status = '读取失败';
      else if (tool.state === 'done') status = '读取成功';
      else if (tool.state === 'running') status = '正在读取';
      const text = global.SoduWorkI18n?.html(status, status) || esc(status);
      const errorCode = status === '读取失败' && typeof tool.result === 'string'
        ? /\b(ENOENT|EACCES|EPERM|ENOTDIR|EISDIR|EIO|ELOOP)\b/.exec(tool.result)?.[1] : '';
      rows.push('<li><code data-user-content>' + esc(path) + '</code><span>' + text + '</span>' +
        (errorCode ? ' <code data-user-content>' + errorCode + '</code>' : '') +
        (tool.id ? ' <small data-user-content>' + esc(tool.id) + '</small>' : '') + '</li>');
    }
    const html = rows.join('');
    if (list.innerHTML !== html) list.innerHTML = html;
    panel.querySelector('[data-chat-read-empty]').hidden = matched > 0;
    panel.querySelector('[data-chat-read-more]').hidden = matched <= readLimit;
    const cwd = panel.querySelector('[data-chat-read-cwd]');
    if (cwd.textContent !== workspace.dir) cwd.textContent = workspace.dir;
    cwd.parentElement.hidden = !workspace.dir;
  }

  function resetReadLog() {
    readLimit = READ_PAGE_SIZE;
    const panel = root?.querySelector('[data-chat-read-log]');
    if (!panel) return;
    panel.open = false;
    panel.querySelector('[data-chat-read-filter]').value = '';
    panel.querySelector('[data-chat-read-results]').replaceChildren();
    panel.querySelector('[data-chat-read-cwd]').textContent = '';
  }

  function mountSummary() {
    const panel = root?.querySelector('[data-chat-summary-pop]');
    // Keep the summary outside the scrollport; wide columns reserve its space in CSS.
    if (panel && panel.parentElement !== root) root.append(panel);
  }

  function closeSummary(restoreFocus = false) {
    summaryOpen = false;
    paint();
    if (restoreFocus) root?.querySelector('[data-chat-summary]')?.focus({ preventScroll: true });
  }

  async function openLocation() {
    const panel = root;
    const { ref, sessionId: targetId, viewEpoch } = getContext?.() || {};
    const api = global.soduWorkAPI?.conversationSession || global.soduWorkAPI?.piSession;
    let reason = targetId && !ref ? '会话工作目录尚未就绪，请稍后重试' : '打开文件位置失败';
    try {
      let result;
      if (ref) result = await api?.openSessionWorkdir?.(ref);
      else if (!targetId) result = await api?.openWorkdir?.();
      if (result?.ok) return;
      if (result?.reason) reason = result.reason;
    } catch {
      // A disconnected bridge cannot provide a user-facing reason.
    }
    const current = getContext?.() || {};
    if (root === panel && current.ref === ref && current.sessionId === targetId && current.viewEpoch === viewEpoch) {
      global.petSay?.(global.SoduWorkI18n?.translateText?.(reason) || reason);
    }
  }

  function runtimeMark(id) {
    const mark = global.AgentBrand?.element?.(id, { document });
    if (mark) {
      // The stack has one tooltip with all names, including covered marks.
      mark.removeAttribute('title');
      return mark;
    }
    const fallback = document.createElement('span');
    fallback.className = 'agent-brand';
    fallback.dataset.agentBrand = id;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    path.setAttribute('d', 'm12 3 8 4v10l-8 4-8-4V7zM4 7l8 4 8-4M12 11v10');
    svg.append(path);
    fallback.append(svg);
    return fallback;
  }

  function refreshRuntimes() {
    const stack = root?.querySelector('.nchat-runtimes');
    if (!stack) return;
    const { ids = [], label = '' } = global.WorkspaceShell?.chatRuntimes?.() || {};
    const key = ids.join(',');
    if (stack.dataset.runtimes !== key) {
      stack.dataset.runtimes = key;
      stack.style.setProperty('--runtime-steps', String(Math.max(1, ids.length - 1)));
      stack.replaceChildren(...ids.map(runtimeMark));
      stack.hidden = !ids.length;
    }
    if (stack.title !== label) {
      stack.title = label;
      stack.setAttribute('aria-label', label);
    }
  }

  function paint() {
    if (!root) return;
    root.classList.toggle('nchat-summary-open', summaryOpen);
    const context = typeof getContext === 'function' ? getContext() : null;
    global.ChatCloudHandoff?.sync(root, context?.snapshot, context);
    const titleNode = root.querySelector('#nchatTitle');
    const location = root.querySelector('[data-chat-open-location]');
    const summary = root.querySelector('[data-chat-summary]');
    const pane = root.querySelector('[data-chat-pane]');
    const pop = root.querySelector('[data-chat-summary-pop]');
    if (titleNode) { titleNode.toggleAttribute('data-user-content', !!sessionId || !!pendingHistory || title !== '新对话'); if (titleNode.textContent !== title) titleNode.textContent = title; if (titleNode.title !== title) titleNode.title = title; }
    if (location) location.title = workspace.dir ? ('打开 ' + workspace.dir) : '打开当前工作位置';
    if (summary) {
      summary.classList.toggle('active', summaryOpen);
      summary.setAttribute('aria-expanded', String(summaryOpen));
      const count = summary.querySelector('[data-chat-result-count]');
      if (count) {
        const next = workbench.count > 99 ? '99+' : String(workbench.count || '');
        if (count.textContent !== next) count.textContent = next;
      }
    }
    if (pane) {
      pane.hidden = !workbench.has && !workbench.canOpenFiles;
      pane.classList.toggle('active', workbench.open);
      pane.setAttribute('aria-pressed', String(workbench.open));
      pane.title = workbench.open ? '隐藏运行预览' : '显示运行预览';
    }
    if (pop) {
      pop.hidden = !summaryOpen;
      paintReadLog(pop.querySelector('[data-chat-read-log]'), context?.snapshot);
      const count = pop.querySelector('[data-chat-summary-count]');
      const body = pop.querySelector('[data-chat-summary-body]');
      if (count) { const next = workbench.count ? workbench.count + ' 项' : ''; if (count.textContent !== next) count.textContent = next; }
      if (body) { const html = summaryHtml(); if (body.innerHTML !== html) body.innerHTML = html; }
    }
  }

  function bind(nextRoot, context) {
    root = nextRoot;
    getContext = context;
    refreshRuntimes();
    global.SoduWorkAppConversations?.bind(root);
    mountSummary();
    if (!root || root.dataset.chatChromeBound) { paint(); return; }
    root.dataset.chatChromeBound = '1';
    const readPanel = root.querySelector('[data-chat-read-log]');
    if (readPanel) {
      const refresh = () => paintReadLog(readPanel, getContext?.()?.snapshot);
      readPanel.addEventListener('toggle', refresh);
      readPanel.querySelector('[data-chat-read-filter]').addEventListener('input', () => {
        readLimit = READ_PAGE_SIZE;
        refresh();
      });
      readPanel.querySelector('[data-chat-read-more]').addEventListener('click', () => {
        readLimit += READ_PAGE_SIZE;
        refresh();
      });
    }
    if (unbindDocument) unbindDocument();
    const outside = event => {
      if (summaryOpen && !event.target.closest('[data-chat-summary-pop],[data-chat-summary]')) closeSummary();
    };
    const keyboard = event => {
      if (!root || !root.isConnected || renameDialog) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (sessionId && (event.ctrlKey || event.metaKey) && event.altKey && event.key.toLowerCase() === 'r') {
        event.preventDefault(); openRename();
      } else if (summaryOpen && event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); closeSummary(true);
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', keyboard);
    unbindDocument = () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', keyboard); };
    root.addEventListener('click', (event) => {
      const hit = event.target.closest('[data-chat-execution],[data-chat-open-location],[data-chat-summary],[data-chat-summary-close],[data-chat-pane],[data-chat-summary-expand],' +
        '[data-chat-open-file],[data-wb-file],[data-wb-service],[data-wb-tool]');
      if (!hit) return;
      if (hit.hasAttribute('data-chat-execution')) {
        void global.ChatCloudHandoff?.select(hit.dataset.chatExecution, getContext?.()); return;
      }
      if (hit.hasAttribute('data-chat-open-location')) {
        if (nextRoot === root) void openLocation();
        return;
      }
      if (hit.hasAttribute('data-chat-summary')) {
        summaryOpen = !summaryOpen;
        paint();
        return;
      }
      if (hit.hasAttribute('data-chat-summary-close')) { closeSummary(true); return; }
      if (hit.hasAttribute('data-chat-summary-expand')) {
        summaryExpanded = !summaryExpanded;
        paint();
        return;
      }
      if (hit.hasAttribute('data-chat-open-file')) {
        summaryOpen = false;
        if (global.ChatWorkbench && typeof ChatWorkbench.openOutput === 'function') {
          ChatWorkbench.openOutput(hit.dataset.chatOpenFile);
        }
        paint();
        return;
      }
      if (hit.hasAttribute('data-wb-file') || hit.hasAttribute('data-wb-service') || hit.hasAttribute('data-wb-tool')) {
        summaryOpen = false;
        global.setTimeout(paint, 0);
        return;
      }
      if (!global.ChatWorkbench) return;
      if (hit.hasAttribute('data-chat-pane')) ChatWorkbench.toggle();
    });
    paint();
  }

  function openRename(id = sessionId, value = title, restoreTarget = document.activeElement) {
    if (global.__deskPanel === 'chatbar') return;
    if (!id || !root) return;
    if (renameDialog) renameDialog.dismiss(false);
    const targetId = String(id), original = String(value || '');
    const dialog = document.createElement('dialog');
    dialog.className = 'nchat-rename-dialog';
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'nchatRenameTitle');
    dialog.setAttribute('aria-describedby', 'nchatRenameHint');
    dialog.innerHTML = '<form class="nchat-rename-form" novalidate>' +
      '<header><div><h2 id="nchatRenameTitle">重命名对话</h2><p id="nchatRenameHint">保持简短，方便下次找到。</p></div>' +
        '<button type="button" class="nchat-rename-close" data-rename-cancel aria-label="关闭改名">' + ICONS.close + '</button></header>' +
      '<input class="nchat-rename-input" type="text" aria-label="会话名称" aria-describedby="nchatRenameError" autocomplete="off">' +
      '<p class="nchat-rename-error" id="nchatRenameError" role="alert" hidden></p>' +
      '<footer><button type="button" data-rename-cancel>取消</button><button type="submit" class="nchat-rename-save">保存</button></footer></form>';
    const form = dialog.querySelector('form'), input = dialog.querySelector('input');
    const save = dialog.querySelector('[type="submit"]'), error = dialog.querySelector('[role="alert"]');
    input.value = original;
    let busy = false;
    dialog.dismiss = (restoreFocus = true) => {
      if (dialog.open) dialog.close();
      dialog.remove();
      if (renameDialog === dialog) renameDialog = null;
      if (restoreFocus && restoreTarget?.isConnected && restoreTarget.getClientRects?.().length) {
        restoreTarget.focus({ preventScroll: true });
      }
    };
    dialog.querySelectorAll('[data-rename-cancel]').forEach(button => button.addEventListener('click', () => dialog.dismiss()));
    dialog.addEventListener('cancel', event => { event.preventDefault(); dialog.dismiss(); });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.dismiss();
    });
    form.addEventListener('keydown', event => {
      if ((event.isComposing || event.keyCode === 229) && event.key === 'Enter') event.preventDefault();
    });
    input.addEventListener('input', () => { error.hidden = true; input.removeAttribute('aria-invalid'); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const name = input.value.replace(/\s+/g, ' ').trim();
      const fail = message => {
        if (!dialog.isConnected) { global.petSay?.(message); return; }
        error.textContent = message; error.hidden = false; input.setAttribute('aria-invalid', 'true'); input.focus();
      };
      if (!name || Array.from(name).length > 120) { fail(name ? '最多 120 个字符' : '请输入会话名称'); return; }
      if (name === original) { dialog.dismiss(); return; }
      busy = true; save.disabled = true; input.readOnly = true; form.setAttribute('aria-busy', 'true'); save.textContent = '保存中…';
      try {
        if (typeof global.WorkspaceShell?.renameChat !== 'function') throw Error('改名暂不可用，请重新打开会话');
        await global.WorkspaceShell.renameChat(targetId, name);
        if (dialog.isConnected) dialog.dismiss();
      } catch (problem) { fail(problem.message || '改名未保存，请重试'); }
      finally { busy = false; save.disabled = false; input.readOnly = false; form.removeAttribute('aria-busy'); save.textContent = '保存'; }
    });
    renameDialog = dialog; document.body.append(dialog); dialog.showModal(); input.focus(); input.select();
  }

  function begin(text) {
    if (title === '新对话') title = compact(text);
    if (!sessionId && !pendingHistory && global.WorkspaceShell && typeof WorkspaceShell.upsertChat === 'function') {
      pendingHistory = { localId: 'draft-' + Date.now().toString(36), title, at: Date.now(), pending: true };
      WorkspaceShell.upsertChat(pendingHistory);
    }
    paint();
  }

  function identify(value) {
    if (!value) return;
    const id = String(value);
    if (id !== sessionId) {
      resetReadLog();
      if (renameDialog) renameDialog.dismiss(false);
    }
    sessionId = id;
    global.SoduWorkAppConversations?.identified(id, title);
    paint();
    if (global.WorkspaceShell && typeof global.WorkspaceShell.setActiveChat === 'function') {
      global.WorkspaceShell.setActiveChat(id);
    }
    if (!pendingHistory) return;
    pendingHistory = { ...pendingHistory, id };
    if (global.WorkspaceShell && typeof WorkspaceShell.upsertChat === 'function') {
      WorkspaceShell.upsertChat(pendingHistory);
    }
  }


  function confirmHistory(refresh) {
    if (!pendingHistory || typeof refresh !== 'function') return;
    [120, 650, 1800].forEach((delay) => global.setTimeout(refresh, delay));
  }

  function cancelPending() {
    if (pendingHistory && global.WorkspaceShell && typeof WorkspaceShell.removeChat === 'function') {
      WorkspaceShell.removeChat(pendingHistory.localId);
    }
    pendingHistory = null;
  }

  function resume(value) {
    if (value) title = String(value).replace(/\s+/g, ' ').trim();
    if (sessionId) global.SoduWorkAppConversations?.identified(sessionId, title);
    paint();
  }
  function rename(id, value) { if (String(id) === sessionId) resume(value); }
  function setWorkspace(next) { workspace = { ...workspace, ...(next || {}) }; paint(); }
  function workbenchState(next) { workbench = { ...workbench, ...(next || {}) }; paint(); }
  function openSummary() { summaryOpen = true; paint(); }
  function reset() {
    resetReadLog();
    if (renameDialog) renameDialog.dismiss(false);
    if (unbindDocument) unbindDocument();
    unbindDocument = null;
    root = null; getContext = null; title = '新对话'; workspace = { name: '准备工作区', dir: '' };
    sessionId = '';
    if (global.WorkspaceShell && typeof global.WorkspaceShell.setActiveChat === 'function') {
      global.WorkspaceShell.setActiveChat('');
    }
    summaryOpen = false; summaryExpanded = false;
    pendingHistory = null; workbench = { open: false, maximized: false, count: 0, has: false, summary: {} };
  }

  global.ChatChrome = { header, bind, begin, identify, confirmHistory, cancelPending, resume, rename, openRename, setWorkspace, refreshRuntimes,
    get sessionTitle() { return sessionId && title !== '新对话' ? title : ''; },
    get workspace() { return { ...workspace }; }, workbenchState, openSummary, reset };
})(window);
