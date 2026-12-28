(function (global) {
  'use strict';
  const api = () => global.soduWorkAPI?.conversationSession || global.soduWorkAPI?.piSession;
  const available = () => typeof api()?.localFork === 'function';
  // Original line drawings using the workspace menu's stroke and theme.
  const svg = shape => '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + shape + '</svg>';
  const forkIcon = svg('<path d="M6 16V8m0 6h4a8 8 0 0 0 8-8m-4 3 4-4 3 4"/><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/>');

  const node = (tag, text, className) => {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  async function request(op, data) {
    const reply = await api().localFork(op, data);
    if (!reply?.ok) throw Error(reply?.reason || '无法打开聊天分支');
    return reply.value;
  }
  let opening;
  async function fork(options) {
    if (!options.id || opening) return;
    const guard = new AbortController();
    opening = guard;
    const stop = () => guard.abort();
    const previous = global.NativeChat?.sessionInfo?.().sessionId;
    const current = () => !guard.signal.aborted && global.NativeChat?.sessionInfo?.().sessionId === previous;
    for (const type of ['pointerdown', 'keydown']) {
      document.addEventListener(type, stop, { capture: true, once: true, signal: guard.signal });
    }
    const project = global.WorkspaceShell?.projectForChat?.(options.id);
    try {
      const preview = global.NativeChat?.localForkSelection?.(options.id);
      const row = await request('create', preview ? { ...options, preview } : options);
      if (opening !== guard) return;
      global.WorkspaceShell?.upsertChat?.(row);
      if (project?.id) global.WorkspaceShell.fileChatInProject(row.id, project.id, row);
      if (current()) await global.WorkspaceHost.open('create', { tab: 'chat', chatId: row.id, chatTitle: row.title });
    } catch (error) {
      if (current()) global.petSay?.(error.message);
    } finally {
      stop();
      if (opening === guard) opening = null;
    }
  }
  function attach(menu, chat, item, close) {
    if (!available()) return;
    const trigger = item('分叉', forkIcon, 'ws-fork-trigger');
    trigger.onclick = e => {
      e.stopPropagation();
      if (trigger.hidden || menu.hidden) return;
      const options = { id: chat.dataset.chatId };
      close(true);
      void fork(options);
    };
    menu.append(trigger);
  }
  function replyButton(ctx, message, index) {
    if (!available() || !ctx._sessionId || ctx._snap?.busy || ctx._snap?.taskId || message.taskId ||
        ctx._snap?.cloud || ctx._snap?.remoteProjection || !/^\d+$/.test(index)) return '';
    return '<button type="button" class="nmessage-branch" title="更多" aria-label="更多" aria-haspopup="menu" data-local-fork="' +
      index + '">' + svg('<path d="M5 12h.1m6.9 0h.1m6.9 0h.1" stroke-width="4"/>') + '</button>';
  }
  function replyMenu(trigger, options) {
    const menu = node('div', '', 'ws-chat-menu');
    menu.popover = 'auto';
    menu.setAttribute('role', 'menu');
    const action = node('button', '', 'ws-chat-menu-item');
    action.type = 'button';
    action.dataset.forkReply = '';
    action.setAttribute('role', 'menuitem');
    action.append(global.ChatDomPatch.htmlFragment(forkIcon), node('span', '分支到新聊天'));
    action.onclick = () => {
      menu.hidePopover();
      if (trigger.isConnected) void fork(options);
    };
    menu.append(action);
    menu.ontoggle = event => {
      if (event.newState === 'closed') {
        menu.remove();
        trigger.setAttribute('aria-expanded', 'false');
      }
    };
    document.body.append(menu);
    trigger.setAttribute('aria-expanded', 'true');
    menu.showPopover({ source: trigger });
    const rect = trigger.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(8, rect.bottom + menu.offsetHeight + 12 <= innerHeight
      ? rect.bottom + 4 : rect.top - menu.offsetHeight - 4) + 'px';
    action.focus({ preventScroll: true });
  }
  function reply(ctx, trigger) {
    const snap = ctx._snap, through = Number(trigger.dataset.localFork);
    const index = snap.history?.messageIndices?.indexOf(through) ?? through - (Number(snap.history?.messageStart) || 0);
    const message = snap.messages?.[index];
    const anchor = message?.blocks?.filter(block => block.kind === 'text').map(block => block.text).join('\n') || message?.text;
    if (!anchor) return;
    replyMenu(trigger, { id: ctx._sessionId, through, anchor });
  }
  const pages = new WeakMap();
  const fileRefs = new WeakMap();
  const pageFor = target => pages.get(target?.closest?.('.ws-fork-page'));
  const fileRef = file => fileRefs.get(file);
  // Shared projects may have no archived artifact. A successful Pi write can
  // still supply its own recorded text, never permission to read a new path.
  function recordedWrites(snapshot, ref) {
    const writes = new Map();
    for (const [i, message] of snapshot.messages.entries()) {
      if (message.role === 'user') { writes.clear(); continue; }
      for (const tool of snapshot.tools) {
        if (tool.after !== i || tool.state !== 'done' || tool.isError || tool.taskId) continue;
        const relative = tool.args?.path?.replace?.(/\\/g, '/').replace(/^\.\//, '');
        if (!relative || /(^|\/)\.|^\/|:/.test(relative)) continue;
        if (tool.name === 'edit') writes.delete(relative);
        if (tool.name === 'write' && typeof tool.args.content === 'string' && !tool.historyDetailsTruncated)
          writes.set(relative, tool);
      }
      if (snapshot.messages[i + 1]?.role === 'assistant') continue;
      const messageIndex = snapshot.history.messageIndices[i];
      for (const [relative, tool] of writes) {
        if (snapshot.replyFiles.some(f => f.messageIndex === messageIndex && f.relative === relative)) continue;
        snapshot.replyFiles.push({ relative, messageIndex, token: ref + ':' + tool.id, write: tool });
      }
    }
  }
  function openWrite(tool) {
    const text = tool.args.content;
    return global.ChatWorkbench?.openPath(tool.args.path,
      { readSnapshot: { id: tool.id, text: text.slice(0, 240000), truncated: text.length > 240000 } });
  }
  let active, historyVersion = 0;
  function closeHistory() {
    historyVersion++;
    if (!active) return;
    active.observer.disconnect();
    active.header.remove();
    for (const ref of active.refs) api()?.close(ref);
    active = null;
  }
  function renderPage(ctx, page, view, row) {
    const { snapshot, files, ref } = view;
    const { messages } = snapshot;
    const tools = global.ChatTools.displayTools(snapshot);
    const summaries = global.ChatTurnSummary.create({ _snap: snapshot, _ref: ref, esc: ctx.esc });
    const finals = ctx._finalReplyIndexes(messages, tools, true);
    const turns = summaries.prepare(snapshot, finals);
    const agents = global.AgentBrand?.transcript({ turnScoped: true });
    const parts = [], seenTools = [], grouped = new Map();
    view.groups = new Set();
    for (const tool of tools) {
      if (!grouped.has(tool.after)) grouped.set(tool.after, []);
      grouped.get(tool.after).push(tool);
    }
    let turn = view.from - 1, plugins;
    const positions = new Map();
    messages.forEach((message, i) => {
      const user = message.role === 'user';
      if (user) { turn++; plugins = message.plugins || []; agents?.breakRun(); }
      const final = finals.has(i), anchor = 'message:' + i;
      if (final) positions.set(snapshot.history.messageIndices[i], turn);
      const summary = turns.get(i);
      agents?.before(parts, user ? null : message.sourceAgent, anchor, !user);
      parts.push(ctx._historyMessageHtml(snapshot, i, final, summary?.lastToolBlock ?? -1, plugins));
      if (user && summary) parts.push(summaries.html(summary, ''));
      const steps = grouped.get(i);
      if (steps) global.ChatTools.appendTimeline(parts, steps, seenTools, anchor, false, ctx._toolHtml, view.groups);
    });
    const links = global.ChatOutputLinks;
    page.replaceChildren(global.ChatDomPatch.htmlFragment(links.decorate(parts.join(''), files, ref, snapshot)));
    summaries.apply(page);
    for (const bubble of page.querySelectorAll('.nmsg.ai')) {
      const owner = Number(bubble.dataset.messageOwner);
      const position = positions.get(owner);
      if (position === undefined) continue;
      const footer = bubble.querySelector('.nmessage-footer');
      footer?.querySelector('.nmessage-branch')?.remove();
      const icon = replyButton({ _sessionId: view.source }, {}, owner);
      if (icon) footer?.insertAdjacentHTML('beforeend', icon);
      const branch = footer?.querySelector('[data-local-fork]');
      if (branch) branch.onclick = event => {
        const options = { id: row.child || view.source, forkId: row.id, position, anchor: row.turns[position][1] };
        event.stopPropagation();
        replyMenu(branch, options);
      };
    }
    pages.set(page, view);
    const options = { ref, api: api() };
    global.ConversationAttachments?.hydrateMessageImages(page, options);
    global.ChatDeliveries?.hydrate(page, { ...options, snapshot });
    links.hydrateImages(page, files, options);
    links.hydrateVideos(page, files, options);
  }
  function savedMessage(text, user) {
    const message = node('div', '', user ? 'nmsg user' : 'nmsg ai');
    const content = node('div', text, user ? 'nbubble' : 'ntext');
    content.setAttribute('data-user-content', '');
    if (!user) content.style.whiteSpace = 'pre-wrap';
    message.append(content);
    return message;
  }
  function history(row, ctx) {
    const list = document.getElementById('nchatList');
    if (!list || active?.header.isConnected && active.id === row.id) return;
    closeHistory();
    const header = node('section', '', 'nchat-inner ws-fork-history');
    const state = active = { id: row.id, header, refs: new Set() };
    const current = () => state === active && header.isConnected;
    const more = node('div');
    more.setAttribute('aria-hidden', 'true');
    const scroll = list.parentElement;
    header.append(more);
    list.before(header);
    let to = row.turns.length;
    async function load(remaining = 25, hops = 4) {
      state.observer.disconnect();
      const page = node('div', '', 'ws-fork-page');
      const end = to;
      let view;
      if (!available()) {
        // The SDK still has this context when new forks are disabled.
        // Display saved text only, without opening source views or actions.
        to = Math.max(0, end - remaining);
        for (const [question, answer] of row.turns.slice(to, end))
          page.append(savedMessage(question, true), savedMessage(answer, false));
      } else try {
        view = await request('materials', { id: row.id, to });
        if (!current()) { api().close(view.ref); return; }
        state.refs.add(view.ref);
        const { snapshot, ref } = view;
        const indices = new Set(snapshot.history.messageIndices);
        const turns = new Set(snapshot.messages.map(m => m.submissionId).filter(Boolean));
        const outputs = await api().outputs(ref, { replyFiles: true }).catch(() => null);
        if (!current()) return;
        snapshot.replyFiles = (outputs?.replyFiles || []).filter(f => indices.has(f.messageIndex));
        recordedWrites(snapshot, ref);
        view.files = (outputs?.artifacts || []).filter(f => Number.isInteger(f.userMessageIndex)
          ? indices.has(f.userMessageIndex) : turns.has(f.turnId));
        for (const file of view.files) fileRefs.set(file, ref);
        renderPage(ctx, page, view, row);
        if (!outputs?.ok) page.append(node('small', '暂时无法读取原会话的成果，请重新打开。'));
        to = view.from;
      } catch {
        if (!current()) return;
        if (view) { state.refs.delete(view.ref); api().close(view.ref); }
        const names = row.names?.[to - 1]?.join('、');
        const [question, answer] = row.turns[--to];
        page.replaceChildren(node('p', question), node('p', answer),
          node('small', (names ? names + ' · ' : '') + (view ? '历史消息暂时无法完整显示，请重新打开。' :
            '无法核实原会话或文件权限，暂时只能显示已保存的文字。')));
      }
      const height = scroll.scrollHeight, top = scroll.scrollTop;
      more.after(page);
      if (!to) more.remove();
      if (top > 0 || row.child || page.nextSibling) scroll.scrollTop = top + scroll.scrollHeight - height;
      else scroll.scrollTop = scroll.scrollHeight;
      if (to && hops > 1 && remaining > end - to) await load(remaining - (end - to), hops - 1);
      else if (to && current()) state.observer.observe(more);
    }
    state.observer = new IntersectionObserver(entries => {
      if (current() && to && entries.some(entry => entry.isIntersecting)) void load();
    }, { root: scroll, rootMargin: '180px 0px' });
    void load();
  }
  function reopen(id, ctx) {
    if (!id || (!available() && !api()?.localForkHistory)) return;
    const list = document.getElementById('nchatList');
    const version = ++historyVersion;
    const child = available() ? request('child', { id }) :
      api().localForkHistory(id).then(result => result?.ok && result.value);
    void child.then(row => {
      if (version !== historyVersion || !row || !list?.isConnected) return;
      if (global.NativeChat.sessionInfo().sessionId === id) history(row, ctx);
    }).catch(() => {});
  }
  // Restore unsent drafts from previous releases only.
  let recent = [], repaint, generation = 0;
  async function refresh(render = repaint) {
    if (!available() || !render) return;
    repaint = render;
    const version = ++generation;
    try {
      const rows = await request('list');
      if (version !== generation) return;
      recent = rows.map(row => ({ _uiKey: 'fork:' + row.id, forkId: row.id,
        title: row.forkTitle || '未命名对话', updatedAt: row.updated, workOnly: true, draftAdapterId: 'pi' }));
      render();
    } catch {
      if (version === generation && recent.length) { recent = []; render(); }
    }
  }
  async function resume(id) {
    if (editing.has(id)) return global.WorkspaceHost.open('create', { resumeComposer: true });
    const version = generation;
    try {
      const row = await request('get', { id });
      if (version === generation) await global.WorkspaceHost.open('create', { tab: 'chat', localFork: row });
    }
    catch (error) { global.petSay?.(error.message); void refresh(); }
  }
  const editing = new Map();
  function finish(id) {
    editing.get(id)?.abort();
    if (editing.delete(id)) void refresh();
  }
  function edit(row, input) {
    if (!input) return;
    if (!input.value) input.value = row.draft;
    finish(row.id);
    const controller = new AbortController();
    editing.set(row.id, controller);
    void refresh();
    let version = row.version, pending = Promise.resolve(), failed = false;
    input.addEventListener('input', () => {
      const text = input.value;
      const blocked = global.ConnectorSecretFile?.marked(text) || global.CreationCredentials?.contains(text);
      const draft = blocked ? '' : text;
      pending = pending.then(async () => {
        if (failed) return;
        const saved = await request('edit', { id: row.id, version, draft });
        version = saved.version;
        if (controller.signal.aborted || !input.isConnected || input.value !== text) return;
        const notice = input.parentElement.querySelector('.ws-fork-unsaved');
        if (blocked || saved.private) {
          if (!notice) input.before(node('span', '检测到敏感内容，草稿文字不会自动保存。', 'ws-fork-unsaved'));
        } else notice?.remove();
      }).catch(() => {
        failed = true;
        if (!controller.signal.aborted && input.isConnected) input.before(node('span', '草稿已变化，请保留当前输入并重新打开。'));
      });
    }, { signal: controller.signal });
    input.focus();
  }
  function clear() {
    generation++;
    recent = [];
    repaint = null;
    opening?.abort();
    opening = null;
    for (const id of editing.keys()) finish(id);
    closeHistory();
  }
  global.addEventListener('pagehide', closeHistory);
  global.LocalChatFork = { attach, replyButton, reply, history, reopen, closeHistory, pageFor, fileRef, openWrite,
    refresh, get recent() { return recent; }, selected: id => editing.has(id), resume, edit, finish, clear };
})(window);
