/* The caller owns the answer and its destination. This dialog collects input
   independently of permission decisions and runtime communication. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const types = new Set(['text', 'textarea', 'number', 'select', 'boolean']);
  let active;

  function node(tag, cls, value) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (value != null) el.textContent = value;
    return el;
  }

  function userText(tag, cls, value) {
    const el = node(tag, cls, value);
    el.dataset.userContent = '';
    return el;
  }

  function mounted(anchor) {
    return anchor?.isConnected && anchor.ownerDocument === document &&
      !anchor.closest('[hidden],[inert]') &&
      anchor.getBoundingClientRect().width > 0;
  }

  function askUserQuestion({ anchor, title, questions, initialValues, submitLabel,
    allowRequiredFalse = false, validateReply, onAnswer, onCancel } = {}) {
    const blocked = () => anchor.closest('[data-permission-blocked]');
    if (!mounted(anchor) || blocked() || !Array.isArray(questions) || !questions.length || questions.length > 50) return null;
    const values = Object.create(null);
    for (const q of questions) {
      if (!q || !types.has(q.type) || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(q.key || '') ||
          Object.hasOwn(values, q.key)) return null;
      if (q.type === 'select' && (!Array.isArray(q.options) || !q.options.length || q.options.length > 64 ||
          q.options.some(item => typeof item?.value !== 'string' || !item.value || item.value.length > 1024) ||
          new Set(q.options.map(item => item.value)).size !== q.options.length)) return null;
      const value = initialValues && Object.hasOwn(initialValues, q.key) ? initialValues[q.key] : q.default;
      if (q.type === 'boolean') values[q.key] = typeof value === 'boolean' ? value :
        (q.required || allowRequiredFalse) ? undefined : false;
      else if (q.type === 'select' && q.allowCustom !== true) values[q.key] = q.options.find(o => o.value === String(value ?? ''))?.value || '';
      else values[q.key] = String(value ?? '');
    }
    const dialog = node('dialog', 'ask-user-question');
    if (typeof dialog.showModal !== 'function') return null;
    active?.close();
    if (!mounted(anchor) || blocked()) return null;
    dialog.dataset.askUserQuestion = '';
    dialog.setAttribute('aria-labelledby', 'askLabel');
    const shell = node('div', 'access-request access-question ask-panel');
    const body = node('div', 'access-body');
    const footer = node('footer');
    const error = node('p', 'access-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const actions = node('div', 'ask-actions');
    const labels = new Map();
    footer.append(error, actions);
    shell.append(body, footer);
    dialog.append(shell);

    let index = 0, closed = false, paused = false, previousFocus;
    let buttons = [], field, initialText, initialDisplay, target, observer, resize;
    const handle = {
      close: () => finish('dismiss'),
      focus: () => { if (!closed && !paused) target?.focus(); },
    };
    const cancel = () => finish('cancel');
    function finish(reason) {
      if (closed) return;
      closed = true;
      if (active === handle) active = null;
      observer?.disconnect();
      resize?.disconnect();
      global.removeEventListener('resize', position);
      global.removeEventListener('soduwork-locale-change', localize);
      global.removeEventListener('soduwork-data-scope-changed', handle.close);
      if (dialog.open) dialog.close();
      dialog.remove();
      if (reason === 'answer') onAnswer?.({ ...values });
      else onCancel?.(reason);
    }

    // Let the permission overlay own the keyboard while it is visible. Keep
    // this request's controls in memory until it resumes or its owner exits.
    function syncVisibility() {
      if (closed) return;
      if (!dialog.isConnected || !mounted(anchor)) return handle.close();
      if (blocked()) {
        if (dialog.open) {
          paused = true;
          previousFocus = document.activeElement;
          dialog.close();
        }
      } else if (paused) {
        paused = false;
        try { dialog.showModal(); } catch { return handle.close(); }
        position();
        if (dialog.contains(previousFocus)) previousFocus.focus();
        else handle.focus();
        previousFocus = null;
      }
    }

    function position() {
      if (closed || !dialog.open) return;
      if (!mounted(anchor) || blocked()) return syncVisibility();
      const rect = anchor.getBoundingClientRect();
      // Leave room for the add button centered on the top composer edge.
      const pad = 12, gap = 32;
      const width = Math.min(rect.width, global.innerWidth - 2 * pad);
      const left = Math.max(pad, Math.min(rect.left + (rect.width - width) / 2, global.innerWidth - pad - width));
      const height = Math.min(440, global.innerHeight - 2 * pad);
      const above = rect.top - gap - pad, below = global.innerHeight - rect.bottom - gap - pad;
      dialog.style.left = left + 'px';
      dialog.style.width = width + 'px';
      dialog.style.maxHeight = height + 'px';
      const needed = Math.min(dialog.getBoundingClientRect().height, 230);
      // The starter is centered, so there can be more room below it.
      if (above >= needed) {
        dialog.style.maxHeight = Math.min(height, above) + 'px';
        dialog.style.top = Math.max(pad, rect.top - gap - dialog.getBoundingClientRect().height) + 'px';
      } else if (below >= needed) {
        dialog.style.maxHeight = Math.min(height, below) + 'px';
        dialog.style.top = rect.bottom + gap + 'px';
      } else {
        dialog.style.top = Math.max(pad, (global.innerHeight - dialog.getBoundingClientRect().height) / 2) + 'px';
      }
    }

    function clearError() {
      if (error.hidden) return;
      error.hidden = true;
      field?.removeAttribute('aria-invalid');
      position();
    }

    function fieldValue() {
      // Controls normalize line endings. Preserve unchanged original requests.
      if (questions[index].type === 'number') return field.value === '' ? '' : Number(field.value);
      return field.value === initialDisplay ? initialText : field.value.trim();
    }

    function advance(choice) {
      if (closed || !dialog.open || !mounted(anchor) || blocked()) return syncVisibility();
      const q = questions[index];
      const value = choice ? choice.value : fieldValue();
      let message;
      if (q.type === 'number' && (field.validity.badInput || (value !== '' && !Number.isFinite(value))))
        message = '请填写有效数字。';
      // Required plugin checkboxes must be checked. A native yes/no
      // question can instead require an explicit answer in either direction.
      else if (q.required && q.type === 'boolean' && !allowRequiredFalse && !value)
        message = '此项需要选择“是”才能继续。';
      else if (!String(value ?? '').trim()) message = '请先补齐必填内容，再继续。';
      else if (!choice) message = validateReply?.(value);
      if (message) {
        labels.set(error, message);
        error.textContent = t(message);
        error.hidden = false;
        field?.setAttribute('aria-invalid', 'true');
        position();
        if (field) return field.focus();
        return handle.focus();
      }
      values[q.key] = value;
      next();
    }

    function next() {
      if (closed || !dialog.open || !mounted(anchor) || blocked()) return syncVisibility();
      if (index === questions.length - 1) return finish('answer');
      index++;
      render();
    }

    function choices(q) {
      const group = node('div', 'nask-btns access-question-options');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', 'askLabel');
      group.addEventListener('pointermove', () => { delete group.dataset.keyboard; });
      if (q.description) group.setAttribute('aria-describedby', 'askDescription');
      const options = q.type === 'boolean' ? [{ value: true, label: '是' }, { value: false, label: '否' }] : q.options;
      buttons = options.map((option, i) => {
        const button = node('button', 'nask-btn');
        button.type = 'button';
        button.dataset.askOption = String(option.value);
        const selected = values[q.key] === option.value;
        if (selected) target = button;
        button.setAttribute('aria-pressed', String(selected));
        if (i < 9) button.setAttribute('aria-keyshortcuts', String(i + 1));
        const key = node('span', 'ask-option-key', String(i + 1));
        const arrow = node('span', 'ask-option-arrow', '→');
        key.setAttribute('aria-hidden', 'true');
        arrow.setAttribute('aria-hidden', 'true');
        const label = userText('span', 'ask-option-label', option.label || String(option.value));
        if (option.description) label.append(userText('span', 'ask-option-description', option.description));
        if (q.type === 'boolean') labels.set(label, option.label);
        button.append(key, label, arrow);
        button.addEventListener('click', () => {
          if (!closed && group.isConnected) advance(option);
        });
        return button;
      });
      target ||= buttons[0];
      buttons.forEach(button => { button.tabIndex = button === target ? 0 : -1; });
      group.append(...buttons);
      body.append(group);
    }

    function action(name, text, run, primary = false) {
      const button = node('button', primary ? 'sw-btn sw-btn-primary' : 'sw-btn');
      labels.set(button, text);
      button.type = 'button';
      button.dataset.askAction = name;
      button.addEventListener('click', () => {
        if (!closed && dialog.open && !blocked() && !button.disabled && button.isConnected) run();
      });
      actions.append(button);
      return button;
    }

    function editor(q) {
      const row = node('label', 'ask-reply');
      const pencil = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      pencil.setAttribute('viewBox', '0 0 20 20');
      pencil.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M3 17l1-4L14 3a2.1 2.1 0 0 1 3 3L7 16zM12 5l3 3');
      pencil.append(path);
      field = node(q.type === 'textarea' ? 'textarea' : 'input', 'ask-input');
      field.dataset.askInput = q.key;
      field.dataset.userContent = '';
      field.setAttribute('aria-labelledby', 'askLabel');
      if (q.description) field.setAttribute('aria-describedby', 'askDescription');
      field.required = Boolean(q.required && !buttons.length);
      field.autocomplete = 'off';
      if (q.type === 'number') { field.type = 'number'; field.step = 'any'; }
      if (q.type === 'textarea') field.rows = 3;
      initialText = q.options?.some(option => option.value === values[q.key]) ? '' : values[q.key] ?? '';
      field.value = initialText;
      initialDisplay = field.value;
      field.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 ||
            (q.type === 'textarea' && !event.ctrlKey && !event.metaKey)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && event.target === field && (field.value.trim() || field.required || field.validity.badInput))
          advance();
      });
      if (initialDisplay || !target) target = field;
      row.append(pencil, field);
      actions.append(row);
    }

    function localize() {
      // Keep the actual controls, including IME composition, selection and keyboard focus.
      for (const [el, text] of labels) {
        if (el.className === 'ask-close') el.setAttribute('aria-label', t(text));
        else el.textContent = t(text);
      }
      if (field) field.placeholder = questions[index].placeholder || t(buttons.length ? '或自行撰写回复' : '撰写回复');
      position();
    }

    function render() {
      const q = questions[index];
      field = target = null;
      buttons = [];
      labels.clear();
      const question = userText('div', 'access-target', q.label || title || q.key);
      question.id = 'askLabel';
      body.replaceChildren();
      if (questions.length > 1) {
        const count = node('span', 'access-count ask-count', (index + 1) + ' / ' + questions.length);
        count.setAttribute('role', 'status');
        body.append(count);
      }
      body.append(question);
      if (q.description) {
        const hint = userText('p', 'ask-description', q.description);
        hint.id = 'askDescription';
        body.append(hint);
      }
      if (q.type === 'boolean' || q.type === 'select') choices(q);
      body.scrollTop = 0;
      error.hidden = true;
      actions.replaceChildren();
      if (index) action('back', '上一题', () => {
        // An untouched blank custom field can represent a selected option.
        if (!buttons.length || (field && field.value !== initialDisplay)) {
          const value = fieldValue();
          if (!validateReply?.(value)) values[q.key] = value;
          else delete values[q.key];
        }
        index--;
        render();
      });
      if (!buttons.length || (q.type === 'select' && q.allowCustom === true)) editor(q);
      const dismiss = action('cancel', '取消', cancel);
      if (!q.required) {
        dismiss.className = 'ask-close';
        dismiss.textContent = '×';
        action('skip', '跳过', () => { delete values[q.key]; next(); });
      }
      if (field) {
        const last = index === questions.length - 1;
        const button = action(last ? 'submit' : 'next', last ? submitLabel || '发送' : '下一题', advance, true);
        const update = () => {
          button.disabled = !field.value.trim() || field.validity.badInput;
          clearError();
        };
        field.addEventListener('input', update);
        update();
      }
      localize();
      if (dialog.open) handle.focus();
    }

    dialog.addEventListener('cancel', event => { event.preventDefault(); cancel(); });
    dialog.addEventListener('close', () => {
      // The close event may arrive after a rapid pause and resume.
      if (!paused && !dialog.open) handle.close();
    });
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); cancel(); return; }
      if (!buttons.length || event.target === field || event.metaKey || event.ctrlKey || event.altKey) return;
      const i = buttons.indexOf(event.target);
      if (/^[1-9]$/.test(event.key) && buttons[Number(event.key) - 1]) {
        event.preventDefault();
        if (!event.repeat) buttons[Number(event.key) - 1].click();
      } else if (i >= 0 && event.key === 'Enter') {
        event.preventDefault();
        if (!event.repeat) buttons[i].click();
      } else if (i >= 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const next = (i + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        target = buttons[next];
        target.parentNode.dataset.keyboard = '';
        buttons[i].tabIndex = -1;
        target.tabIndex = 0;
        target.focus();
      }
    });
    render();
    document.body.append(dialog);
    try { dialog.showModal(); } catch (_) { dialog.remove(); return null; }
    active = handle;
    global.addEventListener('resize', position);
    global.addEventListener('soduwork-locale-change', localize);
    global.addEventListener('soduwork-data-scope-changed', handle.close);
    if (global.ResizeObserver) {
      resize = new global.ResizeObserver(position);
      resize.observe(anchor);
    }
    if (global.MutationObserver) {
      observer = new global.MutationObserver(syncVisibility);
      for (let node = anchor; node; node = node.parentNode) observer.observe(node, {
        childList: true, attributes: true, attributeFilter: ['hidden', 'inert', 'data-stage', 'data-permission-blocked'],
      });
    }
    position();
    handle.focus();
    return handle;
  }

  global.SoduWorkQuestions = { askUserQuestion };
})(window);
