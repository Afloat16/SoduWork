(function (global) {
  'use strict';
  const overlays = new WeakMap();
  const chatViews = new WeakMap();
  const ANSWER_TIMEOUT_MS = 60000;
  function clean(value, key) {
    if (/token|secret|password|authorization|api[_-]?key/i.test(key || '')) return '••••';
    if (Array.isArray(value)) return value.map(item => clean(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
    return value;
  }
  function render(request, escape, options = {}) {
    const esc = escape;
    const attribute = source => esc(global.SoduWorkI18n?.t ? global.SoduWorkI18n.t(source) : source);
    const text = source => global.SoduWorkI18n?.html ? global.SoduWorkI18n.html(source, source)
      : esc(global.SoduWorkI18n?.t ? global.SoduWorkI18n.t(source) : source);
    if (request.action === 'native.question') {
      const choices = Array.isArray(request.options) && request.options.length <= 64 && request.options.every(item =>
        item && typeof item.optionId === 'string' && item.optionId.length > 0 && item.optionId.length <= 1024 &&
        typeof item.name === 'string' && item.name.trim() && item.name.length <= 4000 &&
        ['allow_once', 'reject_once'].includes(item.kind)) &&
        new Set(request.options.map(item => item.optionId)).size === request.options.length ? request.options : [];
      const button = (decision, label, optionId, index) => '<button type="button" class="' +
        (optionId === undefined ? 'sw-btn' : 'nask-btn') + '" data-ui-answer="permission"' +
        (index < 9 ? ' aria-keyshortcuts="' + (index + 1) + '"' : '') +
        ' data-ui-value="' + decision + '" data-permission-request="' + esc(request.requestId) +
        '" data-permission-revision="' + Number(request.policyRevision) + '"' +
        (optionId === undefined ? '' : ' data-permission-option="' + esc(optionId) + '" data-user-content') + '>' + label + '</button>';
      // ACP answers immediately with the selected opaque ID. Only offer
      // choices supplied by the runtime, and keep cancellation separate.
      const choice = (item, index) => button('answer',
        '<span class="ask-option-key" aria-hidden="true">' + (index + 1) + '</span>' +
        '<span class="ask-option-label" data-user-content>' + esc(item.name) + '</span>' +
        '<span class="ask-option-arrow" aria-hidden="true">→</span>', item.optionId, index);
      return '<section class="access-request access-question ask-panel" role="dialog" aria-modal="true" aria-label="' + attribute('请选择') +
        '" data-permission-ref="' + esc(options.ref || '') + '"><div class="access-body">' +
        '<span class="access-count ask-count" role="status" hidden></span>' +
        '<div class="access-target" aria-live="polite">' +
        (request.title ? '<span data-user-content>' + esc(request.title) + '</span>' : text('请选择')) + '</div>' +
        '<div class="nask-btns access-question-options" role="group" aria-label="' + attribute('请选择') + '">' +
        (request.reviewable === false ? [] : choices).map(choice).join('') + '</div></div>' +
        '<footer><p class="access-error" role="alert" hidden></p><div class="ask-actions">' +
        button('deny', text('取消')) + '</div></footer></section>';
    }
    const titles = { 'file.read': '允许读取文件？', 'file.write': '允许修改文件？', 'command.execute': '允许运行命令？', 'tool.execute': '允许使用此工具？' };
    const targetLabels = { 'file.read': '文件位置', 'file.write': '文件位置', 'command.execute': '将运行的命令' };
    const payload = clean(request.arguments || {});
    const command = request.action === 'command.execute' || request.action === 'terminal.execute' || request.action === 'native.command' ||
      (request.kind === 'execute' && typeof payload.command === 'string');
    const action = command ? 'command.execute' : request.kind === 'edit' ? 'file.write' : request.kind === 'read' ? 'file.read' : request.action;
    const commandPreview = command && typeof payload.command === 'string' ? payload.command +
      (Array.isArray(payload.args) ? payload.args.map(arg => ' ' + JSON.stringify(String(arg))).join('') : '') : '';
    const files = Array.isArray(payload.changes) ? payload.changes.filter(row => row && typeof row.path === 'string').map(row => row.path) : [];
    const filePath = (action === 'file.read' || action === 'file.write') &&
      [payload.file_path, payload.path, payload.input?.file_path, payload.input?.path].find(value => typeof value === 'string' && value.trim());
    const target = commandPreview || (files.length ? [...new Set(files)].join('\n') : request.target) || filePath || '';
    const missingInput = payload.inputUnavailable === true || payload.input === null;
    const detail = missingInput || !request.arguments ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
    const previewScope = request.sessionScope?.kind === 'browser-preview';
    const allowSession = request.reviewable !== false && request.allowSession === true && !missingInput && !payload.inputIncomplete &&
      (!request.sessionScope || previewScope);
    const labels = global.AgentBrand?.LABELS;
    const agent = !options.workflow && labels && Object.hasOwn(labels, request.agent) && request.agent !== 'custom'
      ? labels[request.agent] : request.agent === 'pi' ? 'Pi' : request.agent;
    const source = [agent, request.tool !== request.agent && request.tool].filter(Boolean).join(' · ');
    const fingerprint = allowSession && /^[a-f0-9]{64}$/.test(request.grantDigest || '') ? request.grantDigest.slice(0, 8) : '';
    const icon = {
      'file.read': 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z M14 3v6h6 M8 13h8 M8 17h5',
      'file.write': 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7 M17 3a2.8 2.8 0 0 1 4 4L12 16l-5 1 1-5z M15 5l4 4',
      'command.execute': 'M5 5l7 7-7 7 M13 19h7'
    }[action] || 'M12 3l8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6z M9 12l2 2 4-4';
    let scopeNote = text('仅允许这一次操作。');
    if (allowSession) {
      if (previewScope) scopeNote = text('会话授权范围：页面预览与截图') + ' · ' +
        text('本会话内允许页面预览、滚动和截图，截图仅保存到工作区；其他命令仍需确认。');
      else if (command && request.agent === 'pi' && request.tool === 'bash')
        scopeNote = text('本会话会记住上面这条完整命令。命令或参数改变时会重新询问。');
      else scopeNote = text('会话授权仅限相同操作。');
    }
    const button = (decision, label, className = '') =>
      '<button type="button" class="nask-btn ' + className +
      '" data-ui-answer="permission" data-ui-value="' + decision + '" data-permission-request="' + esc(request.requestId) +
      '" data-permission-revision="' + Number(request.policyRevision) + '"' +
      '>' + text(label) + '</button>';
    if (request.reviewable === false) scopeNote = text('操作内容未完整提供。请拒绝本次操作，并让 Agent 提供明确、简短的操作。');
    else if (missingInput) scopeNote = text('详情不完整，仅允许本次操作。');
    else if (payload.inputIncomplete) scopeNote = text('详情不完整，请单独确认。');
    return '<section class="access-request access-approval" role="dialog" aria-modal="true" aria-label="权限确认"' +
      ' data-permission-ref="' + esc(options.ref || '') + '"><div class="access-body">' +
      '<header class="access-head" aria-live="polite"><span class="access-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="' + icon + '"/></svg></span>' +
      '<div><b>' + text(titles[action] || '允许使用此工具？') + '</b>' +
      (source ? '<span class="access-source" title="请求来源"><span data-user-content>' + esc(source) + '</span></span>' : '') +
      '</div><span class="access-count" role="status"></span></header>' +
      (target ? '<div role="group" aria-label="' + esc(targetLabels[action] || '操作对象') + '"><code class="access-target" data-user-content>' + esc(target) + '</code></div>' : '') +
      (detail || fingerprint ? '<details><summary>' + text('操作详情') +
      '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 8 4 4 4-4"/></svg></summary>' +
      (detail ? '<pre data-user-content>' + esc(detail.slice(0, 20000)) + '</pre>' : '') +
      (fingerprint ? '<div class="access-fingerprint">' + text('授权指纹') + ' <code data-user-content>' + esc(fingerprint) + '</code></div>' : '') +
      '</details>' : '') +
      '</div><footer><small>' + scopeNote + '</small><div class="nask-btns" role="group" aria-label="权限确认">' +
      button('deny', '拒绝') + (request.reviewable === false ? '' : button('once', '允许一次', 'primary')) +
      (allowSession ? button('session', '本会话允许') : '') + '</div>' +
      '<p class="access-error" role="alert" hidden></p></footer></section>';
  }
  function questionKey(event) {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const panel = event.target.closest('.access-question');
    if (!panel || panel.hidden || panel.dataset.answerPending === 'true') return;
    const choices = [...panel.querySelectorAll('[data-ui-value="answer"]:enabled')];
    const down = event.key === 'ArrowDown';
    if ((down || event.key === 'ArrowUp') && choices.length) {
      event.preventDefault();
      const i = choices.indexOf(event.target);
      const index = i < 0 ? (down ? 0 : choices.length - 1) : (i + (down ? 1 : -1) + choices.length) % choices.length;
      choices[index].parentNode.dataset.keyboard = '';
      choices.forEach((button, n) => { button.tabIndex = n === index ? 0 : -1; });
      choices[index].focus();
      return;
    }
    const button = event.key === 'Escape' ? panel.querySelector('[data-ui-value="deny"]:enabled')
      : /^[1-9]$/.test(event.key) && choices[Number(event.key) - 1];
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) button.click();
  }
  function localizeCount(count) {
    const extra = Number(count.dataset.count);
    count.title = global.SoduWorkI18n?.t?.('还有 {count} 项待确认', undefined, { count: extra }) || '还有 ' + extra + ' 项待确认';
    count.setAttribute('aria-label', count.title);
  }
  function sync(el, ref, snapshot, escape, onAnswer) {
    if (!el) return;
    const requests = Array.isArray(snapshot?.pendingPermissions) ? snapshot.pendingPermissions
      : snapshot?.pendingUi?.method === 'permission' ? [snapshot.pendingUi] : [];
    chatViews.set(el, { ref, requests, escape, onAnswer });
    refresh(el);
  }
  function refresh(el) {
    const view = chatViews.get(el);
    if (!view) return;
    const { ref, escape } = view;
    const workflow = global.PluginDebugCard?.permissionPrompt?.(ref);
    const native = view.requests[0];
    const request = ref && (native || workflow?.requests[0]);
    if (!request) { hide(el); return; }
    const onAnswer = native ? view.onAnswer : button => answer(button, workflow, ref);
    let state = overlays.get(el);
    if (!state) {
      const dock = el.querySelector('.nchat-entry-dock'), composer = el.querySelector('.nbox');
      if (!dock || !composer) return;
      const layer = document.createElement('div'); layer.className = 'nchat-access-overlay';
      dock.appendChild(layer);
      const life = new AbortController();
      const position = () => {
        if (!layer.isConnected) return;
        const r = composer.getBoundingClientRect(), d = dock.getBoundingClientRect();
        const top = Math.max(8, el.getBoundingClientRect().top + 8);
        const question = layer.querySelector('.access-question');
        const gap = question ? 32 : 10;
        const width = Math.max(0, Math.min(question ? r.width : r.width - 16, global.innerWidth - 24));
        const left = Math.max(12, Math.min(r.left + (r.width - width) / 2, global.innerWidth - width - 12));
        layer.style.width = width + 'px';
        layer.style.left = (left - d.left) + 'px';
        layer.style.right = 'auto';
        layer.style.bottom = (d.bottom - r.top + gap) + 'px';
        layer.style.maxHeight = Math.max(40, Math.min(440, r.top - top - gap)) + 'px';
      };
      state = { layer, dock, life, position, key: '', onAnswer, inertBefore: new Map(), guard: null };
      layer.addEventListener('keydown', questionKey, { signal: life.signal });
      layer.addEventListener('pointermove', event => {
        const group = event.target.closest('.access-question-options');
        if (group) delete group.dataset.keyboard;
      }, { signal: life.signal });
      layer.addEventListener('click', event => {
        const button = event.target.closest('[data-ui-answer="permission"]');
        if (button && !button.disabled) { event.stopPropagation(); state.onAnswer?.(button); }
      }, { signal: life.signal });
      global.addEventListener('resize', position, { signal: life.signal });
      global.addEventListener('soduwork-locale-change', () => {
        const question = layer.querySelector('.access-question');
        if (!question) return;
        const label = global.SoduWorkI18n?.t?.('请选择') || '请选择';
        question.setAttribute('aria-label', label);
        question.querySelector('.access-question-options').setAttribute('aria-label', label);
        localizeCount(question.querySelector('.access-count'));
      }, { signal: life.signal });
      if (global.ResizeObserver) {
        state.observer = new ResizeObserver(position); state.observer.observe(composer); state.observer.observe(dock);
      }
      overlays.set(el, state);
    }
    state.onAnswer = onAnswer;
    // The approval card is modal for the composer. It is positioned above the
    // input, so pointer events could otherwise fall through to the permission
    // picker and send/stop controls underneath it. Keep the approval layer
    // interactive while every other dock child is inert until the request is
    // cleared by the authoritative snapshot.
    const focusables = () => [...state.layer.querySelectorAll(
      'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]:not([tabindex="-1"])'
    )].filter(node => node.tabIndex !== -1 && node.checkVisibility?.() !== false && !node.closest('[hidden]'));
    const focusDialog = () => {
      const active = document.activeElement;
      if (state.layer.contains(active)) return;
      (state.layer.querySelector('[data-ui-value="deny"]') || focusables()[0])?.focus({ preventScroll: true });
    };
    const blockDock = blocked => {
      const dock = state.dock;
      if (!dock) return;
      if (blocked) {
        dock.dataset.permissionBlocked = 'true';
        dock.setAttribute('aria-busy', 'true');
        const root = el.querySelector('.nchat') || el;
        for (const node of root.querySelectorAll('button,a[href],input,select,textarea,summary,[tabindex]')) {
          if (state.layer.contains(node)) continue;
          if (!state.inertBefore.has(node)) state.inertBefore.set(node, node.inert);
          node.inert = true;
        }
        if (!state.guard) {
          state.guard = event => {
            if (state.layer.contains(event.target)) {
              if (event.type === 'keydown' && event.key === 'Tab') {
                const items = focusables();
                if (!items.length) return;
                const index = items.indexOf(document.activeElement);
                const next = event.shiftKey
                  ? items[(index <= 0 ? items.length : index) - 1]
                  : items[(index + 1) % items.length];
                if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === items.length - 1)) {
                  event.preventDefault();
                  next.focus({ preventScroll: true });
                }
              }
              return;
            }
            if (event.type === 'focusin') {
              event.preventDefault(); event.stopImmediatePropagation(); focusDialog(); return;
            }
            event.preventDefault(); event.stopImmediatePropagation();
            if (event.type === 'keydown' || event.type === 'keyup') focusDialog();
          };
          for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'contextmenu', 'keydown', 'keyup', 'focusin']) {
            el.addEventListener(type, state.guard, { capture: true, signal: state.life.signal });
          }
        }
        queueMicrotask(focusDialog);
      } else {
        delete dock.dataset.permissionBlocked;
        dock.removeAttribute('aria-busy');
        for (const [node, wasInert] of state.inertBefore) node.inert = wasInert;
        state.inertBefore.clear();
      }
    };
    state.blockDock = blockDock;
    const key = JSON.stringify([ref, native ? 'native' : workflow.owner, request.reviewable, request.requestId, request.policyRevision, request.action, request.tool,
      request.agent, request.kind, request.target, request.arguments, request.title, request.options, request.allowSession, request.choices, request.sessionScope, request.grantDigest]);
    if (state.key !== key) {
      state.layer.innerHTML = render(request, escape, { ref, workflow: !native }); state.key = key;
    }
    blockDock(true);
    const count = state.layer.querySelector('.access-count');
    const extra = view.requests.length + (workflow?.requests.length || 0) - 1;
    count.hidden = extra <= 0;
    if (count.dataset.count !== String(extra)) {
      count.textContent = '+' + extra;
      count.dataset.count = String(extra);
      localizeCount(count);
    }
    state.position();
  }
  function destroy(el) {
    chatViews.delete(el);
    hide(el);
  }
  function hide(el) {
    const state = el && overlays.get(el);
    if (!state) return;
    state.blockDock?.(false);
    state.life.abort(); state.observer?.disconnect(); state.layer.remove(); overlays.delete(el);
  }
  function withTimeout(promise, ms) {
    let timer;
    const guard = new Promise((_, reject) => {
      timer = global.setTimeout(() => {
        const failure = Error('approval timeout');
        failure.code = 'APPROVAL_TIMEOUT';
        reject(failure);
      }, ms);
    });
    return Promise.race([Promise.resolve(promise), guard]).finally(() => global.clearTimeout(timer));
  }
  async function answer(button, api, ref, options = {}) {
    const card = button.closest('.access-request');
    if (!card || card.dataset.answerPending === 'true') return { ok: false };
    if (card.dataset.permissionRef && card.dataset.permissionRef !== ref) return { ok: false, reason: '权限请求已失效' };
    const response = { requestId: button.dataset.permissionRequest,
      policyRevision: Number(button.dataset.permissionRevision), decision: button.dataset.uiValue };
    if (response.decision === 'answer') response.optionId = button.dataset.permissionOption;
    const buttons = [...card.querySelectorAll('[data-ui-answer]')];
    const error = card.querySelector('.access-error');
    const question = card.classList?.contains('access-question');
    const failed = question ? '提交回答失败，请重试' : '权限确认失败，请重试';
    const timeout = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : ANSWER_TIMEOUT_MS;
    card.dataset.answerPending = 'true'; card.setAttribute('aria-busy', 'true');
    buttons.forEach(item => { item.disabled = true; }); if (error) error.hidden = true;
    let accepted = false;
    try {
      if (!['deny', 'once', 'session', 'answer'].includes(response.decision)) return { ok: false };
      const result = await withTimeout(api.answerUi(ref, response), timeout);
      accepted = result?.ok === true && result.effective !== 'next-turn';
      if (accepted) card.hidden = true;
      else if (error && !result?.cancelled && !result?.canceled) {
        error.hidden = false;
        const message = result?.ok && !question ? '新权限将在下一轮生效。' : result?.reason || failed;
        error.textContent = global.SoduWorkI18n?.t?.(message) || message;
        error.classList.toggle('access-feedback', result?.ok === true);
      }
      return result || { ok: false, reason: failed };
    } catch (failure) {
      const message = failure?.code === 'APPROVAL_TIMEOUT'
        ? (question ? '提交回答超时，请重试' : '权限确认超时，请重试') : failed;
      if (error) {
        error.hidden = false; error.classList.toggle('access-feedback', false);
        error.textContent = global.SoduWorkI18n?.t?.(message) || message;
      }
      return { ok: false, reason: message };
    } finally {
      if (!accepted && card.isConnected) {
        card.dataset.answerPending = 'false'; card.setAttribute('aria-busy', 'false');
        buttons.forEach(item => { item.disabled = false; });
        if (question && !card.contains?.(document.activeElement)) button.focus?.({ preventScroll: true });
      }
    }
  }
  global.AccessControls = { render, sync, refresh, destroy, answer };
})(window);
